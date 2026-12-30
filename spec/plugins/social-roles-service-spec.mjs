'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  COMPACTION_ROLE_ID,
  COORDINATOR_ROLE_ID,
  DEFAULT_ROLE_ID,
  DRONE_ROLE_ID,
  OCR_ROLE_ID,
  createSocialRoleService,
} from '../../plugins/social-roles/index.mjs';
import { buildStartBrief } from '../../src/core/plugins/agent-brief-template.mjs';

function fakeProperties() {
  let rows = new Map();
  let normalize = (key) => String(key).trim().toLowerCase().replace(/\/+/g, '/');
  return {
    rows,
    async read(_scope, key) {
      let normalized = normalize(key);
      return rows.has(normalized) ? { value: structuredClone(rows.get(normalized)) } : null;
    },
    async write(_scope, key, value) {
      let normalized = normalize(key);
      rows.set(normalized, structuredClone(value));
      return { value: structuredClone(value) };
    },
    async remove(_scope, key) {
      rows.delete(normalize(key));
      return null;
    },
    async list(_scope, prefix = '') {
      let normalized = normalize(prefix);
      return [ ...rows.keys() ].filter((key) => key.startsWith(normalized)).sort();
    },
  };
}

async function serviceWith(options = {}) {
  let service = createSocialRoleService(options);
  await service.initialize();
  return service;
}

test('built-in roles exist with their authority and script defaults', async () => {
  let service = await serviceWith();
  let coordinator = service.getRole(COORDINATOR_ROLE_ID);
  let drone = service.getRole(DRONE_ROLE_ID);

  assert.equal(coordinator.builtIn, true);
  assert.deepEqual(coordinator.script, { templateID: 'coordinator-default' });
  assert.ok(coordinator.authority.includes('role.manage'));
  assert.ok(coordinator.authority.includes('route'));
  assert.equal(coordinator.briefBlock, '');

  assert.equal(drone.builtIn, true);
  assert.deepEqual(drone.script, { templateID: 'worker-default' });
  assert.deepEqual(drone.authority, []);
  assert.equal(drone.briefBlock, '');
  assert.equal(DEFAULT_ROLE_ID, DRONE_ROLE_ID);

  let compaction = service.getRole(COMPACTION_ROLE_ID);
  let ocr = service.getRole(OCR_ROLE_ID);
  assert.equal(compaction.builtIn, true);
  assert.deepEqual(compaction.authority, [ 'compaction' ]);
  assert.equal(ocr.builtIn, true);
  assert.deepEqual(ocr.authority, [ 'ocr' ]);
});

test('role creation derives a slug, validates fields, and refuses duplicates and built-ins', async () => {
  let service = await serviceWith();
  let role = await service.createRole({
    name: 'Quality Assurance',
    briefBlock: 'Check every claim against a fresh test run.',
    authority: [ 'verify' ],
    rank: 4,
  });
  assert.equal(role.id, 'quality-assurance');
  assert.equal(role.builtIn, false);
  assert.deepEqual(role.authority, [ 'verify' ]);
  assert.equal(role.rank, 4);
  assert.equal(role.selfAssignable, false, 'authority-bearing role is not self-assignable by default');

  await assert.rejects(() => service.createRole({ id: 'quality-assurance', name: 'Dup' }),
    (error) => error.status === 409);
  await assert.rejects(() => service.createRole({ id: 'coordinator', name: 'Fake Coordinator' }),
    (error) => error.status === 409);
  await assert.rejects(() => service.createRole({ id: 'Bad ID!', name: 'Bad' }),
    (error) => error.status === 400);
  await assert.rejects(() => service.createRole({ name: 'No Script', script: [ 'nope' ] }),
    (error) => error.status === 400);
});

test('role updates change fields, preserve id/builtIn, and built-ins refuse deletion', async () => {
  let service = await serviceWith({ now: () => '2026-12-30T12:00:00.000Z' });
  let role = await service.createRole({ name: 'Engineer', briefBlock: 'Build it.' });

  let updated = await service.updateRole(role.id, {
    briefBlock: 'Build it and prove it.',
    script: { templateID: 'worker-default' },
    rank: 2,
  });
  assert.equal(updated.id, role.id);
  assert.equal(updated.briefBlock, 'Build it and prove it.');
  assert.deepEqual(updated.script, { templateID: 'worker-default' });
  assert.equal(updated.rank, 2);
  assert.equal(updated.createdAt, '2026-12-30T12:00:00.000Z');

  await assert.rejects(() => service.updateRole(role.id, { id: 'renamed' }),
    (error) => error.status === 400);
  await assert.rejects(() => service.deleteRole(COORDINATOR_ROLE_ID),
    /built-in roles cannot be deleted/);
});

