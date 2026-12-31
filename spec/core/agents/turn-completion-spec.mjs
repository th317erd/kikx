'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  refuseScriptedEndTurn,
  resolveTurnCompletionContinuation,
} from '../../../src/core/agents/turn-completion.mjs';

// P5(b) (plan §12.2(6), §7 P5): the turn-completion hook decision, pure.
// Seam evidence: agent-route-frame-plugin.mjs:241 initializes continuation
// null and only schedules at :396 when a continue-turn supplied one — so a
// scripted agent going silent ended its run (the §12.1(a) complaint).
// end-turn marks state.finalized = true (agent-loop-tools.mjs:51), which is
// the legitimate-exit signal until P5(c) gates the tool itself.

const SCRIPTED = { id: 'a1', behaviorScript: 'SCRIPT coordinator_v6 ... END' };
const UNSCRIPTED = { id: 'a2', behaviorScript: '' };

test('scripted agent going silent gets a re-wake continuation', () => {
  let continuation = resolveTurnCompletionContinuation({
    agent: SCRIPTED,
    continuation: null,
    finalized: false,
  });
  assert.ok(continuation, 'expected a re-wake continuation, got null');
  assert.equal(typeof continuation.continuationPrompt, 'string');
  assert.ok(continuation.continuationPrompt.length > 0);
  assert.ok(continuation.delayMs > 0, 'a re-wake must never be scheduled at zero delay (slot starvation)');
});

test('re-wake delay backs off as the autonomous chain grows', () => {
  let first = resolveTurnCompletionContinuation({
    agent: SCRIPTED, continuation: null, finalized: false, chainDepth: 1,
  });
  let later = resolveTurnCompletionContinuation({
    agent: SCRIPTED, continuation: null, finalized: false, chainDepth: 4,
  });
  assert.ok(first.delayMs >= 1000);
  assert.ok(later.delayMs > first.delayMs, 'deeper chains must wait longer before re-taking the session slot');
  assert.ok(later.delayMs <= 15000, 'backoff must be capped');
});

test('unscripted agents keep the legacy silent end', () => {
  assert.equal(
    resolveTurnCompletionContinuation({ agent: UNSCRIPTED, continuation: null, finalized: false }),
    null,
  );
  assert.equal(
    resolveTurnCompletionContinuation({ agent: undefined, continuation: null, finalized: false }),
    null,
  );
});

test('end-turn (finalized) still stops — exits outrank the re-wake', () => {
  assert.equal(
    resolveTurnCompletionContinuation({ agent: SCRIPTED, continuation: null, finalized: true }),
    null,
  );
});

test('an existing continue-turn continuation passes through untouched', () => {
  let existing = { nextAction: 'next stroke', delayMs: 250 };
  assert.equal(
    resolveTurnCompletionContinuation({ agent: SCRIPTED, continuation: existing, finalized: false }),
    existing,
  );
});

// Owner report (2026-12-17, "Miri keeps stopping — I have to kick her"):
// unscripted agents bypassed BOTH forcing paths — refuseScriptedEndTurn
// returned null before any check, and resolveTurnCompletionContinuation
// keyed on behaviorScript — so atlas logs showed `end-turn-permitted
// reason:"none"` (silent stop) on a freeform coordinator with open todos.
// Evidence-based extension of the same doctrine: open todos vouch that work
// remains, scripted or not; without todos the legacy behavior is untouched.

test('X1: an unscripted agent going SILENT with open todos is refused at end-turn', () => {
  for (const reason of [ '', undefined, 'none' ]) {
    let message = refuseScriptedEndTurn({ agent: UNSCRIPTED, reason, todos: { open: 3, total: 5 } });
    assert.equal(typeof message, 'string', `silence reason ${JSON.stringify(reason)} must refuse when todos are open`);
    assert.match(message, /3 todo/);
    assert.match(message, /next/i);
    assert.doesNotMatch(message, /behaviorScript/, 'the message must fit a scriptless agent');
  }
});

test('X1b: unscripted silence WITHOUT open todos keeps the legacy permit', () => {
  assert.equal(refuseScriptedEndTurn({ agent: UNSCRIPTED, reason: '', todos: { open: 0, total: 0 } }), null);
  assert.equal(refuseScriptedEndTurn({ agent: UNSCRIPTED, reason: '' }), null);
});

test('X1c: unscripted real replies and permitted exits stay permitted even with open todos', () => {
  assert.equal(refuseScriptedEndTurn({
    agent: UNSCRIPTED, reason: 'responding-to-user', summary: 'Answering you now.', todos: { open: 3, total: 5 },
  }), null);
  assert.equal(refuseScriptedEndTurn({ agent: UNSCRIPTED, reason: 'blocked', todos: { open: 3, total: 5 } }), null);
});

