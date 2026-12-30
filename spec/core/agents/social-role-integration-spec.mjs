'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  checkAgentMutationAllowed,
  checkAgentMutationAllowedForSession,
} from '../../../src/core/agents/mutation-authority.mjs';
import {
  hasCoordinatorAuthorityFor,
  resolveSessionCoordinatorFor,
} from '../../../src/core/agents/coordinator-resolution.mjs';
import {
  isCompactionRoleAgent,
  isCoordinatorRoleAgent,
  isOcrRoleAgent,
  resolveAgentRole,
} from '../../../src/core/agents/social-role-resolution.mjs';
import { resolveCompactionAgent } from '../../../src/core/compaction/compactor-resolver.mjs';
import { OcrService } from '../../../src/core/ocr/ocr-service.mjs';
import { notifyCoordinatorOfEndTurn } from '../../../src/core/agents/end-turn-notification.mjs';
import { AgentInterface } from '../../../src/core/plugins/index.mjs';
import { createSocialRoleService } from '../../../plugins/social-roles/index.mjs';

async function makeService() {
  let service = createSocialRoleService();
  await service.initialize();
  return service;
}

function makeRuntime(sessions, agents, roleService) {
  let sessionMap = new Map(sessions.map((session) => [ session.id, session ]));
  let agentMap = new Map(agents.map((agent) => [ agent.id, agent ]));
  let runtime = {
    services: {
      context: {
        has(name) { return name === 'socialRoles'; },
        require(name) {
          if (name === 'socialRoles')
            return roleService;
          throw new Error(`Unknown service: ${name}`);
        },
      },
    },
    getSession(id) { return sessionMap.get(id) || null; },
    sessions: new Map(),
  };
  let agentManager = {
    async getAgent(id) { return agentMap.get(id) || null; },
  };
  return { runtime, agentManager, sessionMap, agentMap };
}

test('core role bridge resolves explicit bindings, legacy signals, and custom authority roles', async () => {
  let service = await makeService();
  await service.createRole({ name: 'Router', authority: [ 'route' ] });
  await service.createRole({ name: 'Shredder', authority: [ 'compaction' ] });
  await service.createRole({ name: 'Scanner', authority: [ 'ocr' ] });
  await service.bindRole({ agentID: 'role_coord', roleID: 'coordinator' });
  await service.bindRole({ agentID: 'role_router', roleID: 'router' });
  await service.bindRole({ agentID: 'role_shredder', roleID: 'shredder' });
  await service.bindRole({ agentID: 'role_scanner', roleID: 'scanner' });
  await service.bindRole({ agentID: 'downgraded', roleID: 'drone' });

  let explicit = resolveAgentRole({ agent: { id: 'role_coord', isCoordinator: false }, roleService: service });
  assert.equal(explicit.roleID, 'coordinator');
  assert.equal(explicit.explicit, true);
  assert.equal(isCoordinatorRoleAgent({ agent: { id: 'role_coord', isCoordinator: false }, roleService: service }), true);

  let legacyCoord = { id: 'legacy_coord', isCoordinator: true };
  assert.equal(isCoordinatorRoleAgent({ agent: legacyCoord, roleService: service }), true);
  assert.equal(resolveAgentRole({ agent: legacyCoord, roleService: service }).source, 'legacy');

  assert.equal(isCoordinatorRoleAgent({ agent: { id: 'downgraded', isCoordinator: true }, roleService: service }), false,
    'an explicit drone binding overrides the legacy coordinator flag');

  assert.equal(isCoordinatorRoleAgent({ agent: { id: 'role_router', isCoordinator: false }, roleService: service }), true,
    'a custom role carrying route authority acts as a coordinator');
  assert.equal(isCompactionRoleAgent({ agent: { id: 'role_shredder' }, roleService: service }), true);
  assert.equal(isOcrRoleAgent({ agent: { id: 'role_scanner' }, roleService: service }), true);

  let legacyCompaction = { id: 'legacy_compaction', tags: [ { name: 'compaction_score', value: 5 } ] };
  let crownedCompaction = { id: 'crowned_compaction', compactionCrownedClock: '0001-x' };
  let legacyOcr = { id: 'legacy_ocr', tags: [ { name: 'ocr_score', value: 8 } ] };
  assert.equal(isCompactionRoleAgent({ agent: legacyCompaction, roleService: service }), true);
  assert.equal(isCompactionRoleAgent({ agent: crownedCompaction, roleService: service }), true);
  assert.equal(isOcrRoleAgent({ agent: legacyOcr, roleService: service }), true);
});