test('role deletion refuses bound roles and succeeds once unbound', async () => {
  let service = await serviceWith();
  let role = await service.createRole({ name: 'Farmer' });
  await service.bindRole({ agentID: 'agent_1', roleID: role.id });

  await assert.rejects(() => service.deleteRole(role.id), (error) => error.status === 409);
  await service.clearRoleBinding({ agentID: 'agent_1' });
  let result = await service.deleteRole(role.id);
  assert.deepEqual(result, { deleted: true, id: role.id });
  assert.equal(service.getRole(role.id), null);
});

test('role resolution is first-hit precedence and per-session', async () => {
  let service = await serviceWith();
  await service.createRole({ name: 'Engineer' });
  await service.createRole({ name: 'QA' });

  await service.bindRole({ agentID: 'agent_1', roleID: 'engineer' });
  assert.equal(service.resolveRole({ sessionID: 's1', agentID: 'agent_1' }).roleID, 'engineer');
  assert.equal(service.resolveRole({ sessionID: 's1', agentID: 'agent_1' }).source, 'agent-default');

  await service.bindRole({ sessionID: 's1', agentID: 'agent_1', roleID: 'qa' });
  assert.equal(service.resolveRole({ sessionID: 's1', agentID: 'agent_1' }).roleID, 'qa');
  assert.equal(service.resolveRole({ sessionID: 's1', agentID: 'agent_1' }).source, 'session-agent');
  assert.equal(service.resolveRole({ sessionID: 's2', agentID: 'agent_1' }).roleID, 'engineer',
    'the explicit session role does not leak into another session');

  await service.bindRole({ sessionID: 's2', agentID: 'agent_1', roleID: COORDINATOR_ROLE_ID }, { authorized: true });
  assert.equal(service.resolveRole({ sessionID: 's1', agentID: 'agent_1' }).roleID, 'qa');
  assert.equal(service.resolveRole({ sessionID: 's2', agentID: 'agent_1' }).roleID, COORDINATOR_ROLE_ID,
    'the same agent can coordinate session 2 and be QA in session 1');

  assert.equal(service.resolveRole({ sessionID: 's3', agentID: 'unbound' }).roleID, DEFAULT_ROLE_ID);
  assert.equal(service.resolveRole({ sessionID: 's3', agentID: 'unbound' }).source, 'global-default');
});

test('self-binding cannot mint authority: workers may assume authority-free roles only', async () => {
  let service = await serviceWith();
  await service.createRole({ name: 'Engineer' });
  await service.bindRole({ agentID: 'worker_1', roleID: DRONE_ROLE_ID });
  await service.bindRole({ agentID: 'coord_1', roleID: COORDINATOR_ROLE_ID });

  await assert.rejects(
    () => service.bindRole({ agentID: 'worker_1', roleID: COORDINATOR_ROLE_ID }, { actorAgentID: 'worker_1' }),
    (error) => error.status === 403 && /role\.manage|authority-bearing/.test(error.message),
  );
  let bound = await service.bindRole(
    { agentID: 'worker_1', roleID: 'engineer' },
    { actorAgentID: 'worker_1' },
  );
  assert.equal(bound.roleID, 'engineer');
});

test('role.manage permits assigning authority-bearing roles to another agent', async () => {
  let service = await serviceWith();
  await service.bindRole({ agentID: 'worker_1', roleID: DRONE_ROLE_ID });
  await service.bindRole({ agentID: 'coord_1', roleID: COORDINATOR_ROLE_ID });
  await service.bindRole({ agentID: 'agent_2', roleID: DRONE_ROLE_ID });

  await assert.rejects(
    () => service.bindRole({ agentID: 'agent_2', roleID: 'coordinator' }, { actorAgentID: 'worker_1' }),
    (error) => error.status === 403,
  );
  let result = await service.bindRole(
    { sessionID: 's1', agentID: 'agent_2', roleID: 'coordinator' },
    { actorAgentID: 'coord_1' },
  );
  assert.equal(result.roleID, 'coordinator');
  assert.equal(service.resolveRole({ sessionID: 's1', agentID: 'agent_2' }).roleID, 'coordinator');
});

test('role CRUD guards authority grants behind role.manage', async () => {
  let service = await serviceWith();
  await service.bindRole({ agentID: 'worker_1', roleID: DRONE_ROLE_ID });
  await service.bindRole({ agentID: 'coord_1', roleID: COORDINATOR_ROLE_ID });

  let harmless = await service.createRole({ name: 'Helper' }, { actorAgentID: 'worker_1' });
  assert.equal(harmless.id, 'helper');

  await assert.rejects(
    () => service.createRole({ name: 'Shadow', authority: [ 'role.manage' ] }, { actorAgentID: 'worker_1' }),
    (error) => error.status === 403,
  );
  let privileged = await service.createRole(
    { name: 'Doctor', authority: [ 'diagnose' ] },
    { actorAgentID: 'coord_1' },
  );
  assert.equal(privileged.id, 'doctor');
});

