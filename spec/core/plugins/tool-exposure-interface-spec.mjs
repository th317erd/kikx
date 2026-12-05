'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { AgentInterface } from '../../../src/core/plugins/index.mjs';

// Reachability through the REAL step runner, not the definitions helper.
//
// `createLoopToolDefinitions` being correct is not proof that a turn is budgeted:
// the window has to reach it from the interface. This drives
// `AgentInterface.executeAskStep` itself with a provider that resolves a window,
// and reads back what the provider was actually handed.

class RecordingProvider extends AgentInterface {
  static pluginID = 'recording';

  constructor(options = {}) {
    super(options);
    this.contextWindow = options.windowForTest ?? null;
    this.received = null;
    RecordingProvider.lastInstance = this;
  }

  resolveContextWindow() {
    return this.contextWindow;
  }

  getModels() {
    return [];
  }

  // The provider contract `executeAskStep` calls. It records the assembled
  // request and yields nothing, so the loop step completes without a transcript.
  async *ask(_message, params = {}) {
    this.received = {
      toolDefinitions: params.toolDefinitions || [],
      toolNames: Object.keys(params.tools || {}).sort(),
    };
  }
}

function providerWithWindow(windowForTest) {
  return new RecordingProvider({
    windowForTest,
    config: {},
    agent: { id: 'a1', name: 'A', config: {} },
    session: { id: 's1' },
    services: {},
  });
}

async function runStep(provider) {
  let state = { finalized: false };
  let context = {
    agent: { id: 'a1', name: 'A', config: {} },
    config: {},
    session: { id: 's1' },
    frame: { id: 'f1', content: { text: 'hello' } },
    services: {},
    isCoordinator: false,
  };

  for await (let _event of provider.executeAskStep({ type: 'ask' }, context, state)) {
    // drain
  }

  assert.ok(provider.received, 'the provider was never asked, so nothing was proven');
  return provider.received;
}

test('a small window narrows the request a real turn sends', async () => {
  let small = await runStep(providerWithWindow(32768));
  let large = await runStep(providerWithWindow(131072));

  assert.equal(large.toolDefinitions.length, 9);
  assert.ok(small.toolDefinitions.length < large.toolDefinitions.length,
    'a 32k turn must be sent fewer tools than a 128k turn');

  // The handler map the loop dispatches agrees with what the provider was shown.
  assert.deepEqual(small.toolNames, small.toolDefinitions.map((definition) => definition.name).sort());
  assert.deepEqual(large.toolNames, large.toolDefinitions.map((definition) => definition.name).sort());
});

test('an unresolvable window sends every tool, so no capability is lost silently', async () => {
  let received = await runStep(providerWithWindow(null));
  assert.equal(received.toolDefinitions.length, 9);
});

test('the protocol floor survives a small window on a real turn', async () => {
  let received = await runStep(providerWithWindow(32768));
  let names = new Set(received.toolDefinitions.map((definition) => definition.name));
  for (let name of [ 'end-turn', 'continue-turn', 'progress', 'stop' ])
    assert.ok(names.has(name), `${name} must reach a 32k turn`);
});
