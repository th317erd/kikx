'use strict';

import { ToolExecutionService } from '../tools/tool-execution-service.mjs';
import { refuseScriptedEndTurn } from '../agents/turn-completion.mjs';
import { BEHAVIOR_SCRIPT_PC_FIELD, SCRIPT_STALL_GUARD_FIELD } from '../agents/script-limits.mjs';
import { resolveScriptEvent } from '../scripts/script-events.mjs';
import { nextStallGuardState, buildStallNotice } from '../scripts/stall-guard.mjs';
import {
  AGENT_TOOL_DEFINITIONS,
  AGENT_TOOL_NAME_PATTERN,
  DELEGATION_TOOL_NAMES,
  REVIEW_ONLY_AGENT_PATTERN,
  REVIEW_ONLY_TOOL_DENYLIST,
} from './agent-tool-definitions.mjs';
import { normalizeMood, normalizeMoodWord } from '../../shared/mood.mjs';
import {
  cloneJSON,
  normalizeContinuationRequest,
  normalizeOptionalPromptString,
  normalizeReason,
  normalizeRequiredToolString,
  normalizeRouteRequest,
  normalizeStringArray,
  normalizeToolResponseContent,
  readToolString,
  resolveService,
  sessionGeneration,
} from './agent-normalizers.mjs';
import { recordForward } from './agent-loop-state.mjs';
import {
  CHARACTER_COMPRESSED_FIELD,
  MAX_CHARACTER_COMPRESSED_LENGTH,
} from '../agents/character-limits.mjs';
import {
  BEHAVIOR_SCRIPT_FIELD,
  normalizeBehaviorScript,
} from '../agents/script-limits.mjs';
import { checkAgentMutationAllowedForSession } from '../agents/mutation-authority.mjs';
import { getBehaviorScript, listBehaviorScripts } from '../scripts/script-registry.mjs';

export function createLoopToolDefinitions(context = {}) {
  let loopDefinitions = AGENT_TOOL_DEFINITIONS
    .filter((toolDefinition) => shouldExposeLoopTool(toolDefinition.name, context))
    .map((toolDefinition) => ({
      ...toolDefinition,
      parameters: cloneJSON(toolDefinition.parameters),
    }));

  return mergeToolDefinitions(loopDefinitions, createRegisteredToolDefinitions(context));
}