test('provider extension can add roles synchronously and be removed', async () => {
  let service = await serviceWith();
  let dispose = service.registerRoleProvider({
    id: 'plugin:test-roles',
    listRoles() {
      return [{
        id: 'farmer',
        name: 'Farmer',
        briefBlock: 'Grow the crops carefully.',
        authority: [],
        script: { templateID: 'worker-default' },
      }];
    },
  });

  assert.equal(service.getRole('farmer').briefBlock, 'Grow the crops carefully.');
  assert.ok(service.listRoles().some((role) => role.id === 'farmer'));
  await service.bindRole({ agentID: 'agent_9', roleID: 'farmer' });
  assert.equal(service.resolveRole({ agentID: 'agent_9' }).roleID, 'farmer');
  assert.equal(service.getPromptForAgent({ agentID: 'agent_9' }).briefBlock, 'Grow the crops carefully.');

  await assert.rejects(() => service.deleteRole('farmer'), /provider-owned roles/);
  dispose();
  assert.equal(service.getRole('farmer'), null);
});

test('legacy role signals map unbound agents to the special roles; explicit bindings win', async () => {
  let service = await serviceWith();
  let coordinator = { id: 'c1', isCoordinator: true, tags: [] };
  let compactor = { id: 'm1', tags: [ { name: 'compaction_score', value: 5 } ] };
  let crownedCompactor = { id: 'm2', compactionCrownedClock: '0001-x', tags: [] };
  let ocr = { id: 'o1', tags: [ { name: 'ocr_score', value: 10 } ] };
  let worker = { id: 'w1', isCoordinator: false, tags: [ { name: 'ocr_score', value: 0 } ] };

  assert.equal(service.resolveRole({ agent: coordinator, agentID: 'c1' }).roleID, COORDINATOR_ROLE_ID);
  assert.equal(service.resolveRole({ agent: coordinator, agentID: 'c1' }).source, 'legacy');
  assert.equal(service.resolveRole({ agent: compactor, agentID: 'm1' }).roleID, COMPACTION_ROLE_ID);
  assert.equal(service.resolveRole({ agent: crownedCompactor, agentID: 'm2' }).roleID, COMPACTION_ROLE_ID);
  assert.equal(service.resolveRole({ agent: ocr, agentID: 'o1' }).roleID, OCR_ROLE_ID);
  assert.equal(service.resolveRole({ agent: worker, agentID: 'w1' }).roleID, DRONE_ROLE_ID);

  await service.bindRole({ agentID: 'c1', roleID: DRONE_ROLE_ID });
  assert.equal(service.resolveRole({ agent: coordinator, agentID: 'c1' }).roleID, DRONE_ROLE_ID,
    'an explicit binding overrides the legacy coordinator flag');

  let selectedCoordinator = await service.selectAgents({
    agents: [ coordinator, compactor, crownedCompactor, ocr, worker ],
    roleID: COORDINATOR_ROLE_ID,
    legacyFallback: true,
  });
  assert.deepEqual(selectedCoordinator, [], 'c1 was explicitly rebound to drone');

  let selectedCompaction = await service.selectAgents({
    agents: [ coordinator, compactor, crownedCompactor, ocr, worker ],
    roleID: COMPACTION_ROLE_ID,
  });
  assert.deepEqual(selectedCompaction.map((entry) => entry.agentID).sort(), [ 'm1', 'm2' ]);
  let selectedOcr = await service.selectAgents({
    agents: [ coordinator, compactor, crownedCompactor, ocr, worker ],
    roleID: OCR_ROLE_ID,
  });
  assert.deepEqual(selectedOcr.map((entry) => entry.agentID), [ 'o1' ]);
});

