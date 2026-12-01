'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { buildStartBrief } from '../../../src/core/plugins/agent-brief-template.mjs';
import { compileScriptSource } from '../../../src/core/scripts/script-compiler.mjs';

// P6 slice (d) (plan section 7 P6): brief cursor injection — the start brief
// names the active phase and lap (plus the phase's prose guidance when the
// IR carries it) so a scripted agent always knows where its program counter
// sits. Legacy text-only scripts (no PC) and unscripted agents see no cursor.

const SOURCE = [
  'SCRIPT cursor_demo',
  'events {',
  '  endTurn -> "Not complete."',
  '}',
  'phase p1_build {',
  '  >>>Build the thing carefully.<<<',
  '  branch {',
  '    "done" -> goto p2_prove',
  '  }',
  '}',
  'phase p2_prove {',
  '  >>>Prove it thoroughly.<<<',
  '  branch {',
  '    "proven" -> goto p1_build',
  '  }',
  '}',
  '',
].join('\n');

const SCRIPT = 'SCRIPT cursor_demo ... END';

function briefFor(agent) {
  return buildStartBrief({
    agent,
    pluginRegistry: { listPromptSections: () => [] },
  }).text;
}

test('start brief carries the cursor: active phase, lap, and phase prose', () => {
  let text = briefFor({
    behaviorScript: SCRIPT,
    behaviorScriptIR: compileScriptSource(SOURCE),
    behaviorScriptPC: { phase: 'p2_prove', lap: 3, updatedAt: 'x' },
  });
  assert.match(text, /Cursor — phase: p2_prove \(lap 3\)/);
  assert.ok(text.includes('Prove it thoroughly.'), 'phase prose must ride the cursor');
  assert.ok(!text.includes('Build the thing carefully.'), 'only the active phase prose is injected');
  assert.ok(text.indexOf('Cursor — phase') < text.indexOf('AGIS EXECUTOR PREAMBLE'));
});

test('cursor works without IR (phase and lap only)', () => {
  let text = briefFor({
    behaviorScript: SCRIPT,
    behaviorScriptPC: { phase: 'p9', updatedAt: 'x' },
  });
  assert.match(text, /Cursor — phase: p9 \(lap 1\)/);
});

test('legacy text-only scripts see no cursor line', () => {
  let text = briefFor({ behaviorScript: SCRIPT });
  assert.doesNotMatch(text, /Cursor — phase/);
});

test('a program counter without script text injects nothing', () => {
  let text = briefFor({ behaviorScriptPC: { phase: 'p1', lap: 1 } });
  assert.doesNotMatch(text, /Cursor — phase/);
});

test('unscripted agents see no cursor line', () => {
  let text = briefFor({});
  assert.doesNotMatch(text, /Cursor — phase/);
});
