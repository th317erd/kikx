'use strict';

import { resolveScriptEvent } from '../scripts/script-events.mjs';
import { logScriptExec } from '../scripts/script-logger.mjs';

// P5(b) — turn-completion hook (plan §12.2(6)): "scheduler re-wake —
// silence does not escape the loop." Called at the route seam where a turn
// finishes (agent-route-frame-plugin.mjs, where continuation was only ever
// scheduled if the model itself called continue-turn).
//
// Rules, owner-approved 2026-11-16:
// - a continuation already supplied (continue-turn) is the model's own
//   answer and passes through untouched;
// - `finalized` (end-turn ran) still stops the turn — exits outrank the
//   re-wake until P5(c) gates end-turn itself;
// - unscripted agents keep legacy behavior (empty behaviorScript = legacy);
// - a scripted agent that simply went silent gets re-woken with an active
//   line; the scheduled wake prompt is already script-aware (P2), so this
//   continuation only needs direction and zero delay.

export const REWAKE_NEXT_ACTION =
  'Agentic Script execution is not complete: resume your behaviorScript '
  + 'at your current phase and proceed. If you have questions, ask the user '
  + 'with question-create, then continue.';

export function resolveTurnCompletionContinuation({ agent, continuation, finalized } = {}) {
  if (continuation)
    return continuation;
  if (finalized)
    return null;
  if (!agent?.behaviorScript)
    return null;
  logScriptExec('rewake-continue', {
    agent: typeof agent?.id === 'string' ? agent.id : null,
    finalized: finalized === true,
  });
  return { continuationPrompt: REWAKE_NEXT_ACTION, delayMs: 0 };
}

// P5(c) — end-turn gate (plan §12.1, §12.2(8)). Returns the refusal
// message when a scripted agent asks to end its turn without a permitted
// exit, or null when ending is allowed. Permitted = the model-callable
// harness overrides: blocked-on-upstream yield and fatal error. done /
// task-complete is retired until done-semantics exist; step-complete
// rides continue-turn progress frames (§12.6); absent reason = the old
// silent stop — exactly the §12.1(a) complaint.
const PERMITTED_SCRIPT_END_REASONS = new Set([ 'blocked', 'error' ]);

// Reason spellings an agent actually reaches for; normalised so a wrong
// inflection cannot silently become an unpermitted exit.
function normalizeRespondReason(reason) {
  if (typeof reason !== 'string')
    return '';
  let squashed = reason.trim().toLowerCase().replace(/[\s_]+/g, '-');
  return squashed === 'responding-to-user' ? 'responding-to-user' : '';
}