test('selection filters by role and authority, honors session bindings, rank, and inactive flag', async () => {
  let session = { id: 's1', participantAgentIDs: [ 'a1', 'a2', 'a3', 'a4' ] };
  let agents = {
    a1: { id: 'a1', name: 'Zed', enabled: true },
    a2: { id: 'a2', name: 'Amy', enabled: true },
    a3: { id: 'a3', name: 'Off', enabled: false },
    a4: { id: 'a4', name: 'Bee', enabled: true },
  };
  let appContext = {
    has(name) { return name === 'frameRuntime' || name === 'agentManager'; },
    require(name) { return name === 'frameRuntime' ? frameRuntime : agentManager; },
  };
  let frameRuntime = { getSession(id) { return id === 's1' ? session : null; } };
  let agentManager = { async getAgent(id) { return agents[id] || null; } };
  let service = await serviceWith({ context: appContext });

  await service.createRole({ name: 'Engineer' });
  await service.createRole({ name: 'Senior Engineer', rank: 10 });
  await service.bindRole({ agentID: 'a1', roleID: 'engineer' });
  await service.bindRole({ agentID: 'a2', roleID: 'senior-engineer' });
  await service.bindRole({ sessionID: 's1', agentID: 'a2', roleID: 'engineer' });
  await service.bindRole({ sessionID: 's1', agentID: 'a1', roleID: 'senior-engineer' });
  await service.bindRole({ sessionID: 's1', agentID: 'a3', roleID: 'engineer' });
  await service.bindRole({ sessionID: 's1', agentID: 'a4', roleID: 'engineer' });

  let engineers = await service.selectAgents({ sessionID: 's1', roleID: 'engineer' });
  assert.deepEqual(engineers.map((entry) => entry.agentID), [ 'a2', 'a4' ]);
  let all = await service.selectAgents({ sessionID: 's1', roleID: 'engineer', includeInactive: true });
  assert.deepEqual(all.map((entry) => entry.agentID), [ 'a2', 'a4', 'a3' ].sort((a, b) => {
    let left = agents[a].name.localeCompare(agents[b].name);
    return left;
  }));
  let withAuthority = await service.selectAgents({
    sessionID: 's1',
    roleID: 'coordinator',
  });
  assert.deepEqual(withAuthority, []);

  // Rank controls precedence among matching agents of different roles when no role filter.
  let selected = await service.selectAgents({
    agents: [
      { id: 'a1', name: 'High' },
      { id: 'a2', name: 'Zed' },
    ],
  });
  assert.deepEqual(selected.map((entry) => entry.agentID), [ 'a2', 'a1' ]);
});

test('brief prompt injection uses the resolved role briefBlock and stays silent for empty built-ins', async () => {
  let service = await serviceWith();
  await service.createRole({
    id: 'security',
    name: 'Security',
    briefBlock: 'Check trust boundaries before granting access.',
  });
  await service.bindRole({ agentID: 'agent_sec', roleID: 'security' });

  let context = {
    agent: { id: 'agent_sec', name: 'Sec' },
    session: { id: 's1', participantAgentIDs: [ 'agent_sec' ] },
    isCoordinator: false,
    socialRoles: service,
  };
  let brief = buildStartBrief(context).text;
  assert.match(brief, /\[ROLE: Security \(security\)\]/);
  assert.match(brief, /Check trust boundaries before granting access\./);

  let droneBrief = buildStartBrief({
    ...context,
    agent: { id: 'unbound', name: 'Drone' },
  }).text;
  assert.doesNotMatch(droneBrief, /\[ROLE:/);
});

test('persistence stores roles and bindings per key and reloads them', async () => {
  let properties = fakeProperties();
  let service = await serviceWith({ properties });
  let role = await service.createRole({
    name: 'Engineer',
    briefBlock: 'Ship the smallest working change.',
    rank: 3,
  });
  await service.bindRole({ agentID: 'agent_1', roleID: role.id });
  await service.bindRole({ sessionID: 'session_1', agentID: 'agent_1', roleID: COORDINATOR_ROLE_ID }, { authorized: true });
  await service.updateRole(COORDINATOR_ROLE_ID, { briefBlock: 'Custom coordinator note.' }, { authorized: true });

  let reloaded = await serviceWith({ properties });
  assert.equal(reloaded.getRole(role.id).briefBlock, 'Ship the smallest working change.');
  assert.equal(reloaded.getRole(role.id).rank, 3);
  assert.equal(reloaded.getRole(COORDINATOR_ROLE_ID).briefBlock, 'Custom coordinator note.');
  assert.equal(reloaded.resolveRole({ sessionID: 'session_1', agentID: 'agent_1' }).roleID, COORDINATOR_ROLE_ID);
  assert.equal(reloaded.resolveRole({ sessionID: 'session_2', agentID: 'agent_1' }).roleID, 'engineer');

  await reloaded.clearRoleBinding({ sessionID: 'session_1', agentID: 'agent_1' });
  let again = await serviceWith({ properties });
  assert.equal(again.resolveRole({ sessionID: 'session_1', agentID: 'agent_1' }).roleID, 'engineer');
});

test('a properties store failure falls back to memory without breaking the service', async () => {
  let properties = {
    async read() { throw new Error('properties unavailable'); },
    async write() { throw new Error('properties unavailable'); },
    async list() { throw new Error('properties unavailable'); },
    async remove() { throw new Error('properties unavailable'); },
  };
  let service = await serviceWith({ properties });
  assert.match(service.persistenceWarning, /properties unavailable/);
  let role = await service.createRole({ name: 'Fallback' });
  assert.equal(service.getRole(role.id).id, 'fallback');
});
