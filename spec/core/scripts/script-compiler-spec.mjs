'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { compileScriptSource } from '../../../src/core/scripts/script-compiler.mjs';
import { validateScriptIR } from '../../../src/core/scripts/script-ir.mjs';

// P6 slice (a) (plan section 7 P6, section 12.2(5)): deterministic compile of
// AGIS-flavored source into IR, closing the fidelity hole — the model never
// compiles its own script. Chain guarantee: every compile output must pass
// validateScriptIR (the same gate script-set applies).

const SOURCE = `
SCRIPT demo_v1

events {
  endTurn -> "Agentic Script execution is not complete. Continue."
}

phase 1_plan {
  >>>Plan the work.<<<
  branch {
    "plan is ready" -> goto 2_build
    "plan has gaps" -> {
      "Add a todo per gap, then re-check."
      -> goto 1_plan
    }
  }
}

phase 2_build {
  >>>Build it.<<<
  branch {
    "work remains" -> goto 2_build
    "work complete" -> {
      "Say so."
      -> continue
    }
  }
  events {
    todoListEmpty -> "Prove before advancing." -> goto 2_build
    userResponded -> "Fold the answer in and continue."
  }
}
`;

test('compiles source into well-formed IR', () => {
  const ir = compileScriptSource(SOURCE);
  assert.equal(ir.version, 1);
  assert.deepEqual(ir.phases.map((p) => p.id), [ '1_plan', '2_build' ]);
  assert.deepEqual(ir.phases[0].prose, [ 'Plan the work.' ]);
  assert.deepEqual(ir.events.endTurn, { say: 'Agentic Script execution is not complete. Continue.' });
  assert.deepEqual(ir.phases[0].branch[0], { when: 'plan is ready', then: [ { goto: '2_build' } ] });
  assert.deepEqual(ir.phases[0].branch[1], {
    when: 'plan has gaps',
    then: [ { say: 'Add a todo per gap, then re-check.' }, { goto: '1_plan' } ],
  });
  assert.deepEqual(ir.phases[1].branch[1].then, [ { say: 'Say so.' }, { continue: true } ]);
  assert.deepEqual(ir.phases[1].events.todoListEmpty, { say: 'Prove before advancing.', goto: '2_build' });
  assert.deepEqual(ir.phases[1].events.userResponded, { say: 'Fold the answer in and continue.' });
});

test('every compiled IR passes the script-set validator (the fidelity chain)', () => {
  const result = validateScriptIR(compileScriptSource(SOURCE));
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.labels.sort(), [ '1_plan', '2_build' ]);
});

test('real coordinator-shaped source with six phases compiles and validates', () => {
  const six = [ 1, 2, 3, 4, 5, 6 ].map((n) => [
    'phase ' + n + '_step {',
    '  >>>Step ' + n + ' prose.<<<',
    '  branch {',
    '    "condition ' + n + '" -> goto ' + ((n % 6) + 1) + '_step',
    '  }',
    '}',
  ].join('\n')).join('\n\n');
  const src = 'SCRIPT six\n\nevents {\n  endTurn -> "Not complete."\n}\n\n' + six + '\n';
  const result = validateScriptIR(compileScriptSource(src));
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.labels.length, 6);
});

test('syntax errors carry the line number', () => {
  const bad = 'SCRIPT x\n\nphase 1_a {\n  branch {\n    "cond" goto 1_a\n  }\n}\n';
  assert.throws(() => compileScriptSource(bad), /line 5/);
});

test('missing phase or empty source is rejected', () => {
  assert.throws(() => compileScriptSource(''), /SCRIPT/);
  assert.throws(() => compileScriptSource('SCRIPT x\n'), /phase/i);
});
