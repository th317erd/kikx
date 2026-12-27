'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_EFFECTIVE_CONTEXT_WINDOW_TOKENS,
  resolveEffectiveContextWindow,
  resolveSessionWindows,
  smallestParticipantWindow,
} from '../../../src/core/compaction/index.mjs';
import { AgentInterface, PluginRegistry } from '../../../src/core/plugins/index.mjs';

class WindowProvider extends AgentInterface {
  static pluginID = 'window-provider';

  static getModels() {
    return [ { id: 'model-a', contextWindow: 40000 } ];
  }

  resolveContextWindow(params = {}) {
    this.context = params;
    return 50000;
  }
}

class AsyncWindowProvider extends AgentInterface {
  static pluginID = 'async-window-provider';

  // The sync resolver cannot discover a remote alias and returns the safe 32k
  // fallback; the async resolver follows /api/show + /api/tags to the real 1M.
  resolveContextWindow() {
    return 32768;
  }

  async resolveContextWindowAsync() {
    return 1048576;
  }
}

class RejectingAsyncWindowProvider extends AgentInterface {
  static pluginID = 'rejecting-async-window-provider';

  resolveContextWindow() {
    return 40000;
  }

  async resolveContextWindowAsync() {
    throw new Error('discovery unavailable');
  }
}

class NoResolverProvider extends AgentInterface {
  static pluginID = 'no-resolver';

  static getModels() {
    return [ { id: 'legacy', contextWindow: 120000 } ];
  }

  contextWindowFor() {
    return null;
  }

  resolveContextWindow() {
    return null;
  }
}

test('resolveEffectiveContextWindow prefers the config override', () => {
  let window = resolveEffectiveContextWindow({
    agent: { id: 'a', pluginID: 'window-provider', config: { model: 'model-a', contextWindowTokens: 9000 } },
    providerClass: WindowProvider,
    catalog: [ { pluginID: 'window-provider', id: 'model-a', contextWindow: 40000 } ],
  });

  assert.equal(window, 9000);
});

test('resolveEffectiveContextWindow uses the provider resolver before the catalog', () => {
  let window = resolveEffectiveContextWindow({
    agent: { id: 'a', pluginID: 'window-provider', config: { model: 'model-a' } },
    providerClass: WindowProvider,
    catalog: [ { pluginID: 'window-provider', id: 'model-a', contextWindow: 40000 } ],
  });

  assert.equal(window, 50000);
});

test('resolveEffectiveContextWindow falls back to the catalog for providers without a resolver', () => {
  let window = resolveEffectiveContextWindow({
    agent: { id: 'a', pluginID: 'no-resolver', config: { model: 'legacy' } },
    providerClass: NoResolverProvider,
    catalog: [ { pluginID: 'no-resolver', id: 'legacy', contextWindow: 120000 } ],
  });

  assert.equal(window, 120000);
});

test('resolveEffectiveContextWindow returns a finite default when nothing resolves', () => {
  let window = resolveEffectiveContextWindow({
    agent: { id: 'a', pluginID: 'unknown-provider', config: {} },
    providerClass: null,
    catalog: [],
  });

  assert.equal(window, DEFAULT_EFFECTIVE_CONTEXT_WINDOW_TOKENS);
  assert.equal(Number.isFinite(window), true);
});

test('resolveEffectiveContextWindow ignores an invalid provider result and keeps falling back', () => {
  class BadWindowProvider extends AgentInterface {
    static pluginID = 'bad-window';
    resolveContextWindow() {
      return null;
    }
  }

  let window = resolveEffectiveContextWindow({
    agent: { id: 'a', pluginID: 'bad-window', config: { model: 'legacy' } },
    providerClass: BadWindowProvider,
    catalog: [ { pluginID: 'bad-window', id: 'legacy', contextWindow: 64000 } ],
  });

  assert.equal(window, 64000);
});

test('smallestParticipantWindow returns the minimum across participants', () => {
  let smallest = smallestParticipantWindow({
    agents: [
      { id: 'big', window: 200000 },
      { id: 'small', window: 32768 },
      { id: 'mid', window: 65536 },
    ],
  });

  assert.equal(smallest, 32768);
});

test('smallestParticipantWindow resolves windows for entries without a precomputed value', () => {
  let smallest = smallestParticipantWindow({
    agents: [
      { agent: { id: 'big', pluginID: 'window-provider', config: { model: 'model-a', contextWindowTokens: 100000 } } },
      { agent: { id: 'small', pluginID: 'catalog-only', config: { model: 'legacy' } } },
    ],
    catalog: [ { pluginID: 'catalog-only', id: 'legacy', contextWindow: 24000 } ],
  });

  assert.equal(smallest, 24000);
});

test('smallestParticipantWindow returns null for no participants', () => {
  assert.equal(smallestParticipantWindow({ agents: [] }), null);
  assert.equal(smallestParticipantWindow({}), null);
});