test('service.selectAgents finds coordinator, compaction, and OCR bots through the agent manager', async () => {
  let agents = [
    { id: 'coord', name: 'Coord', isCoordinator: true, enabled: true, tags: [] },
    { id: 'comp', name: 'Comp', isCoordinator: false, enabled: true, tags: [ { name: 'compaction_score', value: 5 } ] },
    { id: 'ocr', name: 'Ocr', isCoordinator: false, enabled: true, tags: [ { name: 'ocr_score', value: 10 } ] },
    { id: 'worker', name: 'Worker', isCoordinator: false, enabled: true, tags: [] },
  ];
  let appContext = {
    has(name) { return name === 'agentManager'; },
    require(name) { return name === 'agentManager' ? agentManager : null; },
  };
  let agentManager = { async listAgents() { return agents; } };
  let service = createSocialRoleService({ context: appContext });
  await service.initialize();

  let coordinators = await service.selectAgents({ roleID: 'coordinator' });
  let compactors = await service.selectAgents({ roleID: 'compaction' });
  let ocr = await service.selectAgents({ roleID: 'ocr' });
  assert.deepEqual(coordinators.map((entry) => entry.agentID), [ 'coord' ]);
  assert.deepEqual(compactors.map((entry) => entry.agentID), [ 'comp' ]);
  assert.deepEqual(ocr.map((entry) => entry.agentID), [ 'ocr' ]);
});

test('coordinator resolution selects a role-bound coordinator without the legacy flag and honors per-session roles', async () => {
  let service = await makeService();
  await service.bindRole({ agentID: 'role_coord', roleID: 'coordinator' });
  let sessions = [
    { id: 'S', parentSessionID: null, participantAgentIDs: [ 'role_coord', 'legacy_coord', 'worker' ] },
    { id: 'A', parentSessionID: null, participantAgentIDs: [ 'dual', 'worker' ] },
    { id: 'B', parentSessionID: null, participantAgentIDs: [ 'dual', 'worker' ] },
  ];
  let agents = [
    { id: 'role_coord', isCoordinator: false, enabled: true, createdAt: 1, tags: [ { name: 'leadership_score', value: 9 } ] },
    { id: 'legacy_coord', isCoordinator: true, enabled: true, createdAt: 2, tags: [ { name: 'leadership_score', value: 2 } ] },
    { id: 'dual', isCoordinator: true, enabled: true, createdAt: 3, tags: [] },
    { id: 'worker', isCoordinator: false, enabled: true, createdAt: 4, tags: [] },
  ];
  await service.bindRole({ sessionID: 'A', agentID: 'dual', roleID: 'coordinator' });
  await service.bindRole({ sessionID: 'B', agentID: 'dual', roleID: 'drone' });
  let { runtime, agentManager } = makeRuntime(sessions, agents, service);

  let resolved = await resolveSessionCoordinatorFor({ sessionID: 'S', runtime, agentManager });
  assert.equal(resolved.coordinatorAgentID, 'role_coord');
  assert.equal(resolved.source, 'explicit');

  let inA = await resolveSessionCoordinatorFor({ sessionID: 'A', runtime, agentManager });
  let inB = await resolveSessionCoordinatorFor({ sessionID: 'B', runtime, agentManager });
  assert.equal(inA.coordinatorAgentID, 'dual', 'dual coordinates session A via a session binding');
  assert.equal(inB.coordinatorAgentID, null, 'the same agent is explicitly drone in session B');
});

test('role-bound coordinator is inherited by descendants and holds coordinator authority', async () => {
  let service = await makeService();
  await service.bindRole({ agentID: 'role_coord', roleID: 'coordinator' });
  let sessions = [
    { id: 'P', parentSessionID: null, participantAgentIDs: [ 'role_coord' ] },
    { id: 'C', parentSessionID: 'P', participantAgentIDs: [ 'worker' ] },
  ];
  let agents = [
    { id: 'role_coord', isCoordinator: false, enabled: true, createdAt: 1 },
    { id: 'worker', isCoordinator: false, enabled: true, createdAt: 2 },
  ];
  let { runtime, agentManager } = makeRuntime(sessions, agents, service);

  let inherited = await resolveSessionCoordinatorFor({ sessionID: 'C', runtime, agentManager });
  assert.equal(inherited.coordinatorAgentID, 'role_coord');
  assert.equal(inherited.source, 'inherited');
  assert.equal(inherited.ownerSessionID, 'P');

  let allowed = await hasCoordinatorAuthorityFor({ agentID: 'role_coord', targetSessionID: 'C', runtime, agentManager });
  let denied = await hasCoordinatorAuthorityFor({ agentID: 'worker', targetSessionID: 'C', runtime, agentManager });
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.reason, 'ancestor');
  assert.equal(denied.allowed, false);
  assert.equal(denied.reason, 'not-coordinator');
});

