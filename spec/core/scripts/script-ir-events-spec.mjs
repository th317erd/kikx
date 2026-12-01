'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { validateScriptIR } from '../../../src/core/scripts/script-ir.mjs';

// The validator is the ONLY gate script-set applies (P5(a)). Before this spec
// it never inspected event handlers at all, so every rule it enforced inside a
// branch arm was bypassable one line away inside `events { }`. Each case below
// is paired with a branch-arm control that DID fail before the fix, which is
// what proves the gap was the handler walk and not the rule.
//
// These construct IR objects directly rather than compiling them, so the
// validator is tested as a validator — a compile error must not stand in for a
// validation error.

const VALID_PHASE = { id: 'a', branch: [ { when: 'x', then: [ { goto: 'a' } ] } ] };

function irWith(events, extraPhases = []) {
  return { version: 1, phases: [ VALID_PHASE, ...extraPhases ], events };
}

test('a goto inside an event handler is validated against the phase labels', () => {
  const result = validateScriptIR(irWith({
    todoListEmpty: { say: 'go nowhere', goto: 'no_such_phase' },
  }));
  assert.equal(result.ok, false, 'a dangling event goto must be rejected');
  assert.match(result.errors.join(' '), /unknown label "no_such_phase" in goto/);
});

test('control: the same dangling goto in a branch arm is rejected', () => {
  const result = validateScriptIR({
    version: 1,
    phases: [ { id: 'a', branch: [ { when: 'x', then: [ { goto: 'no_such_phase' } ] } ] } ],
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /unknown label "no_such_phase" in goto/);
});

test('the banned "end" directive is refused inside an event handler too', () => {
  const result = validateScriptIR(irWith({ endTurn: { end: true } }));
  assert.equal(result.ok, false, '"end" must be banned everywhere, not just in arms');
  assert.match(result.errors.join(' '), /"end" is not permitted/);
});

test('control: the same "end" in a branch arm is rejected', () => {
  const result = validateScriptIR({
    version: 1,
    phases: [ { id: 'a', branch: [ { when: 'x', then: [ { end: true } ] } ] } ],
  });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /"end" is not permitted/);
});

test('an empty event handler object is refused rather than silently ignored', () => {
  const result = validateScriptIR(irWith({ endTurn: {} }));
  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /event endTurn: empty directive/);
});

test('an unknown event name is surfaced, because the runtime never looks it up', () => {
  const result = validateScriptIR(irWith({ endturn: { say: 'typo' } }));
  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /unknown event "endturn"/);
});

test('a valid global and phase-local event handler still passes', () => {
  const result = validateScriptIR({
    version: 1,
    phases: [
      {
        id: 'a',
        branch: [ { when: 'x', then: [ { goto: 'a' } ] } ],
        events: { todoListEmpty: { say: 'prove', goto: 'a' } },
      },
    ],
    events: {
      endTurn: { say: 'keep going' },
      userResponded: { say: 'fold it in' },
    },
  });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
});
