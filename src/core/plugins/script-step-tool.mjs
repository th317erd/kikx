'use strict';

// P6 slice (b) extraction (the 800-line hard cap forced the split, plan
// constraints): next-step movement + the event probe + the accepted-items
// stall guard, with the [script-exec] movement log. Same mutation-authority
// rule as script-set: self, or a coordinator over descendants.

import { normalizeOptionalPromptString, readToolString, resolveService } from './agent-normalizers.mjs';
import { checkAgentMutationAllowedForSession } from '../agents/mutation-authority.mjs';
import { BEHAVIOR_SCRIPT_PC_FIELD, SCRIPT_STALL_GUARD_FIELD } from '../agents/script-limits.mjs';
import { resolveScriptEvent } from '../scripts/script-events.mjs';
import { nextStallGuardState, buildStallNotice } from '../scripts/stall-guard.mjs';
import { logScriptExec } from '../scripts/script-logger.mjs';

// next-step moves the scripted agent's program counter — an optional goto
// target validated against the compiled IR, otherwise the next phase in
// document order (wrapping bumps the lap).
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
      agentManager: context.agentManager || context.services?.agentManager || null,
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
  let priorPhase = typeof context.agent?.behaviorScriptPC?.phase === 'string'
    ? context.agent.behaviorScriptPC.phase
    : null;
  let pc = await agentManager.advanceAgentScriptPC(targetAgentID, to ? { to } : undefined);
  if (context.agent && targetAgentID === context.agent.id)
    context.agent[BEHAVIOR_SCRIPT_PC_FIELD] = pc;

  // Event layer (section 12.2(7)): after landing on the new phase, surface
  // the script's todoListEmpty handler when the target's todo list is
  // genuinely empty — the teleprompter line the model acts on. Graceful when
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
        let todoState = await store.getTodoState(targetAgentID);
        let todoItems = Array.isArray(todoState?.items) ? todoState.items : [];
        if (Array.isArray(todoItems) && todoItems.length === 0)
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
        let acceptCount = countCompletedTodos(todoItems);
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

  // [script-exec] movement line — the cursor visibly stepping in real time.
  logScriptExec('next-step', {
    agent: targetAgentID,
    from: priorPhase,
    to: pc.phase,
    lap: pc.lap,
    event: event ? event.name : null,
    stall: stall ? stall.streak : null,
  });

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

// Accepted work is any completed todo, at every nesting depth — child todos
// (hierarchy, 2026-12-19) count as progress the same way top-level ones do.
export function countCompletedTodos(items) {
  let count = 0;
  for (let item of Array.isArray(items) ? items : []) {
    if (!item)
      continue;
    if (item.status === 'complete')
      count += 1;
    if (Array.isArray(item.children))
      count += countCompletedTodos(item.children);
  }
  return count;
}