test('X2: an unscripted agent with open todos gets a re-wake on a silent turn end', () => {
  let continuation = resolveTurnCompletionContinuation({
    agent: UNSCRIPTED, continuation: null, finalized: false, todos: { open: 3, total: 5 },
  });
  assert.ok(continuation, 'work remains: the turn must not end silently');
  assert.match(continuation.continuationPrompt, /todo/i);
  assert.match(continuation.continuationPrompt, /3 open|3 todo/i);
  assert.doesNotMatch(continuation.continuationPrompt, /behaviorScript/);
  assert.ok(continuation.delayMs > 0, 'open-todo re-wake must also yield the session slot');
  // Explicit exits still outrank the re-wake.
  assert.equal(resolveTurnCompletionContinuation({
    agent: UNSCRIPTED, continuation: null, finalized: true, todos: { open: 3, total: 5 },
  }), null);
  // Legacy: no todos evidence, no forcing.
  assert.equal(resolveTurnCompletionContinuation({
    agent: UNSCRIPTED, continuation: null, finalized: false,
  }), null);
});

// P5(c) — the end-turn gate (plan §12.1, §12.2(8)): a scripted agent may
// not end its turn until the script says so. Allowed exits are exactly the
// model-callable harness overrides: blocked-on-upstream yield, fatal error.
// task-complete/done is retired until done-semantics exist; step-complete
// rides continue-turn progress frames (§12.6).

test('P5(c): scripted end-turn with no permitted reason is refused with the §12.1 message', () => {
  let message = refuseScriptedEndTurn({
    agent: {
      behaviorScript: 'SCRIPT coordinator_v6 ... END',
      behaviorScriptPC: { phase: '4_implement', lap: 2, updatedAt: 'x' },
    },
    reason: '',
  });
  assert.equal(typeof message, 'string', 'expected a refusal message');
  assert.match(message, /not complete/i);
  assert.match(message, /4_implement/);
  assert.match(message, /question-create/);
  assert.match(message, /continue/i);
});

test('P5(c): done and step-complete are refused for scripted agents', () => {
  let agent = { behaviorScript: 'SCRIPT x ... END', behaviorScriptPC: { phase: '5_prove', lap: 1 } };
  for (let reason of [ 'done', 'task-complete', 'step-complete', 'nonsense' ])
    assert.equal(typeof refuseScriptedEndTurn({ agent, reason }), 'string', `reason ${reason} must refuse`);
});

test('P5(c): blocked and error remain permitted overrides', () => {
  let agent = { behaviorScript: 'SCRIPT x ... END', behaviorScriptPC: { phase: '4_implement', lap: 1 } };
  assert.equal(refuseScriptedEndTurn({ agent, reason: 'blocked' }), null);
  assert.equal(refuseScriptedEndTurn({ agent, reason: 'error' }), null);
});

test('P5(c): unscripted agents are never refused', () => {
  assert.equal(refuseScriptedEndTurn({ agent: { behaviorScript: '' }, reason: '' }), null);
  assert.equal(refuseScriptedEndTurn({ agent: undefined, reason: 'done' }), null);
});

test('P5(c): legacy text-only scripts (PC null) are refused with generic phase wording', () => {
  let message = refuseScriptedEndTurn({ agent: { behaviorScript: 'SCRIPT legacy ... END' }, reason: '' });
  assert.equal(typeof message, 'string');
  assert.match(message, /behaviorScript/i);
});

// Defect 5 fix (owner: "let's fix this", 2026-12-01; Zav's P6 report): the
// evidence-based done exit. task-complete/done is permitted ONLY when the
// todo list is verified all-complete (total >= 1 so an empty list cannot
// vouch); silence stays refused; the refusal for a done attempt NAMES the
// condition (facts outrank the teleprompter prose).

test('P5(d5): task-complete is permitted when every todo is verified complete', () => {
  let agent = {
    id: 'zav',
    behaviorScript: 'SCRIPT coordinator_v6 ... END',
    behaviorScriptIR: { version: 1, phases: [ { id: '5_prove', branch: [ { when: 'a', then: [ { continue: true } ] } ] } ] },
    behaviorScriptPC: { phase: '5_prove', lap: 1, updatedAt: 'x' },
  };
  assert.equal(refuseScriptedEndTurn({ agent, reason: 'task-complete', todos: { open: 0, total: 6 } }), null);
  assert.equal(refuseScriptedEndTurn({ agent, reason: 'done', todos: { open: 0, total: 1 } }), null);
});

test('P5(d5): a done attempt with open todos is refused and the message names the condition', () => {
  let agent = { behaviorScript: 'SCRIPT x', behaviorScriptIR: { version: 1, phases: [ { id: 'p', branch: [ { when: 'a', then: [ { continue: true } ] } ] } ] }, behaviorScriptPC: { phase: 'p', lap: 1 } };
  let message = refuseScriptedEndTurn({ agent, reason: 'task-complete', todos: { open: 2, total: 6 } });
  assert.equal(typeof message, 'string');
  assert.match(message, /2 todo\(s\) are still open/);
  assert.match(message, /only when every todo is complete/);
  assert.match(message, /question-create/);
});

