import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createLoopToolDefinitions,
  createLoopTools,
} from '../../../src/core/plugins/agent-loop-tools.mjs';

// Reachability, not unit green: these call the SAME production entry points the
// provider and the loop call (`createLoopToolDefinitions`, `createLoopTools`),
// with a context carrying a resolved window the way
// `AgentInterface.executeAskStep` now supplies one.

const names = (definitions) => definitions.map((definition) => definition.name).sort();
const SMALL = 32768;
const LARGE = 131072;

test('a small window really does narrow the toolset', () => {
  let large = createLoopToolDefinitions({ isCoordinator: false, contextWindowTokens: LARGE });
  let small = createLoopToolDefinitions({ isCoordinator: false, contextWindowTokens: SMALL });
  assert.equal(large.length, 9);
  assert.ok(small.length < large.length);
  // The protocol floor survives; convenience does not.
  let kept = new Set(names(small));
  for (let name of [ 'end-turn', 'continue-turn', 'progress', 'stop' ])
    assert.ok(kept.has(name), `${name} must survive a small window`);
  assert.ok(!kept.has('help'));
});

test('a coordinator keeps route at a small window, because it must delegate', () => {
  let small = createLoopToolDefinitions({ isCoordinator: true, contextWindowTokens: SMALL });
  assert.ok(names(small).includes('route'));
});

test('an unresolved window strips nothing, so no bot loses a tool by accident', () => {
  let definitions = createLoopToolDefinitions({ isCoordinator: false });
  assert.equal(definitions.length, 9);
  assert.deepEqual(names(definitions), names(
    createLoopToolDefinitions({ isCoordinator: false, contextWindowTokens: null })));
});

test('a scripted agent keeps its script machinery at a small window', () => {
  let definitions = createLoopToolDefinitions({
    isCoordinator: false,
    contextWindowTokens: SMALL,
    agent: { behaviorScript: 'phase one { do it }' },
  });
  let kept = new Set(names(definitions));
  for (let name of [ 'next-step', 'script-set', 'script-get', 'stop' ])
    assert.ok(kept.has(name), `${name} must survive for a scripted agent`);
});

test('the handlers are exactly the tools the model was shown', () => {
  for (let contextWindowTokens of [ SMALL, LARGE, null ]) {
    for (let isCoordinator of [ false, true ]) {
      let context = { isCoordinator, contextWindowTokens };
      let definitions = names(createLoopToolDefinitions(context));
      let handlers = Object.keys(createLoopTools({}, context)).sort();
      assert.deepEqual(handlers, definitions,
        `handlers and definitions disagree at window=${contextWindowTokens} coordinator=${isCoordinator}`);
    }
  }
});