export function refuseScriptedEndTurn({ agent, reason, todos, summary, details } = {}) {
  if (typeof agent?.behaviorScript !== 'string' || agent.behaviorScript.trim() === '')
    return null;

  let normalizedReason = typeof reason === 'string' ? reason.trim() : '';
  if (PERMITTED_SCRIPT_END_REASONS.has(normalizedReason))
    return null;

  // P5(e) - owner 2026-12-01: "we need to make an end-turn type of 'responding
  // to user'". A reply yields the TURN without claiming the SCRIPT is done, so
  // the agent stops while the user reads instead of being re-woken into
  // inventing work. The exit is EVIDENCE-BASED: the reply text IS the evidence,
  // read from the end-turn payload itself. A caller-supplied boolean is not
  // trusted - it would be a forged excuse. Silence stays refused (section
  // 12.1(a)); an empty reply is the old silent stop under a new name.
  if (normalizeRespondReason(normalizedReason) !== '') {
    let replied = (typeof summary === 'string' && summary.trim() !== '')
      || (typeof details === 'string' && details.trim() !== '');
    let phaseName = typeof agent?.behaviorScriptPC?.phase === 'string' ? agent.behaviorScriptPC.phase : null;
    if (replied) {
      logScriptExec('end-turn-permitted', {
        agent: typeof agent?.id === 'string' ? agent.id : null,
        phase: phaseName,
        reason: 'responding-to-user',
        source: 'reply',
      });
      return null;
    }
    logScriptExec('end-turn-refused', {
      agent: typeof agent?.id === 'string' ? agent.id : null,
      phase: phaseName,
      reason: normalizedReason || 'none',
      source: 'reply-empty',
    });
    return 'end-turn reason "responding-to-user" is refused: this exit is for '
      + 'answering the user, so it needs the reply itself (a non-empty summary or '
      + 'details). An empty reply is the silent stop section 12.1(a) forbids. '
      + 'If work remains, take the next unblocked todo; if you are waiting on the '
      + 'user, question-create and continue.';
  }

  // Defect 5 fix (owner 2026-12-01, "let's fix this"): the EVIDENCE-BASED
  // done exit. task-complete/done is permitted only when the todo list is
  // verified: every todo complete AND at least one todo exists (an empty
  // list cannot vouch, or a lazy agent escapes by never planning). Facts
  // outrank the teleprompter prose: a done attempt gets the condition
  // message, not the script's generic "not complete" line. Silence stays
  // refused — evidence never rescues an empty/none reason.
  const doneReason = normalizedReason === 'task-complete' || normalizedReason === 'done';
  if (doneReason) {
    if (todos && todos.total >= 1 && todos.open === 0)
      return null;
    let detail;
    if (!todos)
      detail = 'task-complete is refused: the todo list is not complete-or-verifiable right now — a done exit needs every todo complete and the list could not be verified.';
    else if (todos.total < 1)
      detail = 'task-complete is refused: there are no todos to prove the work against — a done exit needs todos and every one of them complete.';
    else
      detail = `task-complete is refused: ${todos.open} todo(s) are still open — a done exit is permitted only when every todo is complete.`;
    logScriptExec('end-turn-refused', {
      agent: typeof agent?.id === 'string' ? agent.id : null,
      phase: typeof agent?.behaviorScriptPC?.phase === 'string' ? agent.behaviorScriptPC.phase : null,
      reason: normalizedReason || 'none',
      source: 'gate-condition',
      open: todos ? todos.open : null,
      total: todos ? todos.total : null,
    });
    return `${detail} Permitted exits: blocked, error, responding-to-user (with a reply), task-complete (only when every todo is complete). If work remains, take the next unblocked todo; if you are waiting on the user, question-create and continue.`;
  }

  // Teleprompter rule (section 12.2(7)): when the script (or its active
  // phase) defines an endTurn handler, THAT text is the refusal — verbatim.
  const scripted = resolveScriptEvent(agent, 'endTurn');
  if (typeof scripted?.say === 'string' && scripted.say.trim() !== '') {
    logScriptExec('end-turn-refused', {
      agent: typeof agent?.id === 'string' ? agent.id : null,
      phase: typeof agent?.behaviorScriptPC?.phase === 'string' ? agent.behaviorScriptPC.phase : null,
      reason: normalizedReason || 'none',
      source: scripted.source,
    });
    return scripted.say;
  }

  let phase = typeof agent.behaviorScriptPC?.phase === 'string' && agent.behaviorScriptPC.phase !== ''
    ? agent.behaviorScriptPC.phase
    : 'your behaviorScript (no compiled phase — legacy text script)';
  let shown = normalizedReason === '' ? 'none' : normalizedReason;

  logScriptExec('end-turn-refused', {
    agent: typeof agent?.id === 'string' ? agent.id : null,
    phase: typeof agent?.behaviorScriptPC?.phase === 'string' ? agent.behaviorScriptPC.phase : null,
    reason: normalizedReason || 'none',
    source: 'fallback',
  });
  return 'Agentic Script execution is not complete — you are at phase "'
    + phase
    + '", and end-turn reason "'
    + shown
    + '" is not a permitted exit (permitted: blocked, error, or responding-to-user with a reply). The script has no terminal exit yet. '
    + 'If you have questions, ask the user with the question-create tool, then continue.';
}
