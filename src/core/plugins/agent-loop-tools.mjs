'use strict';

import { ToolExecutionService } from '../tools/tool-execution-service.mjs';
import { refuseScriptedEndTurn } from '../agents/turn-completion.mjs';
import { BEHAVIOR_SCRIPT_PC_FIELD, SCRIPT_STALL_GUARD_FIELD } from '../agents/script-limits.mjs';
import { resolveScriptEvent } from '../scripts/script-events.mjs';
import { resolveScriptIRForSet } from '../scripts/script-compile-on-set.mjs';
import { nextStallGuardState, buildStallNotice } from '../scripts/stall-guard.mjs';
import { logScriptExec } from '../scripts/script-logger.mjs';
import { advanceAgentNextStep } from './script-step-tool.mjs';
import {
  requiredToolNamesFor,
  selectToolsWithinBudget,
} from './tool-exposure-budget.mjs';
import {
  AGENT_TOOL_DEFINITIONS,
  AGENT_TOOL_NAME_PATTERN,
  DELEGATION_TOOL_NAMES,
  MAX_END_TURN_SUMMARY_LENGTH,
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

  // A small window cannot afford every schema. This is the same selection the
  // handler map below applies, from the same inputs, so the model is never told
  // about a tool the loop will not dispatch -- or denied one it can.
  loopDefinitions = selectLoopToolDefinitionsWithinBudget(loopDefinitions, context);

  return mergeToolDefinitions(loopDefinitions, createRegisteredToolDefinitions(context));
}

export function createLoopTools(state, context) {
  // `end-turn` sends a visible report when `summary`/`details` are present, or
  // ends the turn silently when both are omitted/empty (replacing the old
  // null-response).
  let endTurn = (content) => {
    let endReason = typeof content?.reason === 'string' ? content.reason : '';
    // Defect 5: evidence for a done exit comes from the SAME todo snapshot
    // the brief showed this turn (context.todoState) — the gate judges the
    // list the agent was told about. Top-level items plus one-level children.
    let todos = null;
    if (endReason === 'task-complete' || endReason === 'done') {
      let items = context.todoState?.items;
      if (Array.isArray(items)) {
        const tally = (list) => {
          let open = 0;
          let total = 0;
          for (const item of list) {
            total += 1;
            if (item?.status !== 'complete')
              open += 1;
            if (Array.isArray(item?.children)) {
              const sub = tally(item.children);
              open += sub.open;
              total += sub.total;
            }
          }
          return { open, total };
        };
        todos = tally(items);
      }
    }
    let gateMessage = refuseScriptedEndTurn({
      agent: context?.agent,
      reason: endReason,
      todos,
      // P5(e): the raw (pre-normalisation) reply text is the evidence for a
      // responding-to-user exit - the gate judges what the user will read.
      summary: typeof content?.summary === 'string' ? content.summary : '',
      details: typeof content?.details === 'string' ? content.details : '',
    });
    if (gateMessage)
      throw new TypeError(gateMessage);
    // Owner-directed hard cap (2026-12-05): `summary` is the collapsed line the
    // user actually reads, so it must be a summary, not a book. Thrown BEFORE
    // finalize, so the refusal teaches the model to shorten summary and move the
    // overflow into `details` (deliberately uncapped). Judged on the raw argument,
    // like the scripted-exit gate above — no JSON-schema validator exists here.
    if (typeof content?.summary === 'string' && content.summary.length > MAX_END_TURN_SUMMARY_LENGTH) {
      throw new TypeError(
        `end-turn summary is ${content.summary.length} characters; the limit is ${MAX_END_TURN_SUMMARY_LENGTH} (Markdown included). `
        + 'Shorten summary to one or two sentences plus 2-5 one-line bullets, and move everything longer into details (details is uncapped).',
      );
    }
    logScriptExec('end-turn-permitted', {
      agent: typeof context.agent?.id === 'string' ? context.agent.id : null,
      reason: typeof content?.reason === 'string' && content.reason ? content.reason : 'none',
    });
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

  // Keep the handlers in exact agreement with the definitions the provider was
  // given. Two independent gates already drift here (`isCoordinator` is checked
  // once in `shouldExposeLoopTool` and again three lines above), and a handler
  // the model cannot see is dead code while a definition the loop cannot
  // dispatch is a broken tool call. One selection, one answer.
  let exposedNames = new Set(
    createLoopToolDefinitions(context).map((definition) => definition.name));
  for (let toolName of Object.keys(tools)) {
    if (!exposedNames.has(toolName))
      delete tools[toolName];
  }

  for (let [toolName, handler] of Object.entries(createRegisteredToolHandlers(context))) {
    if (!tools[toolName])
      tools[toolName] = handler;
  }

  return tools;
}

// The tool-exposure decision, in one place, so the definition list handed to
// the provider and the handler map handed to the loop can never disagree.
//
// `context.contextWindowTokens` is the window resolved for THIS agent (see
// AgentInterface.executeAskStep). When it is absent the selection keeps
// everything: an unresolved window must never cost a bot a tool.
export function selectLoopToolDefinitionsWithinBudget(definitions, context = {}) {
  return selectToolsWithinBudget(definitions, {
    contextWindowTokens: context?.contextWindowTokens,
    // Capability outranks budget: a scripted agent keeps its script machinery
    // and a coordinator keeps `route`, whatever the window.
    requiredNames: requiredToolNamesFor({
      hasScript: typeof context?.agent?.behaviorScript === 'string'
        && context.agent.behaviorScript.trim() !== '',
      isCoordinator: context?.isCoordinator === true,
    }),
  }).definitions;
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
  let sourceField = [ 'behaviorScript', 'script', 'text' ]
    .find((name) => typeof input?.[name] === 'string');
  let sourceProvided = sourceField !== undefined;
  let script = sourceProvided ? normalizeOptionalPromptString(input[sourceField]) : '';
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

  // Defect 1 (docs/reports/2026-12-01-agentic-scripts-p6-defect-report.md): an
  // ABSENT source is an error, but a PRESENT empty source clears the script —
  // the advertised behaviour. The old `if (!script)` conflated the two, so no
  // agent could ever clear its own script.
  if (scriptID === '' && !sourceProvided)
    throw new TypeError('script-set requires behaviorScript text or a scriptID');

  script = normalizeBehaviorScript(script);

  // Source is authoritative, so the IR must be DERIVED from it. An agent that
  // writes its own script can never hand-supply IR (the schema is
  // additionalProperties:false), and the old `input?.ir ?? templateIR` stored a
  // null IR behind a success result — a script that passed script-set and then
  // threw on the next turn's next-step. Clearing the script is the one case
  // that legitimately has no IR.
  let explicitIR = input?.ir !== undefined && input?.ir !== null
    ? input.ir
    : input?.behaviorScriptIR;
  let { ir, irCompiled } = resolveScriptIRForSet({
    source: script,
    ir: explicitIR,
    templateIR,
  });

  if (ir !== null && (typeof ir !== 'object' || Array.isArray(ir)))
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

  logScriptExec('script-set', {
    agent: targetAgentID,
    scriptID: scriptID || null,
    phases: Array.isArray(ir?.phases) ? ir.phases.length : null,
  });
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
            irCompiled,
            phases: Array.isArray(ir.phases) ? ir.phases.length : null,
            behaviorScriptCompiledAt: updated?.behaviorScriptCompiledAt ?? null,
          }
        : {}),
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
