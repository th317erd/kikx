'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { logScriptExec } from '../../../src/core/scripts/script-logger.mjs';
import { refuseScriptedEndTurn } from '../../../src/core/agents/turn-completion.mjs';
import { buildStartBrief } from '../../../src/core/plugins/agent-brief-template.mjs';
import { compileScriptSource } from '../../../src/core/scripts/script-compiler.mjs';

// P6 instrumentation (owner request): one channel — journalctl -u kikx-dev2-run
// -f | grep script-exec — proving the layer works in real time.

function captureLogs(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    fn();
  } finally {
    console.log = original;
  }
  return lines;
}

const SOURCE = [
  'SCRIPT log_demo',
  'events {',
  '  endTurn -> "SCRIPT-SAYS: not done yet."',
  '}',
  'phase p1_x {',
  '  branch {',
  '    "a" -> goto p2_y',
  '  }',
  '}',
  'phase p2_y {',
  '  branch {',
  '    "b" -> goto p1_x',
  '  }',
  '}',
  '',
].join('\n');

test('logScriptExec emits the greppable one-line shape', () => {
  let lines = captureLogs(() => logScriptExec('unit-event', { a: 1, phase: 'p1' }));
  assert.equal(lines.length, 1);
  assert.equal(lines[0], '[script-exec] unit-event {"a":1,"phase":"p1"}');
});

test('end-turn refusals log their event and script source', () => {
  const agent = {
    behaviorScript: 'SCRIPT log_demo',
    behaviorScriptIR: compileScriptSource(SOURCE),
    behaviorScriptPC: { phase: 'p1_x', lap: 2, updatedAt: 'x' },
  };
  let lines = captureLogs(() => {
    let message = refuseScriptedEndTurn({ agent, reason: 'step-complete' });
    assert.equal(message, 'SCRIPT-SAYS: not done yet.');
  });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[script-exec\] end-turn-refused /);
  assert.ok(lines[0].includes('"source":"global"'), `expected global source in: ${lines[0]}`);
  assert.ok(lines[0].includes('"phase":"p1_x"'));
  assert.ok(lines[0].includes('"reason":"step-complete"'));
});

test('brief cursor injection logs a per-turn heartbeat', () => {
  const agent = {
    behaviorScript: 'SCRIPT log_demo',
    behaviorScriptIR: compileScriptSource(SOURCE),
    behaviorScriptPC: { phase: 'p2_y', lap: 3, updatedAt: 'x' },
  };
  let lines = captureLogs(() => {
    let text = buildStartBrief({ agent, pluginRegistry: { listPromptSections: () => [] } }).text;
    assert.match(text, /Cursor — phase: p2_y \(lap 3\)/);
  });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[script-exec\] brief-cursor /);
  assert.ok(lines[0].includes('"phase":"p2_y"'));
  assert.ok(lines[0].includes('"lap":3'));
});