export function createLoopTools(state, context) {
  // `end-turn` sends a visible report when `summary`/`details` are present, or
  // ends the turn silently when both are omitted/empty (replacing the old
  // null-response).
  let endTurn = (content) => {
    let gateMessage = refuseScriptedEndTurn({
      agent: context?.agent,
      reason: typeof content?.reason === 'string' ? content.reason : '',
    });
    if (gateMessage)
      throw new TypeError(gateMessage);
    state.finalized = true;
    state.continuation = null;
    let normalized = normalizeToolResponseContent(content);
    let summary = normalizeBulletedSummary(content?.summary);
    let details = normalizeReportDetails(content?.details);
    let reason = typeof content?.reason === 'string' ? content.reason.trim() : '';
    if (summary !== '') {
      normalized = {
        ...normalized,
        text: details || summary,
        summary,
        turnReport: true,
      };
    }
    let hasText = typeof normalized.text === 'string' && normalized.text.trim() !== '';
    state.finalFrame = hasText
      ? { type: 'AgentMessage', content: normalized }
      : null;
    // The loop dispatches this after the final AgentMessage is yielded and
    // committed, so the coordinator does not race the child's visible report.
    if ((hasText && (summary !== '' || details !== '')) || reason !== '')
      state.endTurnNotice = {
        summary: hasText ? summary : '',
        details: hasText ? details : '',
        ...(reason !== '' ? { reason } : {}),
      };
    return { type: 'LoopControl', action: 'finalize', content: normalized };
  };
  let continueTurn = (content) => {
    let payload = (content && typeof content === 'object' && !Array.isArray(content)) ? content : {};
    let mood = normalizeMood(payload.mood);
    let moodWord = normalizeMoodWord(payload.moodWord);
    let continuation = normalizeContinuationRequest({
      ...payload,
      prompt: payload.nextAction || payload.continuationPrompt || payload.text,
    });
    state.finalized = true;
    state.continuation = continuation;
    let normalized = { ...normalizeToolResponseContent(content), mood, moodWord };
    let hasText = typeof normalized.text === 'string' && normalized.text.trim() !== '';
    state.finalFrame = hasText
      ? { type: 'AgentMessage', content: normalized }
      : null;
    return {
      type: 'LoopControl',
      action: 'respond-and-continue',
      content: normalized,
      continuation,
    };
  };
  let route = (input = {}) => {
    let request = normalizeRouteRequest(input);
    recordForward(state, request);
    return { type: 'LoopControl', action: 'route', ...request };
  };
  let breakLoop = (reason = '') => {
    state.break = true;
    return { type: 'LoopControl', action: 'break', reason: normalizeReason(reason) };
  };
  let progress = async (content) => await recordAgentProgress(content, context);
  let setCharacter = async (input) => await setAgentCharacter(input, context);
  let setScript = async (input) => await setAgentBehaviorScript(input, context);
  let nextStep = async (input) => await advanceAgentNextStep(input, context);
  let listScript = async (input) => await listAgentBehaviorScript(input, context);
  let help = (input) => formatToolHelp(input, context);

  let tools = {
    'end-turn': endTurn,
    'continue-turn': continueTurn,
    'stop': breakLoop,
    'progress': progress,
    'set-character': setCharacter,
    'script-set': setScript,
    'next-step': nextStep,
    'script-get': listScript,
    'help': help,
  };

  if (context.isCoordinator === true)
    tools['route'] = route;

  for (let [toolName, handler] of Object.entries(createRegisteredToolHandlers(context))) {
    if (!tools[toolName])
      tools[toolName] = handler;
  }

  return tools;
}

export function shouldExposeLoopTool(toolName, context = {}) {
  if (toolName === 'route'
    || toolName === 'session-control'
    || toolName === 'session-merge'
    || toolName === 'session-merge-status')
    return context.isCoordinator === true;

  return true;
}

// A tool only reaches an agent if its name matches AGENT_TOOL_NAME_PATTERN.
// Several plugins register namespaced tools ('discord:send',
// 'puppeteer:render_page'), and the colon makes such a tool unexposable: it
// installs, it registers, and then it is silently dropped from every agent's
// toolset - so no agent can ever call it and nothing raises an error. The
// registry keeps the registered name, because that name is also the execution
// and authority key; only the name shown to the model is rewritten. ':' becomes
// '__', the escaping the google plugin already uses to carry tool names through
// a wire protocol that rejects colons.
export const MODEL_TOOL_NAME_SEPARATOR = '__';

export function toModelToolName(toolName) {
  if (typeof toolName !== 'string')
    return toolName;
  return toolName.replace(/:/g, MODEL_TOOL_NAME_SEPARATOR);
}

export function createRegisteredToolDefinitions(context = {}) {
  let pluginRegistry = resolvePluginRegistry(context);
  if (!pluginRegistry?.getTools)
    return [];

  let definitions = [];
  let seenNames = new Set();
  for (let [toolName, ToolClass] of pluginRegistry.getTools()) {
    if (!shouldExposeRegisteredTool(toolName, ToolClass, context))
      continue;

    let exposedToolName = toModelToolName(toolName);
    if (seenNames.has(exposedToolName)) {
      // Two registered tools collapse onto one model-facing name. Exposing both
      // would make the model's choice ambiguous and could dispatch the wrong
      // tool, so refuse the later one loudly rather than guess.
      context?.logger?.warn?.(
        '[agent-tools] model-facing tool name collision: "' + toolName + '" '
        + 'exposes as "' + exposedToolName + '", which is already taken; skipping it');
      continue;
    }
    seenNames.add(exposedToolName);

    definitions.push({
      name: exposedToolName,
      description: ToolClass.description || ToolClass.displayName || toolName,
      help: ToolClass.help || ToolClass.description || '',
      parameters: withCrossSessionToolParameter(cloneJSON(ToolClass.inputSchema || {
        type: 'object',
        properties: {},
        additionalProperties: false,
      }), ToolClass),
    });
  }

  return definitions;
}

