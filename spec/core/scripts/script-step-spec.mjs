'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { AgentManager } from '../../../src/core/agents/agent-manager.mjs';
import { AgentInterface, PluginRegistry } from '../../../src/core/plugins/index.mjs';
import { createLoopTools } from '../../../src/core/plugins/agent-loop-tools.mjs';
import { createLoopState } from '../../../src/core/plugins/agent-loop-state.mjs';
import { compileScriptSource } from '../../../src/core/scripts/script-compiler.mjs';

// P6 slice (b) (plan section 7 P6, section 12.2(7)): movement tools advance
// behaviorScriptPC — next-step with an optional goto target, validated
// against the compiled IR; no target = next phase in document order, wrapping
// bumps the lap. Unscripted or un-compiled agents are refused clearly.

const SOURCE = [
  'SCRIPT move_demo',
  '',
  'events {',
  '  endTurn -> "Not complete."',
  '}',
  '',
  'phase p1_build {',
  '  >>>Build.<<<',
  '  branch {',
  '    "done building" -> goto p2_prove',
  '  }',
  '}',
  '',
  'phase p2_prove {',
  '  >>>Prove.<<<',
  '  branch {',
  '    "proven" -> goto p1_build',
  '  }',
  '}',
  '',
].join('\n');

class StepTestProvider extends AgentInterface {
  static pluginID = 'step-test';
  static displayName = 'Step Test';
  static description = 'Provider for script-step plumbing tests';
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
      if (!agent)
        throw new Error(`missing ${id}`);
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
  pluginRegistry.registerAgentProvider('step-test', StepTestProvider);
  return new AgentManager({ pluginRegistry, agentStore: createMemoryStore() });
}

async function scriptedManager() {
  let manager = createManager();
  let agent = await manager.createAgent({ name: 'Mover', pluginID: 'step-test' });
  await manager.updateAgentScript(agent.id, 'SCRIPT move_demo', { ir: compileScriptSource(SOURCE) });
  return { manager, agent };
}

test('advance without a target walks phases in order and wraps with lap bump', async () => {
  let { manager, agent } = await scriptedManager();
  let pc = await manager.advanceAgentScriptPC(agent.id);
  assert.equal(pc.phase, 'p2_prove');
  assert.equal(pc.lap, 1);
  pc = await manager.advanceAgentScriptPC(agent.id);
  assert.equal(pc.phase, 'p1_build');
  assert.equal(pc.lap, 2);
  assert.equal(typeof pc.updatedAt, 'string');
});

test('advance with an explicit goto target jumps and validates', async () => {
  let { manager, agent } = await scriptedManager();
  let pc = await manager.advanceAgentScriptPC(agent.id, { to: 'p1_build' });
  assert.equal(pc.phase, 'p1_build');
  assert.equal(pc.lap, 1);
  await assert.rejects(
    () => manager.advanceAgentScriptPC(agent.id, { to: 'nope' }),
    /unknown phase "nope"/,
  );
});

test('advancing without a compiled script is refused', async () => {
  let manager = createManager();
  let bare = await manager.createAgent({ name: 'Bare', pluginID: 'step-test', behaviorScript: '' });
  await assert.rejects(() => manager.advanceAgentScriptPC(bare.id), /compile|script-set/i);
  let legacy = await manager.createAgent({ name: 'Legacy', pluginID: 'step-test', behaviorScript: '' });
  await manager.updateAgentScript(legacy.id, 'SCRIPT legacy');
  await assert.rejects(() => manager.advanceAgentScriptPC(legacy.id), /compile|script-set/i);
});

test('next-step tool advances, mirrors the cursor, and reports phase and lap', async () => {
  let { manager, agent } = await scriptedManager();
  let state = createLoopState();
  let ctx = { services: { agentManager: manager }, agent: { id: agent.id, behaviorScript: 'SCRIPT move_demo' }, isCoordinator: false };
  let tools = createLoopTools(state, ctx);
  let result = await tools['next-step']({});
  assert.equal(result.action, 'next-step');
  assert.equal(result.content.phase, 'p2_prove');
  assert.equal(result.content.lap, 1);
  assert.equal(ctx.agent.behaviorScriptPC.phase, 'p2_prove');
  let jumped = await tools['next-step']({ to: 'p1_build' });
  assert.equal(jumped.content.phase, 'p1_build');
  await assert.rejects(() => tools['next-step']({ to: 'ghost' }), /unknown phase "ghost"/);
});

test('next-step tool is refused for unscripted agents', async () => {
  let manager = createManager();
  let bare = await manager.createAgent({ name: 'Bare', pluginID: 'step-test', behaviorScript: '' });
  let tools = createLoopTools(createLoopState(), {
    services: { agentManager: manager },
    agent: { id: bare.id },
    isCoordinator: false,
  });
  await assert.rejects(() => tools['next-step']({}), /script-set|compile/i);
});
