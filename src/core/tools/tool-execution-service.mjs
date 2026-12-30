'use strict';

import { randomUUID } from 'node:crypto';
import { sanitizeVisibleToolInput } from './tool-input-sanitization.mjs';
import {
  createPendingBackgroundResult,
  normalizeToolBackgroundTimeoutMs,
  raceToolExecution,
  scheduleToolBackgroundWake,
} from './tool-background.mjs';

// Owner directive #3 (2026-12-16): the EXACT words a forcefully-killed tool
// call must carry — the failure, why, and the retry prompt. Single source for
// every force-kill site (shutdown abandonment in server/index.mjs included).
export const SYSTEM_INTERRUPT_TOOL_MESSAGE = 'Interrupted by system... please repeat tool call to try again.';

export class ToolExecutionService {
  constructor(options = {}) {
    this.toolOutputStore = options.toolOutputStore || null;
    this.shutdownState = options.shutdownState || null;
    this.context = options.context || null;
    this.logger = options.logger || console;
    this.backgroundTimeoutMs = normalizeToolBackgroundTimeoutMs(options.backgroundTimeoutMs);
  }

  async failInterruptedToolCalls(records = [], options = {}) {
    let message = options.message || SYSTEM_INTERRUPT_TOOL_MESSAGE;
    let failed = [];
    for (let record of Array.isArray(records) ? records : []) {
      if (!record?.frame || !record?.toolName)
        continue;
      try {
        await recordToolResultFrame({
          toolName: record.toolName,
          ToolClass: record.ToolClass || null,
          input: record.input || record.frame.content?.input || {},
          context: record.context || {},
          toolCallFrame: record.frame,
          status: 'error',
          error: new Error(message),
        });
        failed.push(record.frame.id);
      } catch (error) {
        this.logger?.error?.('Failed to finalize interrupted tool call', error);
      }
    }
    return failed;
  }

  async executeTool({ toolName, ToolClass, input = {}, context = {}, existingToolCallFrame = null } = {}) {
    if (typeof toolName !== 'string' || toolName.trim() === '')
      throw new TypeError('toolName must be a non-empty string');

    if (typeof ToolClass !== 'function')
      throw new TypeError(`ToolClass is required for ${toolName}`);

    let normalizedInput = normalizeToolInput(input);
    let executionContext = await createToolExecutionContext(context, normalizedInput);
    let outcome = null;
    try {
      outcome = await runTool({ executor: this, toolName, ToolClass, input: normalizedInput, executionContext, existingToolCallFrame });
      return outcome.result;
    } finally {
      // A cross-session call pins the target runtime for the whole call (see
      // createToolExecutionContext); release it on success and on failure so an
      // evictable session does not leak a pin for the life of the process.
      // A backgrounded call keeps its pin until the real completion lands.
      if (!outcome?.deferRelease)
        releaseToolTargetSession(executionContext);
    }
  }
}

