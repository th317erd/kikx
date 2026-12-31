'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { AgentRouteFramePluginBase } from '../../../src/core/agents/agent-route/agent-route-frame-plugin-base.mjs';
import { CHAIN_DEPTH_RESET_FIELD } from '../../../src/core/runtime/autonomous-chain.mjs';
import { AgentManager } from '../../../src/core/agents/agent-manager.mjs';
import { AgentInterface, PluginRegistry } from '../../../src/core/plugins/index.mjs';
import { compileScriptSource } from '../../../src/core/scripts/script-compiler.mjs';

// P6 slice (g) (plan section 7 P6, section 12.2(6)): the chain cap refreshes
// on PC advance — an advancing script restarts its autonomous-chain depth at
// 1 so only steps that make NO progress can trip the 64-step pause. The reset
// flag rides the agent record (field gate), is set by advanceAgentScriptPC
// and by a fresh script-set, and is consumed (cleared) by the scheduler.

const SOURCE = [
  'SCRIPT chain_demo',
  'events {',
  '  endTurn -> "n"',
  '}',
  'phase p1 {',
  '  branch {',
  '    "a" -> goto p2',
  '  }',
  '}',
  'phase p2 {',
  '  branch {',
  '    "b" -> goto p1',
  '  }',
  '}',
  '',
].join('\n');

class ChainTestProvider extends AgentInterface {
  static pluginID = 'chain-test';
  static displayName = 'Chain Test';
  static description = 'Provider for chain-refresh plumbing tests';
  static configFields = [];
}

function createMemoryStore() {
  let agents = new Map();
  return {
    async createAgent(input) {
      let id = `agent_${agents.size + 1}`;
      let agent = { id, enabled: true, createdAt: 1, updatedAt: 1, ...input };
      agents.set(id, agent);
      return agent;
    },
    async getAgent(id) {
      return agents.get(id);
    },
    async updateAgent(id, patch) {
      let agent = agents.get(id);
      Object.assign(agent, patch, { updatedAt: 2 });
      return agent;
    },
    async listAgents() {
      return [ ...agents.values() ];
    },
  };
}

function createManager() {
  let pluginRegistry = new PluginRegistry({ logger: { warn() {} } });
  pluginRegistry.registerAgentProvider('chain-test', ChainTestProvider);
  return new AgentManager({ pluginRegistry, agentStore: createMemoryStore() });
}

function createPluginHarness(agentObj, { frames = new Map() } = {}) {
  let nextID = 0;
  let pauses = [];
  let plugin = Object.create(AgentRouteFramePluginBase.prototype);
  plugin.context = {
    engine: {
      get: (id) => frames.get(id) || null,
      idGenerator: () => `frame_${++nextID}`,
      merge: (list) => {
        for (let frame of list)
          frames.set(frame.id, frame);
        return list;
      },
    },
    services: {},
  };
  plugin.clock = () => 1_000_000;
  plugin.postAutonomousPauseNotice = (options) => pauses.push(options);
  let services = {
    frameRuntime: { frameStore: { async flush() {} } },
    agentManager: {
      async updateAgent(id, patch) {
        Object.assign(agentObj, patch);
        return agentObj;
      },
    },
  };
  return { plugin, pauses, frames, services };
}

test('advanceAgentScriptPC arms the chain reset; a fresh script-set re-arms it and text-only clears it', async () => {
  let manager = createManager();
  let agent = await manager.createAgent({ name: 'C', pluginID: 'chain-test' });
  await manager.updateAgentScript(agent.id, 'SCRIPT chain_demo', { ir: compileScriptSource(SOURCE) });
  let stored = await manager.getAgent(agent.id);
  assert.equal(stored[CHAIN_DEPTH_RESET_FIELD], true, 'a compiled fresh run arms the refresh');
  await manager.advanceAgentScriptPC(agent.id);
  stored = await manager.getAgent(agent.id);
  assert.equal(stored[CHAIN_DEPTH_RESET_FIELD], true, 'advance keeps the refresh armed');
  await manager.updateAgentScript(agent.id, 'SCRIPT legacy text');
  stored = await manager.getAgent(agent.id);
  assert.equal(stored[CHAIN_DEPTH_RESET_FIELD], false, 'text-only legacy sets leave no pending refresh');
});

test('scheduled continuation restarts depth at 1 when the reset is armed, even past the cap; flag consumed', async () => {
  let agentObj = { id: 'a1', name: 'Coord', behaviorScript: 'SCRIPT x', [CHAIN_DEPTH_RESET_FIELD]: true };
  let frames = new Map();
  frames.set('resp1', { id: 'resp1', content: { text: 'x' } });
  let { plugin, pauses, services } = createPluginHarness(agentObj, { frames });

  let created = await plugin.scheduleAgentContinuation({
    agent: agentObj,
    frame: { id: 'f0', sessionID: 's1', continuationDepth: 64 },
    responseFrameID: 'resp1',
    continuation: { delayMs: 0, continuationPrompt: 'next' },
    services,
  });

  assert.ok(created, 'an advancing chain must NOT pause at the cap');
  assert.equal(pauses.length, 0);
  assert.equal(created.continuation.continuationDepth, 1, 'depth restarts at 1');
  assert.equal(agentObj[CHAIN_DEPTH_RESET_FIELD], false, 'the reset flag is consumed');
});

test('the reset flag is consumed through services.context when services.agentManager is not a direct property', async () => {
  let agentObj = { id: 'a1', name: 'Coord', behaviorScript: 'SCRIPT x', [CHAIN_DEPTH_RESET_FIELD]: true };
  let frames = new Map();
  frames.set('resp1', { id: 'resp1', content: { text: 'x' } });
  let { plugin, pauses, services } = createPluginHarness(agentObj, { frames });
  let manager = services.agentManager;
  delete services.agentManager;
  services.context = {
    has: (name) => name === 'agentManager',
    require: (name) => {
      if (name === 'agentManager')
        return manager;
      throw new Error(`missing service ${name}`);
    },
  };

  let created = await plugin.scheduleAgentContinuation({
    agent: agentObj,
    frame: { id: 'f0', sessionID: 's1', continuationDepth: 64 },
    responseFrameID: 'resp1',
    continuation: { delayMs: 0, continuationPrompt: 'next' },
    services,
  });

  assert.ok(created, 'an advancing chain must NOT pause at the cap');
  assert.equal(pauses.length, 0);
  assert.equal(agentObj[CHAIN_DEPTH_RESET_FIELD], false, 'the reset flag must be persisted as consumed through resolveService');
});

test('without the reset flag the cap still pauses (parity with existing behavior)', async () => {
  let agentObj = { id: 'a1', name: 'Coord' };
  let frames = new Map();
  frames.set('resp1', { id: 'resp1', content: { text: 'x' } });
  let { plugin, pauses, services } = createPluginHarness(agentObj, { frames });

  let result = await plugin.scheduleAgentContinuation({
    agent: agentObj,
    frame: { id: 'f0', sessionID: 's1', continuationDepth: 64 },
    responseFrameID: 'resp1',
    continuation: { delayMs: 0, continuationPrompt: 'next' },
    services,
  });

  assert.equal(result, null);
  assert.equal(pauses.length, 1);
});
