'use strict';

// Foreground wait for every tool call (owner ruling 2026-12-27): a tool that
// has not returned after the ShellTool grace window (2.5s) behaves like `exec`
// — the agent gets an immediate "still running in the background" result and
// is woken when the real completion lands. The tool call frame stays running
// until then; the normal result/error frame is recorded on completion.

import { randomUUID } from 'node:crypto';
import { DEFAULT_EXEC_GRACE_MS } from './process-manager-constants.mjs';
import {
  exceedsChainLimit,
  nextChainDepth,
} from '../runtime/autonomous-chain.mjs';

export const DEFAULT_TOOL_BACKGROUND_TIMEOUT_MS = DEFAULT_EXEC_GRACE_MS;
export const TOOL_BACKGROUND_AUTHOR_ID = 'internal:tool-background';
const MAX_WAKE_PREVIEW_CHARS = 2400;

export function normalizeToolBackgroundTimeoutMs(value, fallback = DEFAULT_TOOL_BACKGROUND_TIMEOUT_MS) {
  if (value === Infinity)
    return Infinity;
  if (value == null)
    return fallback;
  let number = Number(value);
  if (!Number.isFinite(number) || number < 0)
    return fallback;
  return number === 0 ? 0 : Math.trunc(number);
}

export async function raceToolExecution(executionPromise, timeoutMs) {
  if (!(Number.isFinite(timeoutMs) && timeoutMs > 0))
    return { timedOut: false, value: await executionPromise };

  let timer = null;
  let timeoutSymbol = Symbol('tool-background-timeout');
  try {
    let raced = await Promise.race([
      executionPromise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(timeoutSymbol), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (raced === timeoutSymbol)
      return { timedOut: true };
    return { timedOut: false, value: raced };
  } finally {
    if (timer)
      clearTimeout(timer);
  }
}

export function createPendingBackgroundResult({ toolName, toolCallFrame = null, timeoutMs = DEFAULT_TOOL_BACKGROUND_TIMEOUT_MS } = {}) {
  let callToolCallID = toolCallFrame?.content?.toolCallID || null;
  return {
    type: 'ToolBackground',
    toolName,
    toolCallID: callToolCallID,
    toolCallFrameID: toolCallFrame?.id || null,
    background: true,
    pending: true,
    status: 'running',
    timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : null,
    message: `The ${toolName} tool is still running in the background. You'll be notified when the tool completes. There is no need to poll or repeat the call; continue with other work, or end the turn if nothing else is actionable.`,
  };
}

export async function scheduleToolBackgroundWake({
  toolName,
  input = {},
  context = {},
  toolCallFrame = null,
  toolResultFrame = null,
  storedOutput = null,
  agentResult = null,
  error = null,
  logger = console,
} = {}) {
  let frameRuntime = resolveFrameRuntime(context);
  if (!frameRuntime?.ensureSessionEntry) {
    warnWakeSkipped(logger, toolName, 'no-frame-runtime', 'no frame runtime is available');
    return null;
  }

  let sessionID = context.crossSessionToolCall === true
    ? (context.sourceSession?.id || context.sourceFrame?.sessionID || context.session?.id)
    : (context.session?.id || context.frame?.sessionID || context.toolTargetSessionID);
  let agentID = context.agent?.id || input?._agentID || null;
  if (!sessionID || !agentID) {
    warnWakeSkipped(logger, toolName, 'no-agent-or-session',
      `missing agent or session identity (sessionID=${sessionID || 'none'} agentID=${agentID || 'none'})`);
    return null;
  }

  let triggerFrame = context.crossSessionToolCall === true ? context.sourceFrame : context.frame;
  let depth = nextChainDepth(triggerFrame);
  if (exceedsChainLimit(depth)) {
    warnWakeSkipped(logger, toolName, 'chain-limit', 'the autonomous-chain limit was reached');
    return null;
  }

  try {
    let entry = await frameRuntime.ensureSessionEntry(sessionID);
    if (!entry?.frameEngine) {
      warnWakeSkipped(logger, toolName, 'no-session-entry',
        `session entry has no frame engine (sessionID=${sessionID})`);
      return null;
    }

    let frameID = frameRuntime.idGenerator?.() || randomUUID();
    let now = Number(frameRuntime.clock?.() || Date.now());
    let outputID = storedOutput?.metadata?.id || storedOutput?.id || agentResult?.toolOutputID || null;
    let text = buildWakeText({ toolName, agentResult, error, outputID });
    let wake = {
      id: frameID,
      type: 'UserMessage',
      sessionID,
      interactionID: context.frame?.interactionID || toolCallFrame?.interactionID || sessionID,
      parentID: triggerFrame?.id || toolCallFrame?.parentID || toolCallFrame?.id || null,
      authorType: 'system',
      authorID: TOOL_BACKGROUND_AUTHOR_ID,
      targetAgentID: agentID,
      continuationDepth: depth,
      timestamp: now,
      createdAt: now,
      updatedAt: now,
      scheduledAt: now,
      scheduledStatus: 'pending',
      hidden: true,
      deleted: false,
      continuation: {
        kind: 'tool-background-completion',
        toolName,
        toolCallID: toolCallFrame?.content?.toolCallID || null,
        toolCallFrameID: toolCallFrame?.id || null,
        toolResultFrameID: toolResultFrame?.id || null,
        toolOutputID: outputID,
        continuationDepth: depth,
        createdAt: now,
      },
      content: {
        text,
        status: 'scheduled',
        reason: 'tool-background-completion',
        toolName,
        toolCallID: toolCallFrame?.content?.toolCallID || null,
        toolCallFrameID: toolCallFrame?.id || null,
        toolResultFrameID: toolResultFrame?.id || null,
        toolOutputID: outputID,
        outcome: error ? 'error' : 'success',
      },
    };

    let merged = entry.frameEngine.merge([ wake ], {
      authorType: 'system',
      authorID: TOOL_BACKGROUND_AUTHOR_ID,
      silent: true,
    });
    frameRuntime.scheduledFrames?.trackFrames?.(merged.length > 0 ? merged : [ wake ]);
    await frameRuntime.frameStore?.flush?.();
    await frameRuntime.processScheduledFrames?.();
    return merged[0] || wake;
  } catch (wakeError) {
    logger?.warn?.(`Failed to schedule background tool wake for ${toolName}: ${wakeError?.message || wakeError}`);
    return null;
  }
}

function warnWakeSkipped(logger, toolName, reason, detail) {
  let name = typeof toolName === 'string' && toolName.trim() !== '' ? toolName : 'unknown';
  logger?.warn?.(`Background tool ${name} completed but the wake was skipped (${reason}): ${detail}.`);
}

function buildWakeText({ toolName, agentResult, error, outputID }) {
  if (error) {
    return [
      `Background tool "${toolName}" failed: ${error?.message || String(error)}.`,
      'Continue from the current state; adjust the call or report the failure.',
    ].join('\n');
  }

  let preview = backgroundResultPreview(agentResult);
  let lines = [ `Background tool "${toolName}" completed.` ];
  if (preview)
    lines.push(preview);
  if (outputID)
    lines.push(`Full output is stored as tool output ID ${outputID}; use output-read or output-grep if you need more than the preview.`);
  lines.push('The tool result frame is now in the session. Continue the task from the current state.');
  return lines.join('\n');
}

function backgroundResultPreview(agentResult) {
  let value = agentResult && typeof agentResult === 'object' && 'result' in agentResult
    ? agentResult.result
    : agentResult;
  let text;
  if (typeof value === 'string') {
    text = value;
  } else {
    try {
      text = JSON.stringify(value, null, 2);
    } catch (_error) {
      text = String(value ?? '');
    }
  }
  text = String(text ?? '').trim();
  if (text.length === 0)
    return '';
  return text.length > MAX_WAKE_PREVIEW_CHARS
    ? `${text.slice(0, MAX_WAKE_PREVIEW_CHARS)}\n... [preview truncated]`
    : text;
}

function resolveFrameRuntime(context = {}) {
  if (context.targetFrameRuntime)
    return context.targetFrameRuntime;
  if (context.services?.frameRuntime)
    return context.services.frameRuntime;
  if (context.frameRuntime)
    return context.frameRuntime;

  let appContext = context.services?.context || context.context;
  if (appContext?.has?.('frameRuntime') && typeof appContext.require === 'function')
    return appContext.require('frameRuntime');
  if (typeof appContext?.require === 'function') {
    try {
      return appContext.require('frameRuntime');
    } catch (_error) {
      return null;
    }
  }
  return null;
}
