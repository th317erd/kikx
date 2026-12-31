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

// A re-wake exists to pull a silent turn back into the loop, not to starve the
// session's serial chain. A zero-delay continuation re-grabs the slot tens of
// milliseconds after end-turn and blocks queued SystemHandoff wakes behind it;
// back off by chain depth (capped) so other work can run and runaway chains are
// visible in time rather than spinning at full speed.
export const REWAKE_BASE_DELAY_MS = 1000;
export const REWAKE_MAX_DELAY_MS = 15000;

export function reWakeDelayMs(chainDepth = 1) {
  let depth = Math.max(1, Math.trunc(Number(chainDepth) || 1));
  let exponent = Math.min(depth - 1, 4);
  return Math.min(REWAKE_BASE_DELAY_MS * (2 ** exponent), REWAKE_MAX_DELAY_MS);
}

// Counts for the evidence gates: accept the gate's own {open,total} tally or
// a raw todo store state ({items}) — callers hand us either shape.
export function normalizeTodoCounts(value) {
  if (!value || typeof value !== 'object')
    return null;
  if (Number.isFinite(value.open) && Number.isFinite(value.total))
    return { open: Math.max(0, Math.trunc(value.open)), total: Math.max(0, Math.trunc(value.total)) };
  if (!Array.isArray(value.items))
    return null;
  const tally = (items) => {
    let open = 0;
    let total = 0;
    for (const item of items) {
      if (!item)
        continue;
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
  return tally(value.items);
}

export function resolveTurnCompletionContinuation({ agent, continuation, finalized, todos = null, chainDepth = 1 } = {}) {
  if (continuation)
    return continuation;
  if (finalized)
    return null;
  if (!agent?.behaviorScript) {
    // Owner report (2026-12-17, Miri on atlas): a SCRIPTLESS agent got no
    // forcing of any kind — both paths keyed on behaviorScript — so freeform
    // coordinators went silent after every small step and needed a manual
    // kick. Evidence doctrine, extended: open todos vouch that work remains.
    const counts = normalizeTodoCounts(todos);
    if (counts && counts.open > 0) {
      logScriptExec('rewake-continue', {
        agent: typeof agent?.id === 'string' ? agent.id : null,
        unscripted: true,
        open: counts.open,
      });
      return {
        continuationPrompt: `Your turn ended while todos remain open (${counts.open} open). Continue now: take the next unblocked todo and proceed, or give the user a real answer. Do not stop while work remains.`,
        delayMs: reWakeDelayMs(chainDepth),
      };
    }
    return null;
  }
  logScriptExec('rewake-continue', {
    agent: typeof agent?.id === 'string' ? agent.id : null,
    finalized: finalized === true,
  });
  return { continuationPrompt: REWAKE_NEXT_ACTION, delayMs: reWakeDelayMs(chainDepth) };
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
  if (typeof agent?.behaviorScript !== 'string' || agent.behaviorScript.trim() === '') {
    // Owner report (2026-12-17, "Miri keeps stopping"): the unscripted path
    // returned null BEFORE any check, so atlas logged end-turn-permitted
    // reason:"none" — a silent stop — on a scriptless coordinator with open
    // todos. Silence with evidence of remaining work is refused for
    // scriptless agents too; everything else keeps the legacy permit.
    const raw = typeof reason === 'string' ? reason.trim().toLowerCase().replace(/[\s_]+/g, '-') : '';
    const silence = raw === '' || raw === 'none';
    const counts = normalizeTodoCounts(todos);
    if (silence && counts && counts.open > 0) {
      logScriptExec('end-turn-refused', {
        agent: typeof agent?.id === 'string' ? agent.id : null,
        phase: null,
        reason: raw || 'none',
        source: 'unscripted-silence-with-open-todos',
        open: counts.open,
        total: counts.total,
      });
      return `You ended your turn without a reason while ${counts.open} todo(s) are still open. The work is not done: take the next unblocked todo and continue, or answer the user with a real reply (end-turn reason "responding-to-user" plus the reply text). If you are waiting on a process or wake, say so explicitly — do not end in silence.`;
    }
    return null;
  }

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