test('mutation authority derives from roles and still protects upstream coordinators', async () => {
  let service = await makeService();
  await service.bindRole({ agentID: 'boss', roleID: 'coordinator' });
  await service.bindRole({ agentID: 'mid', roleID: 'coordinator' });
  await service.bindRole({ agentID: 'worker', roleID: 'drone' });
  let sessions = [
    { id: 'S1', parentSessionID: null, participantAgentIDs: [ 'boss' ] },
    { id: 'S2', parentSessionID: 'S1', participantAgentIDs: [ 'boss', 'mid', 'worker' ] },
  ];
  let agents = [
    { id: 'boss', isCoordinator: false, enabled: true, createdAt: 1 },
    { id: 'mid', isCoordinator: false, enabled: true, createdAt: 2 },
    { id: 'worker', isCoordinator: false, enabled: true, createdAt: 3 },
  ];
  let { runtime, agentManager, sessionMap, agentMap } = makeRuntime(sessions, agents, service);
  let getSession = (id) => sessionMap.get(id) || null;
  let getAgent = (id) => agentMap.get(id) || null;

  assert.equal(checkAgentMutationAllowed({
    actorAgentID: 'mid',
    targetAgentID: 'worker',
    currentSessionID: 'S2',
    getSession,
    getAgent,
    roleService: service,
  }).allowed, true);

  let protectedBoss = checkAgentMutationAllowed({
    actorAgentID: 'mid',
    targetAgentID: 'boss',
    currentSessionID: 'S2',
    getSession,
    getAgent,
    roleService: service,
  });
  assert.equal(protectedBoss.allowed, false);
  assert.equal(protectedBoss.reason, 'upstream-coordinator');

  let asyncResult = await checkAgentMutationAllowedForSession({
    actorAgentID: 'worker',
    targetAgentID: 'mid',
    session: sessions[1],
    runtime,
    agentManager,
  });
  assert.equal(asyncResult.allowed, false);
  assert.equal(asyncResult.reason, 'not-coordinator');
});

test('compaction selection picks an explicitly compaction-role participant over larger windows and ignores explicitly non-compaction legacy tags', async () => {
  let service = await makeService();
  await service.bindRole({ agentID: 'role_compactor', roleID: 'compaction' });
  await service.bindRole({ agentID: 'demoted_scorer', roleID: 'drone' });

  let agents = [
    { id: 'role_compactor', name: 'Role Compactor', enabled: true, config: { contextWindowTokens: 32000 }, tags: [] },
    { id: 'demoted_scorer', name: 'Demoted Scorer', enabled: true, config: { contextWindowTokens: 100000 }, tags: [ { name: 'compaction_score', value: 10 } ] },
    { id: 'large', name: 'Large', enabled: true, config: { contextWindowTokens: 400000 }, tags: [] },
  ];
  let agentMap = new Map(agents.map((agent) => [ agent.id, agent ]));
  let agentManager = {
    async getAgent(id) { return agentMap.get(id) || null; },
    listCompactionBots() { return []; },
    async refreshCompactionBots() {},
  };
  let pluginRegistry = { getAgentProvider() { return null; } };
  let session = { id: 's1', participantAgentIDs: [ 'role_compactor', 'demoted_scorer', 'large' ] };
  let services = {
    context: {
      has(name) { return name === 'socialRoles'; },
      require(name) { return name === 'socialRoles' ? service : null; },
    },
    socialRoles: service,
  };

  let selected = await resolveCompactionAgent({
    agentManager,
    pluginRegistry,
    catalog: [],
    input: { session, services, frameRuntime: { services } },
  });
  assert.equal(selected?.id, 'role_compactor',
    'the explicit compaction role wins despite the larger window and the demoted agent\'s legacy score');

  await service.bindRole({ sessionID: 's1', agentID: 'large', roleID: 'drone' });
  let fallback = await resolveCompactionAgent({
    agentManager: { ...agentManager },
    pluginRegistry,
    catalog: [],
    input: {
      session: { id: 's2', participantAgentIDs: [ 'demoted_scorer', 'large' ] },
      services,
      frameRuntime: { services },
    },
  });
  assert.equal(fallback?.id, 'large', 'an explicit drone binding removes the legacy score candidate, falling through to largest window');
});