async function runTool({ executor, toolName, ToolClass, input, executionContext, existingToolCallFrame = null }) {
  let enrichedInput = enrichToolInput(input, executionContext);
  let suspensionRuntime = resolveFrameRuntime(executionContext);
  let suspensionSessionID = executionContext.session?.id || executionContext.frame?.sessionID || '';
  let suspensionAgentID = executionContext.agent?.id || '';
  if (suspensionRuntime?.isAgentSuspended?.(suspensionSessionID, suspensionAgentID))
    throw new Error('This session is suspended by the user. Only the coordinator can resume tool work.');
  let tool = new ToolClass(executionContext);
  if (typeof tool.execute !== 'function')
    throw new TypeError(`${toolName} does not provide execute()`);

  let toolCallFrame = existingToolCallFrame
    || await recordToolCallFrame({ toolName, ToolClass, input: enrichedInput, context: executionContext });
  let shutdownState = resolveShutdownState(executor, executionContext);
  if (shutdownState?.isShuttingDown?.())
    throw new ToolExecutionDeferredError(toolName);

  toolCallFrame = await markToolCallStarted({ toolCallFrame, context: executionContext });
  let toolOutputStore = resolveToolOutputStore(executor, executionContext);
  let record = {
    frame: toolCallFrame,
    toolName,
    ToolClass,
    input: enrichedInput,
    context: executionContext,
  };
  let trackingToken = shutdownState?.track?.(record);

  let finishSuccess = async (result) => {
    if (!toolOutputStore?.storeToolOutput) {
      let resultFrame = await recordToolResultFrame({
        toolName,
        ToolClass,
        input: enrichedInput,
        context: executionContext,
        toolCallFrame,
        agentResult: result,
        status: 'success',
      });
      return { agentResult: result, resultFrame, storedOutput: null };
    }

    let storedOutput = await toolOutputStore.storeToolOutput({
      toolName,
      ToolClass,
      input: enrichedInput,
      result,
      context: executionContext,
    });

    let agentResult = typeof toolOutputStore.createAgentResult === 'function'
      ? toolOutputStore.createAgentResult(storedOutput)
      : result;

    let resultFrame = await recordToolResultFrame({
      toolName,
      ToolClass,
      input: enrichedInput,
      context: executionContext,
      toolCallFrame,
      storedOutput,
      agentResult,
      status: 'success',
    });

    return { agentResult, resultFrame, storedOutput };
  };

  let finishError = async (error) => {
    await recordToolErrorFrame({
      toolName,
      ToolClass,
      input: enrichedInput,
      context: executionContext,
      toolCallFrame,
      toolOutputStore,
      error,
    });
  };

  try {
    let executionPromise = Promise.resolve().then(() => tool.execute(enrichedInput));
    let canBackground = ToolClass?.managesOwnAsync !== true;
    let timeoutMs = canBackground ? executor.backgroundTimeoutMs : 0;
    let outcome;
    try {
      outcome = await raceToolExecution(executionPromise, timeoutMs);
    } catch (error) {
      if (record.abandoned !== true)
        await finishError(error);
      throw error;
    }

    if (outcome.timedOut) {
      let pendingResult = createPendingBackgroundResult({ toolName, toolCallFrame, timeoutMs });
      // Detach the real completion: record its normal result/error frame, wake
      // the agent with the outcome, and only then release a cross-session pin.
      void executionPromise.then(
        async (result) => {
          try {
            if (record.abandoned === true)
              return;
            let completed = await finishSuccess(result);
            await scheduleToolBackgroundWake({
              toolName,
              input: enrichedInput,
              context: executionContext,
              toolCallFrame,
              toolResultFrame: completed.resultFrame,
              storedOutput: completed.storedOutput,
              agentResult: completed.agentResult,
              logger: executor.logger,
            });
          } catch (error) {
            try {
              await finishError(error);
              await scheduleToolBackgroundWake({
                toolName,
                input: enrichedInput,
                context: executionContext,
                toolCallFrame,
                error,
                logger: executor.logger,
              });
            } catch (_error) {}
          } finally {
            releaseToolTargetSession(executionContext);
          }
        },
        async (error) => {
          try {
            if (record.abandoned !== true) {
              await finishError(error);
              await scheduleToolBackgroundWake({
                toolName,
                input: enrichedInput,
                context: executionContext,
                toolCallFrame,
                error,
                logger: executor.logger,
              });
            }
          } catch (_error) {} finally {
            releaseToolTargetSession(executionContext);
          }
        },
      );
      return { result: pendingResult, deferRelease: true };
    }

    let result = outcome.value;
    if (record.abandoned === true)
      return { result, deferRelease: false };

    let completed = await finishSuccess(result);
    return { result: completed.agentResult, deferRelease: false };
  } finally {
    if (trackingToken != null)
      shutdownState?.untrack?.(trackingToken);
  }
}

class ToolExecutionDeferredError extends Error {
  constructor(toolName) {
    super(`Server is shutting down; deferred ${toolName} until restart.`);
    this.name = 'ToolExecutionDeferredError';
    this.code = 'TOOL_DEFERRED_FOR_SHUTDOWN';
  }
}

