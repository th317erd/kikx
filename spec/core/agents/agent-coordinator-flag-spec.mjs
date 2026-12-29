'use strict';

// Owner Vision 2026-12-21 (§3.1.2): the coordinator role moves from SESSION
// level (session.coordinatorAgentID) to AGENT level — the agent record carries
// a boolean `isCoordinator` flag edited by the Coordinator Checkbox. The
// score/crown system stays alongside it for ranking coordinator characters.

import assert from 'node:assert/strict';
import test from 'node:test';

import { AgentManager } from '../../../src/core/agents/agent-manager.mjs';
import { AgentInterface, PluginRegistry } from '../../../src/core/plugins/index.mjs';
import { AgentCreateTool, AgentUpdateTool } from '../../../src/core/tools/index.mjs';
import { validateAgentBody } from '../../../src/server/routes/validators.mjs';
import { registerBuiltInTagDefinitions, TagsStore } from '../../../src/core/tags/index.mjs';
import { FakeAeorDBClient } from '../database/fake-aeordb-client.mjs';

class FlagAgentProvider extends AgentInterface {
  static pluginID = 'flag-agent';
  static displayName = 'Flag Agent';
  static configFields = [];
}

function createManager() {
  let db = new FakeAeorDBClient();
  let registry = new PluginRegistry({ logger: { warn() {} } });
  registry.registerAgentProvider('flag-agent', FlagAgentProvider);
  registerBuiltInTagDefinitions(registry);
  let tagsStore = new TagsStore({ db, pluginRegistry: registry });
  let agentManager = new AgentManager({ db, pluginRegistry: registry, tagsStore });
  return { agentManager, db };
}

test('createAgent defaults isCoordinator to false and persists an explicit true', async () => {
  let { agentManager } = createManager();

  let worker = await agentManager.createAgent({ name: 'Worker', pluginID: 'flag-agent' });
  assert.equal(worker.isCoordinator, false, 'a new agent is not a coordinator by default');

  let coordinator = await agentManager.createAgent({
    name: 'Coordinator',
    pluginID: 'flag-agent',
    isCoordinator: true,
  });
  assert.equal(coordinator.isCoordinator, true, 'explicit isCoordinator:true is stored');

  // Round-trip through the store, not just the create return value.
  let loaded = await agentManager.getAgent(coordinator.id);
  assert.equal(loaded.isCoordinator, true);
  assert.equal((await agentManager.getAgent(worker.id)).isCoordinator, false);
});

test('updateAgent toggles isCoordinator and omitting it leaves the value unchanged', async () => {
  let { agentManager } = createManager();
  let agent = await agentManager.createAgent({ name: 'Flip', pluginID: 'flag-agent' });

  let promoted = await agentManager.updateAgent(agent.id, { isCoordinator: true });
  assert.equal(promoted.isCoordinator, true);

  let untouched = await agentManager.updateAgent(agent.id, { name: 'Flip 2' });
  assert.equal(untouched.isCoordinator, true, 'an unrelated update must not clear the flag');

  let demoted = await agentManager.updateAgent(agent.id, { isCoordinator: false });
  assert.equal(demoted.isCoordinator, false);
});

test('agent-create and agent-update tools expose the isCoordinator field', () => {
  let createSchema = AgentCreateTool.inputSchema.properties.isCoordinator;
  let updateSchema = AgentUpdateTool.inputSchema.properties.isCoordinator;
  assert.ok(createSchema, 'agent-create declares isCoordinator');
  assert.equal(createSchema.type, 'boolean');
  assert.ok(updateSchema, 'agent-update declares isCoordinator');
  assert.equal(updateSchema.type, 'boolean');

});

test('agent-create tool passes isCoordinator through to createAgent', async () => {
  let created = null;
  let agentManager = {
    async listProviders() { return [{ pluginID: 'flag-agent' }]; },
    async resolveAgent() { return null; },
    async createAgent(input) {
      created = input;
      return { id: 'agent_new', name: input.name, pluginID: input.pluginID, isCoordinator: input.isCoordinator === true };
    },
  };
  let tool = new AgentCreateTool({ agentManager, services: { agentManager } });
  await tool.execute({ name: 'Coord', pluginID: 'flag-agent', isCoordinator: true });
  assert.equal(created.isCoordinator, true);
});

test('agent-update tool passes isCoordinator through to updateAgent', async () => {
  let patch = null;
  let agentManager = {
    async resolveAgent() { return { id: 'agent_1', name: 'Old' }; },
    async updateAgent(id, input) {
      patch = input;
      return { id, name: 'Old', isCoordinator: input.isCoordinator === true };
    },
  };
  let tool = new AgentUpdateTool({ agentManager, services: { agentManager } });
  await tool.execute({ agent: 'agent_1', isCoordinator: true });
  assert.equal(patch.isCoordinator, true);
});

test('a worker cannot self-promote itself to coordinator through agent-update', async () => {
  let patches = [];
  let agentManager = {
    async resolveAgent() { return { id: 'worker_1', name: 'Worker', isCoordinator: false }; },
    async updateAgent(id, input) {
      patches.push([ id, input ]);
      return { id, name: input.name || 'Worker', isCoordinator: input.isCoordinator === true };
    },
  };
  let tool = new AgentUpdateTool({
    agentManager,
    services: { agentManager },
    agent: { id: 'worker_1', name: 'Worker' },
  });

  await assert.rejects(
    () => tool.execute({ agent: 'worker_1', isCoordinator: true }),
    (error) => error?.status === 403 && /may not grant itself coordinator authority/.test(error.message),
  );
  assert.deepEqual(patches, [], 'the refusal happens before any update is written');
});

test('self role gate still allows non-role self edits and coordinator self-updates', async () => {
  let patches = [];
  let agentManager = {
    async resolveAgent(reference) {
      if (reference === 'coord_1')
        return { id: 'coord_1', name: 'Coord', isCoordinator: true };
      return { id: 'worker_1', name: 'Worker', isCoordinator: false };
    },
    async updateAgent(id, input) {
      patches.push([ id, input ]);
      return { id, name: input.name || 'Name', isCoordinator: input.isCoordinator === true };
    },
  };

  let workerTool = new AgentUpdateTool({
    agentManager,
    services: { agentManager },
    agent: { id: 'worker_1', name: 'Worker' },
  });
  await workerTool.execute({ agent: 'worker_1', name: 'Worker Renamed' });
  assert.deepEqual(patches.at(-1), [ 'worker_1', { name: 'Worker Renamed' } ]);

  let coordinatorTool = new AgentUpdateTool({
    agentManager,
    services: { agentManager },
    agent: { id: 'coord_1', name: 'Coord' },
  });
  await coordinatorTool.execute({ agent: 'coord_1', isCoordinator: true });
  assert.deepEqual(patches.at(-1), [ 'coord_1', { isCoordinator: true } ],
    'an existing coordinator keeping its own flag is not an elevation');
});

test('validateAgentBody accepts boolean isCoordinator and refuses non-boolean', () => {
  assert.doesNotThrow(() => validateAgentBody({ isCoordinator: true }));
  assert.doesNotThrow(() => validateAgentBody({ isCoordinator: false }));
  assert.throws(() => validateAgentBody({ isCoordinator: 'yes' }), /isCoordinator/);
});