test('OCR selection uses the ocr role: explicit binding works, explicit non-ocr overrides legacy score', async () => {
  let service = await makeService();
  await service.bindRole({ agentID: 'role_ocr', roleID: 'ocr' });
  await service.bindRole({ agentID: 'demoted_scorer', roleID: 'drone' });
  class WorkingOcrProvider {
    static supportsOcr = true;
    async runOcr(request) {
      return { text: `OCR:${request.images.join(',')}` };
    }
  }
  let agents = [
    { id: 'role_ocr', name: 'Role OCR', pluginID: 'working-ocr', enabled: true, tags: [] },
    { id: 'demoted_scorer', name: 'Demoted', pluginID: 'working-ocr', enabled: true, tags: [ { name: 'ocr_score', value: 10 } ] },
    { id: 'legacy_ocr', name: 'Legacy', pluginID: 'working-ocr', enabled: true, tags: [ { name: 'ocr_score', value: 5 } ] },
  ];
  let context = {
    has(name) { return name === 'socialRoles'; },
    require(name) { return name === 'socialRoles' ? service : null; },
    get(name) { return name === 'socialRoles' ? service : undefined; },
  };
  let ocrService = new OcrService({
    context,
    agentManager: { async listAgents() { return agents; } },
    pluginRegistry: { getAgentProvider() { return WorkingOcrProvider; } },
  });

  let roster = await ocrService.listOcrAgents();
  assert.deepEqual(roster.map((agent) => agent.id).sort(), [ 'legacy_ocr', 'role_ocr' ]);
  let result = await ocrService.run({ images: [ '/tmp/page.png' ] });
  assert.equal(result.text, 'OCR:/tmp/page.png');
  assert.equal(result.agentID, 'legacy_ocr', 'legacy OCR score still ranks above an untagged role-bound bot');

  let legacyOnly = new OcrService({
    agentManager: {
      async listAgents() {
        return [{ id: 'legacy_ocr', name: 'Legacy', pluginID: 'working-ocr', enabled: true, tags: [ { name: 'ocr_score', value: 5 } ] }];
      },
    },
    pluginRegistry: { getAgentProvider() { return WorkingOcrProvider; } },
  });
  let legacyRoster = await legacyOnly.listOcrAgents();
  assert.deepEqual(legacyRoster.map((agent) => agent.id), [ 'legacy_ocr' ]);
});

test('agent loop context and end-turn notification follow a role-bound coordinator', async () => {
  let service = await makeService();
  await service.bindRole({ agentID: 'role_coord', roleID: 'coordinator' });

  let loopContext = AgentInterface.prototype.createAgentLoopContext({
    agent: { id: 'role_coord', isCoordinator: false },
    session: { id: 'S', participantAgentIDs: [ 'role_coord' ] },
    services: { socialRoles: service },
    coordinatorAgentID: null,
  });
  assert.equal(loopContext.isCoordinator, true);

  let sessions = [
    { id: 'child', parentSessionID: 'parent', participantAgentIDs: [ 'worker' ] },
    { id: 'parent', parentSessionID: null, participantAgentIDs: [ 'role_coord' ] },
  ];
  let agents = [
    { id: 'worker', isCoordinator: false, enabled: true, createdAt: 1, tags: [] },
    { id: 'role_coord', isCoordinator: false, enabled: true, createdAt: 2, tags: [] },
  ];
  let { runtime, agentManager } = makeRuntime(sessions, agents, service);
  runtime.services.agentManager = agentManager;
  let posts = [];
  let result = await notifyCoordinatorOfEndTurn({
    context: {
      agent: { id: 'worker' },
      session: sessions[0],
      frame: { id: 'end-frame' },
      services: { frameRuntime: runtime },
    },
    summary: 'Child work complete.',
    postMessage: async (input) => {
      posts.push(input);
      return { frame: { id: 'notice-frame' } };
    },
  });
  assert.equal(result.posted, true);
  assert.equal(result.coordinatorAgentID, 'role_coord');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].sessionID, 'parent');
});