async function createToolExecutionContext(context = {}, input = {}) {
  let baseContext = {
    ...context,
    services: context.services || {},
    permissions: context.permissions,
    fetchImpl: context.fetchImpl || context.services?.fetchImpl,
  };
  let sourceSessionID = normalizeSessionID(context.session?.id || context.frame?.sessionID);
  let targetSessionID = normalizeSessionID(input.session_id || input.sessionID || input._sessionID || sourceSessionID);
  if (!targetSessionID || targetSessionID === sourceSessionID) {
    return {
      ...baseContext,
      toolTargetSessionID: targetSessionID || sourceSessionID || null,
      crossSessionToolCall: false,
    };
  }

  let runtime = resolveFrameRuntime(baseContext);
  if (!runtime?.ensureSessionEntry)
    throw new Error('Cross-session tool calls require frameRuntime.ensureSessionEntry()');

  let entry = await runtime.ensureSessionEntry(targetSessionID);
  if (!entry?.session || !entry?.frameEngine)
    throw new Error(`Unable to open target session for tool call: ${targetSessionID}`);

  // Pin the target for the whole tool call. `tool.execute()` can run for minutes
  // and ordinary LRU pressure could otherwise evict this runtime mid-call: the
  // captured engine would be detached from the store and the successful result
  // frame would silently vanish. Released in executeTool()'s finally.
  runtime.pinSession?.(targetSessionID);

  return {
    ...baseContext,
    session: entry.session,
    frameEngine: entry.frameEngine,
    sourceSession: context.session || null,
    sourceFrame: context.frame || null,
    sourceResponseFrameID: context.responseFrameID || null,
    toolTargetSessionID: targetSessionID,
    targetFrameRuntime: runtime,
    crossSessionToolCall: true,
  };
}

function releaseToolTargetSession(context = {}) {
  let runtime = context.targetFrameRuntime;
  if (!runtime || typeof runtime.unpinSession !== 'function')
    return;

  runtime.unpinSession(context.toolTargetSessionID);
}

function enrichToolInput(input, context = {}) {
  let targetSessionID = normalizeSessionID(context.toolTargetSessionID || context.session?.id || input?._sessionID);
  let sourceSessionID = normalizeSessionID(context.sourceSession?.id || context.sourceFrame?.sessionID || context.frame?.sessionID);
  return {
    ...input,
    _agentID: context.agent?.id || null,
    _sessionID: targetSessionID || null,
    _sourceSessionID: context.crossSessionToolCall ? sourceSessionID || null : null,
    _frameID: context.frame?.id || null,
    _isCoordinator: context.isCoordinator === true,
  };
}

function normalizeToolInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return { value: input };

  return input;
}

function resolveToolOutputStore(executor, context = {}) {
  return executor.toolOutputStore
    || context.toolOutputStore
    || context.services?.toolOutputStore
    || resolveContextService(context, 'toolOutputStore');
}

function resolveContextService(context, name) {
  let appContext = context.services?.context || context.context;
  if (appContext?.has?.(name) && typeof appContext.require === 'function')
    return appContext.require(name);

  if (typeof appContext?.require === 'function') {
    try {
      return appContext.require(name);
    } catch (_error) {
      return null;
    }
  }

  return null;
}

function resolveFrameRuntime(context = {}) {
  return context.services?.frameRuntime || resolveContextService(context, 'frameRuntime');
}

function resolveShutdownState(executor, context = {}) {
  return executor?.shutdownState
    || context.shutdownState
    || context.services?.shutdownState
    || resolveContextService(context, 'shutdownState');
}

async function markToolCallStarted({ toolCallFrame, context = {} } = {}) {
  if (!toolCallFrame?.id || toolCallFrame.startedProcessingAt != null)
    return toolCallFrame;

  let frameEngine = await resolveFrameEngine(context);
  if (!frameEngine)
    return toolCallFrame;

  let existing = frameEngine.get?.(toolCallFrame.id) || toolCallFrame;
  let now = resolveClock(context)();
  let merged = frameEngine.merge([ {
    ...existing,
    startedProcessingAt: now,
  } ], {
    authorType: 'tool',
    authorID: toolCallFrame.authorID || 'tool',
    silent: true,
  });
  await flushFrameStore(context);
  return merged[0] || frameEngine.get?.(toolCallFrame.id) || { ...toolCallFrame, startedProcessingAt: now };
}

