'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { FrameRuntime } from '../../../src/core/runtime/frame-runtime.mjs';
import { AgentManager } from '../../../src/core/agents/agent-manager.mjs';
import { AgentInterface, PluginRegistry } from '../../../src/core/plugins/index.mjs';

// Owner Vision 2026-12-21 (§3.1.2): the session-level coordinator pointer and
// its designation-time script rewriting are retired. Coordinator status is the
// agent-level `isCoordinator` flag; the agent's script is its own configured
// character property (default applied at agent create/edit, never mutated by a
// session invite or designatio). This spec pins that invitations are inert:
// they write no session coordinator pointer and never touch an agent's script.

class InviteTestProvider extends AgentInterface {
  static pluginID = 'coord-invite-test';
  static displayName = 'Coordinator Invite Test';
  static description = 'Provider for the invite-door tests';
  static configFields = [];
}

function createMemoryStore(seed = []) {
  let agents = new Map(seed.map((agent) => [ agent.id, agent ]));
  let next = seed.length + 1;
  return {
    agents,
    async createAgent(input) {
      let id = `agent_${next++}`;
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

function createManager(store) {
  let pluginRegistry = new PluginRegistry({ logger: { warn() {} } });
  pluginRegistry.registerAgentProvider('coord-invite-test', InviteTestProvider);
  return new AgentManager({ pluginRegistry, agentStore: store });
}

function createClient() {
  let files = new Map();
  return {
    files,
    async putFile(path, body) {
      files.set(path, body);
      return { path };
    },
    async getFile(path) {
      return files.get(path) || null;
    },
    async listDirectory() {
      return { items: [] };
    },
  };
}

function createRuntime({ agentManager, sessionIDs = [] }) {
  let index = 0;
  let idGenerator = () => sessionIDs[index++] || `id_${index}`;
  return new FrameRuntime({
    aeordb: createClient(),
    clock: () => 1000,
    runnerID: 'runtime',
    idGenerator,
    services: { agentManager },
  });
}

test('inviting bots writes no session coordinator pointer and never mutates scripts', async () => {
  let store = createMemoryStore();
  let manager = createManager(store);
  let runtime = createRuntime({ agentManager: manager, sessionIDs: [ 'ses_root' ] });
  let session = await runtime.createSession({ id: 'ses_root', title: 'Root' });

  let worker = await manager.createAgent({ name: 'Worker', pluginID: 'coord-invite-test', behaviorScript: '' });
  assert.equal(worker.behaviorScript, '', 'precondition: the bot starts scriptless');

  let result = await runtime.inviteAgentToSession(session.id, worker, {});
  assert.equal(Object.hasOwn(result.session, 'coordinatorAgentID'), false);
  assert.equal(result.promotedToCoordinator, undefined);
  assert.equal(result.coordinatorDefault, undefined);

  let after = await manager.getAgent(worker.id);
  assert.equal(after.behaviorScript, '', 'invite must not inject a coordinator script');
  assert.equal(after.isCoordinator, false, 'invite must not grant the coordinator role');
});

test('inviting a coordinator-flagged, authored-script agent preserves its script untouched', async () => {
  let store = createMemoryStore();
  let manager = createManager(store);
  let runtime = createRuntime({ agentManager: manager, sessionIDs: [ 'ses_root' ] });
  let session = await runtime.createSession({ id: 'ses_root', title: 'Root' });

  let authored = 'SCRIPT mine\n\nphase 1_own {\n  >>>mine<<<\n}\n';
  let coordinator = await manager.createAgent({
    name: 'Coordinator',
    pluginID: 'coord-invite-test',
    isCoordinator: true,
  });
  await manager.updateAgentScript(coordinator.id, authored);

  let result = await runtime.inviteAgentToSession(session.id, coordinator, {});
  assert.equal(Object.hasOwn(result.session, 'coordinatorAgentID'), false);

  let after = await manager.getAgent(coordinator.id);
  assert.equal(after.behaviorScript, authored, 'invite must never overwrite an authored script');
  assert.equal(after.isCoordinator, true);
});

test('session-invite-agents result carries no coordinatorDefault field', async () => {
  let store = createMemoryStore();
  let manager = createManager(store);
  let runtime = createRuntime({ agentManager: manager, sessionIDs: [ 'ses_root' ] });
  let session = await runtime.createSession({ id: 'ses_root', title: 'Root' });
  let worker = await manager.createAgent({ name: 'Worker', pluginID: 'coord-invite-test', behaviorScript: '' });

  let result = await runtime.inviteAgentToSession(session.id, worker, {});
  assert.equal(Object.hasOwn(result, 'coordinatorDefault'), false);
  assert.equal(Object.hasOwn(result, 'promotedToCoordinator'), false);
});