test('P5(d5): an unverifiable or empty todo list cannot vouch for done', () => {
  let agent = { behaviorScript: 'SCRIPT x', behaviorScriptIR: { version: 1, phases: [ { id: 'p', branch: [ { when: 'a', then: [ { continue: true } ] } ] } ] }, behaviorScriptPC: { phase: 'p', lap: 1 } };
  let noData = refuseScriptedEndTurn({ agent, reason: 'task-complete' });
  assert.equal(typeof noData, 'string');
  assert.match(noData, /could not be verified/);
  let empty = refuseScriptedEndTurn({ agent, reason: 'done', todos: { open: 0, total: 0 } });
  assert.equal(typeof empty, 'string');
  assert.match(empty, /no todos to prove/);
});

test('P5(d5): evidence never rescues silence — empty/none reasons stay refused even with all todos complete', () => {
  let agent = { behaviorScript: 'SCRIPT x', behaviorScriptIR: { version: 1, phases: [ { id: 'p', branch: [ { when: 'a', then: [ { continue: true } ] } ] } ] }, behaviorScriptPC: { phase: 'p', lap: 1 } };
  for (const reason of [ '', 'none', 'progress', 'step-complete' ])
    assert.equal(typeof refuseScriptedEndTurn({ agent, reason, todos: { open: 0, total: 4 } }), 'string', `reason ${JSON.stringify(reason)} must refuse`);
});

// P5(e) — owner 2026-12-01: "we need to make an end-turn type of 'responding to
// user'". A reply to the user is a legitimate yield of the TURN, not completion
// of the SCRIPT: the agent stops because it is waiting on the user, and must not
// be re-woken into inventing work while the user reads. Because §12.1(a) exists
// to stop silent stops, the exit is EVIDENCE-BASED and derived by the gate
// itself: permitted only when the reply text (summary or details) is non-empty.
// A caller-supplied boolean is deliberately NOT trusted — it would be a forged
// excuse; the reply is the evidence.

test('P5(e): responding-to-user is permitted with open todos when the agent actually replied', () => {
  let agent = {
    behaviorScript: 'SCRIPT x ... END',
    behaviorScriptIR: { version: 1, phases: [ { id: 'p', branch: [ { when: 'a', then: [ { continue: true } ] } ] } ] },
    behaviorScriptPC: { phase: 'p', lap: 1 },
  };
  let todos = { open: 19, total: 37 };
  assert.equal(refuseScriptedEndTurn({ agent, reason: 'responding-to-user', summary: 'Here is the answer you asked for.', todos }), null);
  assert.equal(refuseScriptedEndTurn({ agent, reason: 'responding_to_user', details: 'Long form reply body.', todos }), null);
  assert.equal(refuseScriptedEndTurn({ agent, reason: 'Responding To User', summary: 'Reply.', todos }), null);
});

test('P5(e): responding-to-user with no reply text is refused — evidence never rescues silence', () => {
  let agent = { behaviorScript: 'SCRIPT x', behaviorScriptIR: { version: 1, phases: [ { id: 'p', branch: [ { when: 'a', then: [ { continue: true } ] } ] } ] }, behaviorScriptPC: { phase: 'p', lap: 1 } };
  for (const extra of [ {}, { summary: '' }, { summary: '   ', details: '' }, { hasReply: true } ]) {
    let message = refuseScriptedEndTurn({ agent, reason: 'responding-to-user', todos: { open: 3, total: 5 }, ...extra });
    assert.equal(typeof message, 'string', `responding-to-user with no reply must refuse (${JSON.stringify(extra)})`);
    assert.match(message, /not complete|refus/i);
  }
});

test('P5(e): a caller-supplied hasReply flag cannot forge the exit', () => {
  let agent = { behaviorScript: 'SCRIPT x', behaviorScriptIR: { version: 1, phases: [ { id: 'p', branch: [ { when: 'a', then: [ { continue: true } ] } ] } ] }, behaviorScriptPC: { phase: 'p', lap: 1 } };
  let forged = refuseScriptedEndTurn({ agent, reason: 'responding-to-user', hasReply: true, summary: '', details: '' });
  assert.equal(typeof forged, 'string', 'hasReply alone must not permit the exit');
});

 test('P5(e): the reply exit is turn-scoped, not a done exit — it does not need a complete list', () => {
  let agent = { behaviorScript: 'SCRIPT x', behaviorScriptIR: { version: 1, phases: [ { id: 'p', branch: [ { when: 'a', then: [ { continue: true } ] } ] } ] }, behaviorScriptPC: { phase: 'p', lap: 1 } };
  assert.equal(refuseScriptedEndTurn({ agent, reason: 'responding-to-user', summary: 'Reply.', todos: { open: 37, total: 37 } }), null);
});

test('P5(e): unscripted agents are unaffected by the new reason', () => {
  assert.equal(refuseScriptedEndTurn({ agent: { behaviorScript: '' }, reason: 'responding-to-user' }), null);
});
