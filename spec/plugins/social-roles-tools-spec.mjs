'use strict';

import '../support/test-env.mjs';

import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import {
  COORDINATOR_ROLE_ID,
  DRONE_ROLE_ID,
  TOOL_NAMES,
  setup,
} from '../../plugins/social-roles/index.mjs';
import { createSocialRoleService } from '../../plugins/social-roles/service.mjs';
import { PluginInterface } from '../../src/core/plugins/index.mjs';
import { PluginRegistry } from '../../src/core/plugins/index.mjs';
import { loadPlugins } from '../../src/core/plugins/plugin-loader.mjs';

const silent = { warn() {}, info() {}, error() {}, debug() {} };

function fakeRegistry() {
  let state = { services: new Map(), tools: new Map() };
  return {
    state,
    registerService(name, definition) {
      state.services.set(name, definition);
      return definition;
    },
    registerTool(name, ToolClass) {
      state.tools.set(name, ToolClass);
      return ToolClass;
    },
    getClass(name) {
      if (name === 'PluginInterface')
        return PluginInterface;
      return null;
    },
  };
}

async function setupPlugin() {
  let registry = fakeRegistry();
  setup((callback) => callback({
    registry,
    registerService: registry.registerService,
    properties: null,
    context: null,
  }));
  let definition = registry.state.services.get('socialRoles');
  assert.ok(definition, 'socialRoles service is registered');
  let service = await definition.factory({});
  return { registry, service, definition };
}

test('setup registers the socialRoles service and all role tools', async () => {
  let { registry, service } = await setupPlugin();
  assert.equal(service.getRole(COORDINATOR_ROLE_ID).builtIn, true);
  for (let name of TOOL_NAMES)
    assert.ok(registry.state.tools.has(name), `${name} tool is registered`);
  assert.deepEqual([ ...registry.state.tools.keys() ].sort(), [ ...TOOL_NAMES ].sort());
});

test('role CRUD tools create, read, update, list, and delete custom roles', async () => {
  let { registry, service } = await setupPlugin();
  let context = { socialRoles: service };
  let create = registry.state.tools.get('role-create');
  let created = await new create(context).execute({
    name: 'Engineer',
    briefBlock: 'Build the change and run the tests.',
  });
  assert.equal(created.id, 'engineer');
  assert.equal(created.briefBlock, 'Build the change and run the tests.');

  let list = await new (registry.state.tools.get('role-list'))(context).execute({});
  assert.ok(list.roles.some((role) => role.id === 'engineer'));
  assert.deepEqual(list.built_in, [ 'compaction', 'coordinator', 'drone', 'ocr' ]);

  let fetched = await new (registry.state.tools.get('role-get'))(context).execute({ role_id: 'engineer' });
  assert.equal(fetched.name, 'Engineer');

  let updated = await new (registry.state.tools.get('role-update'))(context).execute({
    role_id: 'engineer',
    rank: 7,
  });
  assert.equal(updated.rank, 7);

  let deleted = await new (registry.state.tools.get('role-delete'))(context).execute({ role_id: 'engineer' });
  assert.deepEqual(deleted, { deleted: true, id: 'engineer' });
});

test('role-bind defaults to the calling agent and role-whoami resolves per session', async () => {
  let { registry, service } = await setupPlugin();
  await service.createRole({ name: 'Engineer' });
  let worker = { id: 'worker_1', name: 'Worker', isCoordinator: false };

  let bind = registry.state.tools.get('role-bind');
  let context = { socialRoles: service, agent: worker, session: { id: 's1' } };
  let result = await new bind(context).execute({ role_id: 'engineer' });
  assert.equal(result.agentID, 'worker_1');
  assert.equal(result.roleID, 'engineer');
  assert.equal(result.sessionID, null, 'omitting session_id sets the agent default even inside a session');
  assert.equal(result.scope, 'agent-default');

  let whoami = registry.state.tools.get('role-whoami');
  let me = await new whoami(context).execute({});
  assert.equal(me.roleID, 'engineer');
  assert.equal(me.name, 'Engineer');

  let sessionBound = await new bind(context).execute({ role_id: DRONE_ROLE_ID, session_id: 's2' });
  assert.equal(sessionBound.scope, 'session-agent');
  assert.equal(sessionBound.roleID, DRONE_ROLE_ID);
  let inS1 = await new whoami({ ...context, session: { id: 's1' } }).execute({});
  let inS2 = await new whoami({ ...context, session: { id: 's2' } }).execute({});
  assert.equal(inS1.roleID, 'engineer');
  assert.equal(inS2.roleID, DRONE_ROLE_ID);
});