export function withCrossSessionToolParameter(schema, ToolClass = null) {
  let output = (schema && typeof schema === 'object' && !Array.isArray(schema))
    ? schema
    : {};

  if (output.type && output.type !== 'object')
    return output;

  output.type = 'object';
  output.properties = (output.properties && typeof output.properties === 'object' && !Array.isArray(output.properties))
    ? output.properties
    : {};

  let requiresTarget = ToolClass?.requiresTargetSessionID === true;
  if (!output.properties.session_id) {
    output.properties.session_id = {
      type: 'string',
      minLength: 1,
      description: requiresTarget
        ? 'Required target Kikx session ID. This tool writes to or controls that session. Call session-list with query=<title or id fragment> to find the exact ID; do not omit it or guess.'
        : 'Target Kikx session ID. The tool executes against that session; omit only to use the current session for read-only inspection. Use session-list to find an exact ID before changing another session.',
    };
  }

  if (requiresTarget) {
    output.required = Array.isArray(output.required) ? output.required : [];
    if (!output.required.includes('session_id'))
      output.required.push('session_id');
  }

  if (output.additionalProperties == null)
    output.additionalProperties = false;

  return output;
}

export function createRegisteredToolHandlers(context = {}) {
  let pluginRegistry = resolvePluginRegistry(context);
  if (!pluginRegistry?.getTools)
    return {};

  let toolExecutor = resolveToolExecutor(context);
  let handlers = {};
  for (let [toolName, ToolClass] of pluginRegistry.getTools()) {
    if (!shouldExposeLoopTool(toolName, context)
      || !shouldExposeRegisteredTool(toolName, ToolClass, context))
      continue;

    // Keyed by the model-facing name so a provider's tool call resolves, while
    // the closure keeps the registered name for execution and authority.
    let exposedToolName = toModelToolName(toolName);
    if (Object.prototype.hasOwnProperty.call(handlers, exposedToolName))
      continue;

    handlers[exposedToolName] = async (input = {}) => {
      return await toolExecutor.executeTool({
        toolName,
        ToolClass,
        input,
        context,
      });
    };
  }

  return handlers;
}

export function resolveToolExecutor(context = {}) {
  return context.toolExecutor
    || context.services?.toolExecutor
    || resolveService(context.services, 'toolExecutor')
    || new ToolExecutionService();
}

export function shouldExposeRegisteredTool(toolName, ToolClass, context = {}) {
  // The pattern gates the name the MODEL sees, not the registered name. A plugin may
  // legitimately register 'discord:send'; toModelToolName() rewrites it to a legal
  // wire name for exposure, so testing the raw registered name here would discard
  // the tool before that rewrite could happen - the exact defect this guards.
  return typeof toolName === 'string'
    && toolName.trim() !== ''
    && AGENT_TOOL_NAME_PATTERN.test(toModelToolName(toolName))
    && ToolClass?.exposeToAgents !== false
    && shouldExposeDelegationTool(toolName, context)
    && shouldExposeRoleTool(toolName, context);
}

export function shouldExposeDelegationTool(toolName, context = {}) {
  if (!DELEGATION_TOOL_NAMES.has(toolName))
    return true;

  return sessionGeneration(context.session) <= 0;
}

export function shouldExposeRoleTool(toolName, context = {}) {
  if (!REVIEW_ONLY_TOOL_DENYLIST.has(toolName))
    return true;

  if (hasExplicitWriteFilePermission(context))
    return true;

  return !isReviewOnlyAgent(context.agent);
}

export function hasExplicitWriteFilePermission(context = {}) {
  return context.allowWriteFile === true
    || context.agent?.allowWriteFile === true
    || context.agent?.permissions?.writeFile === true
    || context.agent?.config?.allowWriteFile === true
    || context.agent?.config?.permissions?.writeFile === true;
}

