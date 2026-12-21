'use strict';

import {
  markCoordinatorRoutedContent,
  notifyCoordinatorOfProgressUpdate,
  resolveCoordinatorUpdateTarget,
} from '../agents/coordinator-update-routing.mjs';

import { BEHAVIOR_SCRIPT_PC_FIELD, SCRIPT_STALL_GUARD_FIELD } from '../agents/script-limits.mjs';
import { resolveScriptEvent } from '../scripts/script-events.mjs';
import { resolveScriptIRForSet } from '../scripts/script-compile-on-set.mjs';
import { nextStallGuardState, buildStallNotice } from '../scripts/stall-guard.mjs';
import { logScriptExec } from '../scripts/script-logger.mjs';
import { advanceAgentNextStep } from './script-step-tool.mjs';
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
import { normalizeMood, normalizeMoodWord } from '../../shared/mood.mjs';
import {
  normalizeOptionalPromptString,
  normalizeRequiredToolString,
  readToolString,
  resolveService,
  sessionGeneration,
} from './agent-normalizers.mjs';
// These two stayed in `agent-loop-tools.mjs`; the handlers here call them, so
// they are the one place this module reaches back. Imported rather than
// duplicated: two implementations of "which frame engine" would drift.
import { resolveClock, resolveFrameEngine } from './agent-loop-tools.mjs';

// The agent's state-reading and state-editing tool handlers: `progress`,
// `set-character`, `script-set`, `script-get` and `next-step`.
//
// Split out of `agent-loop-tools.mjs` when that module crossed the 800-line hard
// cap (AGENTS.md). These are cohesive: each reads or mutates the RUNNING AGENT'S
// OWN RECORD -- mood/progress, persona, behavior script -- as opposed to the loop
// protocol (`end-turn`, `continue-turn`, `stop`), the tool registry and
// `formatToolHelp`, which all stay in `agent-loop-tools.mjs`.
//
// `formatToolHelp` stays behind on purpose: it builds its list from
// `createLoopToolDefinitions`, so moving it here would create a real import
// cycle rather than the one-way dependency below.
//
// ONE-WAY IMPORT: this module imports nothing from `agent-loop-tools.mjs`; that
// module imports these handlers back.
//
// Extracted with the plugin suite green before and after; no logic changed.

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
    .find((name) => typeof input?.[name] === 'string' || input?.[name] === null);
  let sourceProvided = sourceField !== undefined;
  // Owner Vision 2026-12-21: null (or an empty string) fully clears the script.
  let script = sourceProvided && input?.[sourceField] != null
    ? normalizeOptionalPromptString(input[sourceField])
    : '';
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
      agentManager: context.agentManager || context.services?.agentManager || null,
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
  // Owner ruling 2026-12-06: the Update card's collapsed line is the agent's
  // OWN one-line summary — carried verbatim when provided.
  let summary = typeof input?.summary === 'string' && input.summary.trim() !== ''
    ? input.summary.trim()
    : null;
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

  // Owner Vision 2026-12-21 (R4): when a coordinator exists above this agent,
  // the update is coordinator-routed (hidden from the user's Inbox facet) and a
  // notice tells the coordinator to summarize team progress.
  let routingTarget = null;
  try {
    routingTarget = await resolveCoordinatorUpdateTarget({ context, agentID, sessionID });
  } catch (_error) {
    routingTarget = null;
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
      ...(summary ? { summary } : {}),
      status: 'progress',
      responseFrameID: context.responseFrameID || null,
    },
  };

  if (routingTarget)
    progressFrame.content = markCoordinatorRoutedContent(progressFrame.content, routingTarget);

  frameEngine.merge([ progressFrame ], {
    authorType: 'agent',
    authorID: agentID,
  });
  await context.services?.frameRuntime?.frameStore?.flush?.();

  if (routingTarget) {
    try {
      await notifyCoordinatorOfProgressUpdate({
        context,
        agentID,
        sessionID,
        text,
        summary,
        target: routingTarget,
      });
    } catch (_error) {
      // Coordinator notice is advisory.
    }
  }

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