async function markToolCallFinished({ toolCallFrame, context = {}, finishedAt = null, status = 'success' } = {}) {
  if (!toolCallFrame?.id)
    return toolCallFrame;

  let frameEngine = await resolveFrameEngine(context);
  if (!frameEngine)
    return toolCallFrame;

  let existing = frameEngine.get?.(toolCallFrame.id) || toolCallFrame;
  // Older records may have finishedProcessingAt but still carry the original
  // running content/state. Repair those too: the durable call frame must agree
  // with its result frame, not merely have a completion timestamp.
  if (existing.finishedProcessingAt != null
    && existing.content?.status === status
    && existing.state?.status === status)
    return existing;

  let now = finishedAt ?? resolveClock(context)();
  let merged = frameEngine.merge([ {
    ...existing,
    startedProcessingAt: existing.startedProcessingAt ?? now,
    finishedProcessingAt: now,
    content: {
      ...(existing.content || {}),
      status,
      finishedAt: now,
    },
    state: {
      ...(existing.state || {}),
      status,
    },
  } ], {
    authorType: 'tool',
    authorID: existing.authorID || 'tool',
    silent: true,
  });
  await flushFrameStore(context);
  return merged[0] || frameEngine.get?.(toolCallFrame.id) || {
    ...toolCallFrame,
    finishedProcessingAt: now,
    content: { ...(toolCallFrame.content || {}), status, finishedAt: now },
    state: { ...(toolCallFrame.state || {}), status },
  };
}

// Tools whose invocation is plumbing rather than conversation.
//
// `ask-user` is here because the request IS the question. The tool call frame
// renders an expandable "ask-user({...})" with the question's raw JSON in it,
// and the real question appears separately, as a Question frame the user can
// actually answer. Showing both means every question arrives twice: once as a
// form, once as a blob of the agent's arguments. Owner's ruling: the request
// should not show up in the UI at all.
//
// Only these two frame types are hidden. The Question frame is the asking —
// hiding that would hide the question itself, which is the surface this whole
// feature exists to render.
const HIDDEN_TOOL_CALL_TOOLS = new Set([ 'ask-user' ]);

// A hidden frame is stored and replayable but not rendered, so the request stays
// auditable without taking up the thread.
export function hidesToolCallFrames(toolName, ToolClass = null) {
  let name = typeof toolName === 'string' && toolName !== ''
    ? toolName
    : (ToolClass?.featureName || ToolClass?.toolName || '');

  return HIDDEN_TOOL_CALL_TOOLS.has(name);
}

async function recordToolCallFrame({ toolName, ToolClass = null, input, context = {} } = {}) {
  let frameEngine = await resolveFrameEngine(context);
  let sessionID = context.session?.id || input?._sessionID;
  if (!frameEngine || !sessionID)
    return null;

  let now = resolveClock(context)();
  let toolCallID = randomUUID();
  let frame = {
    id: frameEngine.idGenerator?.() || randomUUID(),
    type: resolveToolFrameType(toolName, ToolClass),
    sessionID,
    interactionID: context.frame?.interactionID || context.interactionID || null,
    parentID: resolveToolCallParentID(context),
    authorType: 'agent',
    authorID: context.agent?.id || input?._agentID || null,
    authorDisplayName: context.agent?.name || context.agent?.id || input?._agentID || null,
    timestamp: now,
    createdAt: now,
    updatedAt: now,
    startedProcessingAt: null,
    finishedProcessingAt: null,
    hidden: hidesToolCallFrames(toolName, ToolClass),
    deleted: false,
    content: {
      toolName,
      phase: 'call',
      toolCallID,
      status: 'running',
      input: sanitizeVisibleToolInput(input),
      startedAt: now,
      ...crossSessionToolMetadata(context, input),
    },
    state: {
      status: 'running',
    },
  };

  let merged = frameEngine.merge([ frame ], {
    authorType: 'agent',
    authorID: context.agent?.id || input?._agentID || null,
  });
  await flushFrameStore(context);
  return merged[0] || frameEngine.get?.(frame.id) || frame;
}