test('role-bind denies a worker self-promotion to coordinator, and role-select filters agents', async () => {
  let { registry, service } = await setupPlugin();
  await service.createRole({ name: 'QA', rank: 5 });
  await service.bindRole({ agentID: 'worker_1', roleID: DRONE_ROLE_ID });
  await service.bindRole({ agentID: 'qa_1', roleID: 'qa' });
  await service.bindRole({ agentID: 'coord_1', roleID: COORDINATOR_ROLE_ID });

  let bind = registry.state.tools.get('role-bind');
  let workerContext = { socialRoles: service, agent: { id: 'worker_1' } };
  await assert.rejects(
    () => new bind(workerContext).execute({ role_id: COORDINATOR_ROLE_ID }),
    (error) => error.status === 403,
  );
  await assert.rejects(
    () => new bind(workerContext).execute({ role_id: 'qa', agent_id: 'qa_1' }),
    (error) => error.status === 403,
  );

  let select = registry.state.tools.get('role-select');
  let selected = await new select({ socialRoles: service }).execute({
    role_id: 'qa',
    agent_ids: [ 'worker_1', 'qa_1', 'coord_1' ],
  });
  assert.equal(selected.count, 1);
  assert.equal(selected.agents[0].agentID, 'qa_1');

  let authoritySelected = await new select({ socialRoles: service }).execute({
    authority: 'role.manage',
    agent_ids: [ 'worker_1', 'qa_1', 'coord_1' ],
  });
  assert.deepEqual(authoritySelected.agents.map((entry) => entry.agentID), [ 'coord_1' ]);
});

test('role-select resolves session participants through the runtime and selects one agent for a role', async () => {
  let session = { id: 's1', participantAgentIDs: [ 'worker_1', 'qa_1' ] };
  let agents = {
    worker_1: { id: 'worker_1', name: 'Worker', enabled: true },
    qa_1: { id: 'qa_1', name: 'QA', enabled: true },
  };
  let frameRuntime = { getSession: (id) => (id === 's1' ? session : null) };
  let agentManager = { getAgent: async (id) => agents[id] || null };
  let container = {
    has: (name) => name === 'frameRuntime' || name === 'agentManager',
    require: (name) => (name === 'frameRuntime' ? frameRuntime : agentManager),
  };
  let service = createSocialRoleService({ context: container });
  await service.initialize();
  await service.createRole({ name: 'QA', rank: 5 });
  await service.bindRole({ sessionID: 's1', agentID: 'qa_1', roleID: 'qa' });
  await service.bindRole({ sessionID: 's1', agentID: 'worker_1', roleID: DRONE_ROLE_ID });

  let registry = fakeRegistry();
  setup((callback) => callback({
    registry,
    registerService: registry.registerService,
  }));
  let select = registry.state.tools.get('role-select');
  let result = await new select({ socialRoles: service, session: { id: 's1' } }).execute({ role_id: 'qa' });
  assert.equal(result.count, 1);
  assert.equal(result.agents[0].agentID, 'qa_1');
});

test('role-select finds legacy special-role bots by agent id', async () => {
  let agents = [
    { id: 'coord', name: 'Coord', isCoordinator: true, enabled: true, tags: [] },
    { id: 'comp', name: 'Comp', isCoordinator: false, enabled: true, tags: [ { name: 'compaction_score', value: 5 } ] },
    { id: 'ocr', name: 'Ocr', isCoordinator: false, enabled: true, tags: [ { name: 'ocr_score', value: 10 } ] },
  ];
  let agentManager = {
    async getAgent(id) { return agents.find((agent) => agent.id === id) || null; },
  };
  let appContext = {
    has(name) { return name === 'agentManager'; },
    require(name) { return name === 'agentManager' ? agentManager : null; },
  };
  let service = createSocialRoleService({ context: appContext });
  await service.initialize();
  let registry = fakeRegistry();
  setup((callback) => callback({ registry, registerService: registry.registerService }));
  let select = registry.state.tools.get('role-select');
  let tool = new select({ socialRoles: service });

  let coordinators = await tool.execute({ role_id: 'coordinator', agent_ids: [ 'coord', 'comp', 'ocr' ] });
  let compactors = await tool.execute({ role_id: 'compaction', agent_ids: [ 'coord', 'comp', 'ocr' ] });
  let ocr = await tool.execute({ role_id: 'ocr', agent_ids: [ 'coord', 'comp', 'ocr' ] });
  assert.deepEqual(coordinators.agents.map((entry) => entry.agentID), [ 'coord' ]);
  assert.deepEqual(compactors.agents.map((entry) => entry.agentID), [ 'comp' ]);
  assert.deepEqual(ocr.agents.map((entry) => entry.agentID), [ 'ocr' ]);
});

test('the bundled plugin loads through the real plugin loader from plugins/social-roles', async () => {
  let registry = new PluginRegistry({ logger: silent });
  let store = new Map();
  let context = {
    has: (name) => store.has(name),
    require: (name) => store.get(name),
    get: (name) => store.get(name),
    set: (name, value) => store.set(name, value),
    delete: (name) => store.delete(name),
  };
  let loaded = await loadPlugins({
    pluginPaths: path.resolve('plugins/social-roles'),
    registry,
    context,
    logger: silent,
  });
  assert.equal(loaded.length, 1, `plugin loaded without errors: ${JSON.stringify(registry._pluginLoadErrors || [])}`);
  assert.equal(loaded[0].pluginName, 'social-roles');
  assert.ok(registry.getTool('role-list'));
  assert.ok(registry.getTool('role-bind'));

  await registry.initializePluginServices(context);
  assert.equal(context.has('socialRoles'), true);
  let service = context.require('socialRoles');
  assert.equal(service.getRole(DRONE_ROLE_ID).builtIn, true);
});