export function isReviewOnlyAgent(agent = {}) {
  let text = [
    agent.id,
    agent.name,
    agent.role,
    agent.character,
    agent.config?.role,
    agent.config?.character,
  ]
    .filter((value) => typeof value === 'string' && value.trim() !== '')
    .join(' ');

  return REVIEW_ONLY_AGENT_PATTERN.test(text);
}

export function mergeToolDefinitions(primary, secondary) {
  let merged = [];
  let seen = new Set();

  for (let definition of [ ...primary, ...secondary ]) {
    if (!definition?.name || seen.has(definition.name))
      continue;

    seen.add(definition.name);
    merged.push(definition);
  }

  return merged;
}

export async function dispatchForwards(context, state) {
  let forwardFrame = context.services?.forwardFrame;
  if (typeof forwardFrame !== 'function')
    return;

  for (let forward of state.forwards) {
    await forwardFrame({
      frame: context.frame,
      userFrame: context.userFrame || context.frame,
      agent: context.agent,
      session: context.session,
      targets: forward.targets,
      remove: forward.remove,
      message: forward.message,
    });
  }
}

// `help` tool: list every exposed tool with its one-line help, or return the
// full help/description/parameters for a single named tool. Builds the list from
// the same definitions the model received, so help can never drift from the
// actual tool set (including plugin-registered tools).
export function formatToolHelp(input = {}, context = {}) {
  let definitions = createLoopToolDefinitions(context);
  let requestedTool = readToolString(input, [ 'tool', 'toolName', 'name' ]).trim();

  if (requestedTool) {
    let match = definitions.find((definition) => definition.name === requestedTool);
    if (!match) {
      let names = definitions.map((definition) => definition.name).sort();
      return {
        type: 'ToolResult',
        action: 'help',
        content: {
          tool: requestedTool,
          found: false,
          message: `Unknown tool: ${requestedTool}. Available tools: ${names.join(', ')}`,
        },
      };
    }

    return {
      type: 'ToolResult',
      action: 'help',
      content: {
        tool: match.name,
        found: true,
        description: match.description || '',
        help: match.help || match.description || '',
        parameters: cloneJSON(match.parameters || {}),
      },
    };
  }

  let tools = definitions.map((definition) => ({
    name: definition.name,
    help: definition.help || definition.description || '',
  })).sort((left, right) => left.name.localeCompare(right.name));
  let text = tools.map((tool) => `- ${tool.name}: ${tool.help}`).join('\n');

  return {
    type: 'ToolResult',
    action: 'help',
    content: {
      tools,
      text,
    },
  };
}

export async function setAgentCharacter(input, context = {}) {
  let character = normalizeRequiredToolString(readToolString(input, [ 'character', 'description', 'text' ]), 'character');
  let compressedCharacter = normalizeRequiredToolString(
    readToolString(input, [
      'compressedCharacter',
      'compressedVersion',
      'shortVersion',
      'compressed',
      'characterShort',
      'shortCharacter',
    ]),
    'compressedCharacter',
  );
  if (compressedCharacter.length > MAX_CHARACTER_COMPRESSED_LENGTH)
    throw new TypeError(`compressedCharacter must be ${MAX_CHARACTER_COMPRESSED_LENGTH} characters or fewer`);

  let agentID = normalizeRequiredToolString(context.agent?.id, 'agent.id');
  let agentManager = resolveService(context.services, 'agentManager');
  if (!agentManager)
    throw new Error('set-character requires agentManager');

  let updated;
  if (typeof agentManager.updateAgentCharacter === 'function') {
    updated = await agentManager.updateAgentCharacter(agentID, character, compressedCharacter);
  } else if (typeof agentManager.updateAgent === 'function') {
    updated = await agentManager.updateAgent(agentID, {
      character,
      [CHARACTER_COMPRESSED_FIELD]: compressedCharacter,
    });
  } else {
    throw new Error('set-character requires agentManager.updateAgentCharacter()');
  }

  if (context.agent) {
    context.agent.character = updated?.character || character;
    context.agent[CHARACTER_COMPRESSED_FIELD] = updated?.[CHARACTER_COMPRESSED_FIELD] || compressedCharacter;
  }

  return {
    type: 'ToolResult',
    action: 'set-character',
    content: {
      agentID,
      character: updated?.character || character,
      [CHARACTER_COMPRESSED_FIELD]: updated?.[CHARACTER_COMPRESSED_FIELD] || compressedCharacter,
    },
  };
}