async function recordToolResultFrame({
  toolName,
  ToolClass = null,
  input,
  context = {},
  toolCallFrame = null,
  storedOutput = null,
  agentResult = null,
  status = 'success',
  error = null,
} = {}) {
  let frameEngine = await resolveFrameEngine(context);
  let sessionID = context.session?.id || input?._sessionID;
  if (!frameEngine || !sessionID)
    return null;

  let now = resolveClock(context)();
  let content = createToolResultContent({
    toolName,
    ToolClass,
    toolCallFrame,
    input,
    storedOutput,
    agentResult,
    status,
    error,
    finishedAt: now,
    context,
  });
  let frame = {
    id: frameEngine.idGenerator?.() || randomUUID(),
    type: resolveToolFrameType(toolName, ToolClass),
    sessionID,
    interactionID: context.frame?.interactionID || context.interactionID || null,
    parentID: toolCallFrame?.id || context.responseFrameID || context.frame?.id || null,
    authorType: 'tool',
    authorID: toolName,
    authorDisplayName: toolName,
    timestamp: now,
    createdAt: now,
    updatedAt: now,
    startedProcessingAt: now,
    finishedProcessingAt: now,
    hidden: hidesToolCallFrames(toolName, ToolClass),
    deleted: false,
    content,
    state: {
      status,
    },
  };

  let merged = frameEngine.merge([ frame ], {
    authorType: 'tool',
    authorID: toolName,
  });
  await flushFrameStore(context);
  let resultFrame = merged[0] || frameEngine.get?.(frame.id) || frame;
  if (toolCallFrame)
    await markToolCallFinished({ toolCallFrame, context, finishedAt: now, status });
  return resultFrame;
}

async function recordToolErrorFrame({ toolName, ToolClass = null, input, context, toolCallFrame, toolOutputStore, error }) {
  let storedOutput = null;
  if (toolOutputStore?.storeToolOutput) {
    try {
      storedOutput = await toolOutputStore.storeToolOutput({
        toolName,
        input,
        result: serializeToolError(error),
        context,
      });
    } catch (_storeError) {
      storedOutput = null;
    }
  }

  await recordToolResultFrame({
    toolName,
    ToolClass,
    input,
    context,
    toolCallFrame,
    storedOutput,
    status: 'error',
    error,
  });
}

async function resolveFrameEngine(context = {}) {
  if (context.frameEngine)
    return context.frameEngine;

  if (context.services?.frameEngine)
    return context.services.frameEngine;

  let sessionID = context.session?.id || context.frame?.sessionID;
  let runtime = context.services?.frameRuntime || resolveContextService(context, 'frameRuntime');
  if (!sessionID || typeof runtime?.ensureSessionEntry !== 'function')
    return null;

  let entry = await runtime.ensureSessionEntry(sessionID);
  return entry?.frameEngine || null;
}

function resolveClock(context = {}) {
  if (typeof context.clock === 'function')
    return context.clock;

  if (typeof context.services?.clock === 'function')
    return context.services.clock;

  return Date.now;
}

async function flushFrameStore(context = {}) {
  await context.services?.frameRuntime?.frameStore?.flush?.();
  await resolveContextService(context, 'frameRuntime')?.frameStore?.flush?.();
}

