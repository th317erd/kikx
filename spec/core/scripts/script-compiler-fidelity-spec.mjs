'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { compileScriptSource } from '../../../src/core/scripts/script-compiler.mjs';
import { ir as coordinatorV6IR } from '../../../src/core/scripts/library/coordinator-v6.mjs';

// Fidelity holes found by adversarial testing of P6 slice (a). Each one was RED
// against c16fd5b7. The sibling script-compiler-spec pinned the lossy shape as
// correct ({ say, goto } merged from two directives), so it could never fail;
// these assert what the merge actually does to repeated keys.

test('a repeated directive key in a handler is REFUSED, not last-wins', () => {
  // Object.assign({}, ...items) kept only the LAST value, so 'first' ended up
  // nowhere in the compiled IR with no error at all.
  const src = [
    'SCRIPT chain_loss',
    'events {',
    '  endTurn -> "first" -> "second"',
    '}',
    '',
    'phase a {',
    '  branch {',
    '    "x" -> goto a',
    '  }',
    '}',
    '',
  ].join('\n');

  assert.throws(
    () => compileScriptSource(src),
    /repeats the "say" directive/,
    'a repeated directive key must fail loudly, not silently keep the last',
  );
});

test('two different gotos chained in a handler are refused, not collapsed', () => {
  const src = [
    'SCRIPT dup',
    'events {',
    '  todoListEmpty -> goto a -> goto b',
    '}',
    'phase a {',
    '  branch {',
    '    "x" -> goto a',
    '  }',
    '}',
    'phase b {',
    '  branch {',
    '    "x" -> goto b',
    '  }',
    '}',
    '',
  ].join('\n');
  assert.throws(() => compileScriptSource(src), /repeats the "goto" directive/);
});

test('a repeated event name in one events block is refused', () => {
  const src = 'SCRIPT twice\nevents {\n  endTurn -> "one"\n  endTurn -> "two"\n}\nphase a {\n  branch {\n    "x" -> goto a\n  }\n}\n';
  assert.throws(() => compileScriptSource(src), /declared twice/);
});

test('a DISTINCT-key chain still merges, because nothing is lost', () => {
  // This is the shape coordinator_v6 depends on: the message plus the move.
  const src = [
    'SCRIPT keeps',
    'phase a {',
    '  branch {',
    '    "x" -> goto a',
    '  }',
    '  events {',
    '    todoListEmpty -> "Prove before advancing." -> goto a',
    '  }',
    '}',
    '',
  ].join('\n');
  const ir = compileScriptSource(src);
  assert.deepEqual(ir.phases[0].events.todoListEmpty, { say: 'Prove before advancing.', goto: 'a' });
});

test('the shipped coordinator_v6 script compiles and keeps every event', () => {
  assert.deepEqual(
    coordinatorV6IR.phases.map((phase) => phase.id),
    [ '1_set_vision', '2_plan_mission', '3_confirm_plan', '4_implement', '5_prove', '6_check_vision' ],
  );
  assert.match(coordinatorV6IR.events.endTurn.say, /not complete/i);
  assert.match(coordinatorV6IR.events.userResponded.say, /Vision and Mission/i);
  assert.deepEqual(
    coordinatorV6IR.phases.find((phase) => phase.id === '4_implement').events.todoListEmpty,
    {
      say: 'Prove before advancing: is everything from the plan actually in the list, with proof?',
      goto: '5_prove',
    },
  );
});

test('a stray or unbalanced brace is reported as a brace error', () => {
  const stray = 'SCRIPT braces\n}\nphase a {\n  branch {\n    "x" -> goto a\n  }\n}\n';
  assert.throws(() => compileScriptSource(stray), /unexpected "}" outside any block/);
});