export async function setAgentBehaviorScript(input, context = {}) {
  let scriptID = normalizeOptionalPromptString(readToolString(input, [ 'scriptID', 'templateID', 'template' ]));
  let script = normalizeOptionalPromptString(readToolString(input, [ 'behaviorScript', 'script', 'text' ]));
  let templateIR = null;

  if (scriptID) {
    let template = getBehaviorScript(scriptID);
    if (!template) {
      let known = listBehaviorScripts().map((entry) => entry.id).join(', ') || 'none';
      throw new TypeError(`Unknown behavior script template: ${scriptID}. Known templates: ${known}`);
    }
    script = template.script;
    if (template.ir)
      templateIR = template.ir;
  }

  if (!script)
    throw new TypeError('script-set requires behaviorScript text or a scriptID');

  script = normalizeBehaviorScript(script);

  let ir = input?.ir ?? input?.behaviorScriptIR ?? templateIR;
  if (ir !== undefined && ir !== null && (typeof ir !== 'object' || Array.isArray(ir)))
    throw new TypeError('script-set ir must be a compiled IR object');
  let compiledAt = normalizeOptionalPromptString(readToolString(input, [ 'compiledAt' ]));

  let targetAgentID = normalizeOptionalPromptString(readToolString(input, [ 'agentID', 'agent' ]))
    || normalizeOptionalPromptString(context.agent?.id);
  if (!targetAgentID)
    throw new TypeError('script-set requires an agent context or agent parameter');

  let actorID = normalizeOptionalPromptString(context.agent?.id);
  if (actorID && actorID !== targetAgentID) {
    let runtime = context.frameRuntime || context.services?.frameRuntime || null;
    let result = await checkAgentMutationAllowedForSession({
      actorAgentID: actorID,
      targetAgentID,
      session: context.session || null,
      runtime,
    });
    if (!result.allowed) {
      let error = new TypeError(`${actorID} may not modify ${targetAgentID} (${result.reason}). Only the agent itself, or a coordinator over descendants, may do that.`);
      error.status = 403;
      throw error;
    }
  }

  let agentManager = resolveService(context.services, 'agentManager');
  if (!agentManager?.updateAgentScript)
    throw new Error('script-set requires agentManager.updateAgentScript()');

  let updated = await agentManager.updateAgentScript(targetAgentID, script, { ir, compiledAt });

  if (context.agent && targetAgentID === context.agent.id)
    context.agent[BEHAVIOR_SCRIPT_FIELD] = updated?.[BEHAVIOR_SCRIPT_FIELD] || script;

  return {
    type: 'ToolResult',
    action: 'script-set',
    content: {
      agentID: targetAgentID,
      [BEHAVIOR_SCRIPT_FIELD]: updated?.[BEHAVIOR_SCRIPT_FIELD] || script,
      ...(scriptID ? { scriptID } : {}),
      ...(ir
        ? {
            irValidated: true,
            behaviorScriptCompiledAt: updated?.behaviorScriptCompiledAt ?? null,
          }
        : {}),
    },
  };
}