function createToolResultContent({ toolName, ToolClass, toolCallFrame, input, storedOutput, agentResult, status, error, finishedAt, context = {} }) {
  let metadata = storedOutput?.metadata || {};
  let outputID = storedOutput?.id || agentResult?.toolOutputID || null;
  let sizeBytes = normalizeNonNegativeInteger(storedOutput?.sizeBytes ?? metadata.sizeBytes ?? agentResult?.sizeBytes, 0);
  let preview = typeof metadata.contentPreview === 'string'
    ? metadata.contentPreview
    : previewString(agentResult || serializeToolError(error));
  let references = resolveToolReferences({ ToolClass, result: storedOutput?.result ?? agentResult, status });

  return {
    toolName,
    phase: 'result',
    toolCallID: toolCallFrame?.content?.toolCallID || null,
    toolCallFrameID: toolCallFrame?.id || null,
    input: sanitizeVisibleToolInput(input),
    toolOutputID: outputID,
    status,
    inline: agentResult?.inline === true,
    stored: Boolean(outputID),
    sizeBytes,
    resultType: metadata.resultType || null,
    format: metadata.format || null,
    preview: truncate(preview, 8192),
    message: status === 'error'
      ? (error?.message || 'Tool execution failed')
      : agentResult?.message || '',
    retrieval: agentResult?.retrieval || metadata.retrieval || null,
    finishedAt,
    ...(references ? { references } : {}),
    ...crossSessionToolMetadata(context, input),
    ...(status === 'error' ? {
      error: serializeToolError(error),
    } : {}),
  };
}

// Ask the tool class to describe first-class entity references for its result.
// Best-effort: a misbehaving tool must not break result recording.
function resolveToolReferences({ ToolClass, result, status } = {}) {
  if (status === 'error')
    return null;

  if (typeof ToolClass?.referencesFor !== 'function' && typeof ToolClass?.prototype?.referencesFor !== 'function')
    return null;

  try {
    let resolver = typeof ToolClass.referencesFor === 'function'
      ? ToolClass.referencesFor.bind(ToolClass)
      : ToolClass.prototype.referencesFor.bind(ToolClass.prototype);
    let references = resolver(result);
    return normalizeToolReferences(references);
  } catch (_error) {
    return null;
  }
}

function normalizeToolReferences(references) {
  if (!Array.isArray(references))
    return null;

  let output = [];
  for (let reference of references) {
    if (!reference || typeof reference !== 'object')
      continue;

    let type = typeof reference.type === 'string' ? reference.type.trim() : '';
    let id = typeof reference.id === 'string' ? reference.id.trim() : '';
    if (!type || !id)
      continue;

    output.push({ ...reference, type, id });
  }

  return output.length > 0 ? output : null;
}

function resolveToolCallParentID(context = {}) {
  if (context.crossSessionToolCall === true)
    return null;

  return context.responseFrameID || context.frame?.id || null;
}

function crossSessionToolMetadata(context = {}, input = {}) {
  if (context.crossSessionToolCall !== true)
    return {};

  return {
    targetSessionID: normalizeSessionID(context.session?.id || input?._sessionID),
    sourceSessionID: normalizeSessionID(context.sourceSession?.id || context.sourceFrame?.sessionID || input?._sourceSessionID),
    sourceFrameID: normalizeSessionID(context.sourceFrame?.id || context.frame?.id || input?._frameID),
    sourceResponseFrameID: normalizeSessionID(context.sourceResponseFrameID || context.responseFrameID),
  };
}

function serializeToolError(error) {
  return {
    name: error?.name || 'Error',
    message: error?.message || String(error || 'Tool execution failed'),
    code: error?.code || null,
    status: error?.status || null,
  };
}

function previewString(value) {
  if (typeof value === 'string')
    return value;

  try {
    return JSON.stringify(value, null, 2);
  } catch (_error) {
    return String(value ?? '');
  }
}

function truncate(value, maxLength) {
  let text = String(value ?? '');
  if (text.length <= maxLength)
    return text;

  return `${text.slice(0, maxLength)}...`;
}

function normalizeNonNegativeInteger(value, fallback) {
  let number = Number(value);
  if (!Number.isFinite(number) || number < 0)
    return fallback;

  return Math.trunc(number);
}

function normalizeSessionID(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : '';
}

function resolveToolFrameType(toolName, ToolClass) {
  let explicit = typeof ToolClass?.frameType === 'string' ? ToolClass.frameType.trim() : '';
  if (explicit)
    return explicit;

  return `${toolNameToPascal(toolName)}ToolFrame`;
}

function toolNameToPascal(toolName) {
  return String(toolName || 'tool')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`)
    .join('') || 'Tool';
}