test('resolveSessionWindows loads participants and reports per-agent meta and the smallest window', async () => {
  let pluginRegistry = new PluginRegistry();
  pluginRegistry.registerAgentProvider('window-provider', WindowProvider);
  pluginRegistry.registerAgentProvider('no-resolver', NoResolverProvider);
  let agents = new Map([
    [ 'big', { id: 'big', pluginID: 'window-provider', config: { model: 'model-a' }, enabled: true } ],
    [ 'small', { id: 'small', pluginID: 'no-resolver', config: { model: 'legacy' }, enabled: true } ],
    [ 'gone', null ],
  ]);
  let agentManager = {
    async getAgent(agentID) {
      return agents.get(agentID) || null;
    },
    listModels() {
      return [
        { pluginID: 'window-provider', id: 'model-a', contextWindow: 40000 },
        { pluginID: 'no-resolver', id: 'legacy', contextWindow: 24000 },
      ];
    },
  };
  let result = await resolveSessionWindows({
    session: { id: 'ses_1', participantAgentIDs: [ 'big', 'small', 'gone' ] },
    agentManager,
    pluginRegistry,
    catalog: agentManager.listModels(),
  });

  assert.deepEqual(result.participants.map((participant) => participant.agent.id), [ 'big', 'small' ]);
  assert.deepEqual(result.participants.map((participant) => participant.window), [ 50000, 24000 ]);
  assert.equal(result.smallestWindow, 24000);
});

test('resolveSessionWindows prefers an async provider resolver for alias discovery', async () => {
  let pluginRegistry = new PluginRegistry();
  pluginRegistry.registerAgentProvider('async-window-provider', AsyncWindowProvider);
  let agentManager = {
    async getAgent() {
      return { id: 'alias', pluginID: 'async-window-provider', config: { model: 'MiMo' }, enabled: true };
    },
    listModels() { return []; },
  };
  let result = await resolveSessionWindows({
    session: { id: 'ses_alias', participantAgentIDs: [ 'alias' ] },
    agentManager,
    pluginRegistry,
    catalog: [],
  });
  assert.equal(result.smallestWindow, 1048576, 'async discovery must win over the 32k sync fallback');
});

test('resolveSessionWindows falls back to the sync resolver when async discovery rejects', async () => {
  let pluginRegistry = new PluginRegistry();
  pluginRegistry.registerAgentProvider('rejecting-async-window-provider', RejectingAsyncWindowProvider);
  let agentManager = {
    async getAgent() {
      return { id: 'alias', pluginID: 'rejecting-async-window-provider', config: { model: 'x' }, enabled: true };
    },
    listModels() { return []; },
  };
  let result = await resolveSessionWindows({
    session: { id: 'ses_alias', participantAgentIDs: [ 'alias' ] },
    agentManager,
    pluginRegistry,
    catalog: [],
  });
  assert.equal(result.smallestWindow, 40000);
});

// --- contextWindowFor must not guess ------------------------------------------
//
// `resolveContextWindow()` treats ANY finite positive result as authoritative and
// never consults the catalog. So a wrong window here is not a fallback: it is the
// number the compaction trigger is computed against. Measured consequence in
// /tmp/zav-reach.mjs: on a 32k window with all tool schemas counted, the trigger
// reads 62.6% of the hard limit with nothing left to compact.
//
// The old `models.find(...) || models[0]` silently substituted the FIRST model's
// window for an id the manifest does not know. That answers a different question
// than the one asked, and does it silently.

class ManifestProvider extends AgentInterface {
  static pluginID = 'manifest-provider';

  static getModels() {
    return [
      { id: 'small-model', contextWindow: 32768 },
      { id: 'large-model', contextWindow: 1048576 },
    ];
  }
}

test('contextWindowFor returns null for an unknown model id instead of borrowing another model window', () => {
  let provider = new ManifestProvider({ config: { model: 'no-such-model' } });

  // The id is not in the manifest, so the truthful answer is "unknown". Reporting
  // `small-model`'s 32768 makes the trigger compact against a window this agent is
  // not running, and nothing downstream can tell.
  assert.equal(
    provider.contextWindowFor('no-such-model'),
    null,
    'an unknown model id must report unknown, not the first manifest entry',
  );
  assert.equal(provider.resolveContextWindow({ config: { model: 'no-such-model' } }), null);
});

test('contextWindowFor still resolves an empty model id to the provider default', () => {
  // Deliberately NOT tightened: when no model is chosen at all there is no id to
  // contradict, and the provider's first entry is its declared default.
  let provider = new ManifestProvider({ config: {} });

  assert.equal(provider.contextWindowFor(undefined), 32768);
  assert.equal(provider.contextWindowFor(''), 32768);
});

test('contextWindowFor still resolves a known model id exactly', () => {
  let provider = new ManifestProvider({ config: { model: 'large-model' } });

  assert.equal(provider.contextWindowFor('large-model'), 1048576);
});