// P6 slice (b): next-step moves the scripted agent's program counter — an
// optional goto target validated against the compiled IR, otherwise the next
// phase in document order (wrapping bumps the lap). Same mutation-authority
// rule as script-set: self, or a coordinator over descendants.
export async function advanceAgentNextStep(input, context = {}) {
  let targetAgentID = normalizeOptionalPromptString(readToolString(input, [ 'agentID', 'agent' ]))
    || normalizeOptionalPromptString(context.agent?.id);
  if (!targetAgentID)
    throw new TypeError('next-step requires an agent context or agent parameter');

  let actorID = normalizeOptionalPromptString(context.agent?.id);
  if (actorID && actorID !== targetAgentID) {
    let runtime = context.frameRuntime || context.services?.frameRuntime || null;
    let result = await checkAgentMutationAllowedForSession({
      actorAgentID: actorID,
      targetAgentID,
      session: context.session || null,
      runtime,
    });
    if (!result.allowed) {
      let error = new TypeError(`${actorID} may not modify ${targetAgentID} (${result.reason}). Only the agent itself, or a coordinator over descendants, may do that.`);
      error.status = 403;
      throw error;
    }
  }

  let agentManager = resolveService(context.services, 'agentManager');
  if (!agentManager?.advanceAgentScriptPC)
    throw new Error('next-step requires agentManager.advanceAgentScriptPC()');

  let to = normalizeOptionalPromptString(readToolString(input, [ 'to', 'phase', 'goto' ]));
  let pc = await agentManager.advanceAgentScriptPC(targetAgentID, to ? { to } : undefined);
  if (context.agent && targetAgentID === context.agent.id)
    context.agent[BEHAVIOR_SCRIPT_PC_FIELD] = pc;

  // Event layer: after landing on the new phase, surface the script's
  // todoListEmpty handler when the target's todo list is genuinely empty —
  // the teleprompter line the model acts on (prove or plan). Graceful when
  // no todo store is present.
  let event;
  let record = typeof agentManager.getAgent === 'function'
    ? await agentManager.getAgent(targetAgentID)
    : null;
  let resolved = record ? resolveScriptEvent(record, 'todoListEmpty') : null;
  if (typeof resolved?.say === 'string') {
    let store = context.agentTodoStore || context.services?.agentTodoStore || null;
    if (typeof store?.getTodoState === 'function') {
      try {
        let state = await store.getTodoState(targetAgentID);
        let items = Array.isArray(state?.items) ? state.items : (Array.isArray(state) ? state : null);
        if (Array.isArray(items) && items.length === 0)
          event = { name: 'todoListEmpty', say: resolved.say, source: resolved.source };
      } catch (_error) {
        // A store failure must not break movement — the event is advisory.
      }
    }
  }

  // Stall guard (section 12.4): count ACCEPTED todos at every advance; N
  // consecutive zero-acceptance advances => stalled notice + owner question.
  // Guard state rides the agent record; a fresh script-set resets it.
  let stall;
  if (record) {
    let store = context.agentTodoStore || context.services?.agentTodoStore || null;
    if (typeof store?.getTodoState === 'function') {
      try {
        let todoState = await store.getTodoState(targetAgentID);
        let todoItems = Array.isArray(todoState?.items) ? todoState.items : [];
        let acceptCount = todoItems.filter((item) => item?.status === 'complete').length;
        let guard = nextStallGuardState(record[SCRIPT_STALL_GUARD_FIELD], { lap: pc.lap, acceptCount });
        if (typeof agentManager.updateAgent === 'function')
          await agentManager.updateAgent(targetAgentID, { [SCRIPT_STALL_GUARD_FIELD]: guard });
        if (guard.stalled)
          stall = { streak: guard.zeroAcceptStreak, notice: buildStallNotice(guard.zeroAcceptStreak) };
      } catch (_error) {
        // Advisory: a store failure must not break movement.
      }
    }
  }

  return {
    type: 'ToolResult',
    action: 'next-step',
    ...(event ? { event } : {}),
    ...(stall ? { stall } : {}),
    content: {
      agentID: targetAgentID,
      phase: pc.phase,
      lap: pc.lap,
    },
  };
}

export async function listAgentBehaviorScript(input, context = {}) {
  let targetAgentID = normalizeOptionalPromptString(readToolString(input, [ 'agentID', 'agent' ]))
    || normalizeOptionalPromptString(context.agent?.id);
  if (!targetAgentID)
    throw new TypeError('script-get requires an agent id or an agent context');

  let agentManager = resolveService(context.services, 'agentManager');
  if (!agentManager?.getAgent)
    throw new Error('script-get requires agentManager.getAgent()');

  let agent = await agentManager.getAgent(targetAgentID);
  if (!agent)
    throw new TypeError(`Unknown agent: ${targetAgentID}`);

  let script = typeof agent[BEHAVIOR_SCRIPT_FIELD] === 'string' ? agent[BEHAVIOR_SCRIPT_FIELD] : '';

  return {
    type: 'ToolResult',
    action: 'script-get',
    content: {
      agentID: agent.id || targetAgentID,
      name: agent.name || agent.id || targetAgentID,
      [BEHAVIOR_SCRIPT_FIELD]: script,
      hasScript: script !== '',
    },
  };
}

export async function recordAgentProgress(input, context = {}) {
  let text = normalizeRequiredToolString(readToolString(input, [ 'text', 'message', 'progress' ]), 'text');
  let mood = normalizeMood(input?.mood);
  let moodWord = normalizeMoodWord(input?.moodWord);
  let frameEngine = resolveFrameEngine(context);
  let sessionID = normalizeOptionalPromptString(context.session?.id || context.frame?.sessionID);
  let agentID = normalizeOptionalPromptString(context.agent?.id);
  if (!frameEngine || !sessionID || !agentID) {
    return {
      type: 'ToolResult',
      action: 'progress',
      content: {
        text,
        mood,
        moodWord,
        visible: false,
      },
    };
  }

  let now = resolveClock(context)();
  let progressFrame = {
    id: typeof frameEngine.idGenerator === 'function' ? frameEngine.idGenerator() : `progress:${now}`,
    type: 'AgentProgress',
    sessionID,
    interactionID: context.frame?.interactionID || null,
    parentID: context.responseFrameID || context.frame?.id || null,
    authorType: 'agent',
    authorID: agentID,
    authorDisplayName: context.agent?.name || agentID,
    timestamp: now,
    createdAt: now,
    updatedAt: now,
    hidden: false,
    deleted: false,
    agentRoute: context.responseFrameID ? frameEngine.get?.(context.responseFrameID)?.agentRoute : undefined,
    content: {
      text,
      mood,
      moodWord,
      status: 'progress',
      responseFrameID: context.responseFrameID || null,
    },
  };

  frameEngine.merge([ progressFrame ], {
    authorType: 'agent',
    authorID: agentID,
  });
  await context.services?.frameRuntime?.frameStore?.flush?.();

  return {
    type: 'ToolResult',
    action: 'progress',
    content: {
      text,
      mood,
      moodWord,
      visible: true,
      frameID: progressFrame.id,
    },
  };
}

function normalizeBulletedSummary(value) {
  let text = typeof value === 'string' ? value.trim() : '';
  if (text === '')
    return '';

  let lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  let firstBullet = lines.findIndex(isBulletLine);
  if (firstBullet === -1)
    return lines.map((line) => `- ${line}`).join('\n');

  // Keep the goals-completed paragraph as prose; only the steps after it form
  // the bulleted list. Legacy bullet-only summaries remain unchanged.
  let intro = lines.slice(0, firstBullet);
  let steps = lines
    .slice(firstBullet)
    .map((line) => isBulletLine(line) ? line : `- ${line}`);

  return intro.length > 0
    ? `${intro.join('\n')}\n\n${steps.join('\n')}`
    : steps.join('\n');
}

function isBulletLine(line) {
  return /^[-*•]\s+/.test(line);
}

function normalizeReportDetails(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : '';
}

export function resolveFrameEngine(context = {}) {
  return context.frameEngine
    || context.services?.frameEngine
    || resolveService(context.services, 'frameEngine');
}

export function resolveClock(context = {}) {
  if (typeof context.services?.clock === 'function')
    return context.services.clock;

  if (typeof context.clock === 'function')
    return context.clock;

  return () => Date.now();
}

export function resolvePluginRegistry(context = {}) {
  if (context.pluginRegistry)
    return context.pluginRegistry;

  return resolveService(context.services, 'pluginRegistry');
}
