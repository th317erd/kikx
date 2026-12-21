'use strict';

// Async bridge (coordinator-resolution.mjs): loads the session chain and the
// participant agents from the runtime/agentManager, then feeds the pure
// agent-level resolver. Covers ancestor walks across lazy-loaded sessions.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildCoordinatorLookups,
  hasCoordinatorAuthorityFor,
  resolveNextCoordinatorFor,
  resolveSessionCoordinatorFor,
} from '../../../src/core/agents/coordinator-resolution.mjs';

function createRuntime(sessions, agents) {
  let byID = new Map(sessions.map((entry) => [ entry.id, entry ]));
  let loaded = new Map();
  let runtime = {
    sessions: new Map(),
    getSession(id) {
      return loaded.get(id) || null;
    },
    async ensureSessionEntry(id) {
      let record = byID.get(id) || null;
      if (record)
        loaded.set(id, record);
      return { session: record };
    },
  };
  let agentManager = {
    async getAgent(id) {
      return agents.find((entry) => entry.id === id) || null;
    },
  };
  return { runtime, agentManager };
}

test('resolveSessionCoordinatorFor walks lazily-loaded ancestors and loads their agents', async () => {
  let sessions = [
    { id: 'P', parentSessionID: null, participantAgentIDs: [ 'z' ] },
    { id: 'C', parentSessionID: 'P', participantAgentIDs: [ 'w1' ] },
    { id: 'G', parentSessionID: 'C', participantAgentIDs: [ 'w2' ] },
  ];
  let agents = [
    { id: 'z', isCoordinator: true, enabled: true, createdAt: 100 },
    { id: 'w1', isCoordinator: false, enabled: true, createdAt: 50 },
    { id: 'w2', isCoordinator: false, enabled: true, createdAt: 20 },
  ];
  let { runtime, agentManager } = createRuntime(sessions, agents);

  // Only the grandchild record is in hand; the runtime loads the ancestors.
  let resolved = await resolveSessionCoordinatorFor({
    sessionID: 'G',
    session: sessions[2],
    runtime,
    agentManager,
  });

  assert.equal(resolved.coordinatorAgentID, 'z');
  assert.equal(resolved.source, 'inherited');
  assert.equal(resolved.ownerSessionID, 'P');
  assert.deepEqual(resolved.chain, [ 'G', 'C', 'P' ]);
});

test('resolveSessionCoordinatorFor picks the ranked coordinator in the session itself', async () => {
  let sessions = [ { id: 'S', parentSessionID: null, participantAgentIDs: [ 'a', 'b' ] } ];
  let agents = [
    { id: 'a', isCoordinator: true, enabled: true, createdAt: 1, tags: [ { name: 'leadership_score', value: 2 } ] },
    { id: 'b', isCoordinator: true, enabled: true, createdAt: 2, tags: [ { name: 'leadership_score', value: 9 } ] },
  ];
  let { runtime, agentManager } = createRuntime(sessions, agents);
  let resolved = await resolveSessionCoordinatorFor({ sessionID: 'S', runtime, agentManager });
  assert.equal(resolved.coordinatorAgentID, 'b');
  assert.equal(resolved.source, 'explicit');
});

test('without an agentManager the resolver fails closed (no coordinator)', async () => {
  let sessions = [ { id: 'S', parentSessionID: null, participantAgentIDs: [ 'a' ] } ];
  let runtime = {
    getSession: (id) => sessions.find((entry) => entry.id === id) || null,
  };
  let resolved = await resolveSessionCoordinatorFor({ sessionID: 'S', runtime, agentManager: null });
  assert.equal(resolved.coordinatorAgentID, null);
  assert.equal(resolved.source, 'none');
});

test('resolveNextCoordinatorFor excludes the ending bot and finds the next coordinator', async () => {
  let sessions = [
    { id: 'P', parentSessionID: null, participantAgentIDs: [ 'z' ] },
    { id: 'C', parentSessionID: 'P', participantAgentIDs: [ 'c1', 'c2' ] },
  ];
  let agents = [
    { id: 'z', isCoordinator: true, enabled: true, createdAt: 10 },
    { id: 'c1', isCoordinator: true, enabled: true, createdAt: 20, tags: [ { name: 'leadership_score', value: 5 } ] },
    { id: 'c2', isCoordinator: true, enabled: true, createdAt: 30, tags: [ { name: 'leadership_score', value: 1 } ] },
  ];
  let { runtime, agentManager } = createRuntime(sessions, agents);

  // c1 ends its turn: the next coordinator is c2 (same session), not itself.
  let next = await resolveNextCoordinatorFor({
    sessionID: 'C',
    excludeAgentID: 'c1',
    runtime,
    agentManager,
  });
  assert.equal(next.target.agentID, 'c2');
  assert.equal(next.target.sessionID, 'C');

  // A bot in a coordinator-less child gets the ancestor coordinator.
  let sessions2 = [
    { id: 'P', parentSessionID: null, participantAgentIDs: [ 'z' ] },
    { id: 'W', parentSessionID: 'P', participantAgentIDs: [ 'w1' ] },
  ];
  let { runtime: runtime2, agentManager: agentManager2 } = createRuntime(sessions2, agents.concat([
    { id: 'w1', isCoordinator: false, enabled: true, createdAt: 40 },
  ]));
  let inherited = await resolveNextCoordinatorFor({
    sessionID: 'W',
    excludeAgentID: 'w1',
    runtime: runtime2,
    agentManager: agentManager2,
  });
  assert.equal(inherited.target.agentID, 'z');
  assert.equal(inherited.target.sessionID, 'P');
});

test('hasCoordinatorAuthorityFor grants only coordinator-flagged participants on the chain', async () => {
  let sessions = [
    { id: 'P', parentSessionID: null, participantAgentIDs: [ 'z', 'w' ] },
    { id: 'C', parentSessionID: 'P', participantAgentIDs: [ 'c1' ] },
  ];
  let agents = [
    { id: 'z', isCoordinator: true, enabled: true, createdAt: 10 },
    { id: 'w', isCoordinator: false, enabled: true, createdAt: 20 },
    { id: 'c1', isCoordinator: true, enabled: true, createdAt: 30 },
  ];
  let { runtime, agentManager } = createRuntime(sessions, agents);

  let allowed = await hasCoordinatorAuthorityFor({
    agentID: 'z',
    targetSessionID: 'C',
    runtime,
    agentManager,
  });
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.reason, 'ancestor');

  let worker = await hasCoordinatorAuthorityFor({
    agentID: 'w',
    targetSessionID: 'C',
    runtime,
    agentManager,
  });
  assert.equal(worker.allowed, false);

  let childUp = await hasCoordinatorAuthorityFor({
    agentID: 'c1',
    targetSessionID: 'P',
    runtime,
    agentManager,
  });
  assert.equal(childUp.allowed, false, 'authority does not flow up');
});

test('buildCoordinatorLookups exposes reusable lookups for a chain', async () => {
  let sessions = [
    { id: 'P', parentSessionID: null, participantAgentIDs: [ 'z' ] },
    { id: 'C', parentSessionID: 'P', participantAgentIDs: [ 'w' ] },
  ];
  let agents = [
    { id: 'z', isCoordinator: true, enabled: true, createdAt: 10 },
    { id: 'w', isCoordinator: false, enabled: true, createdAt: 20 },
  ];
  let { runtime, agentManager } = createRuntime(sessions, agents);
  let lookups = await buildCoordinatorLookups({ sessionID: 'C', runtime, agentManager });
  assert.equal(lookups.getSession('P').id, 'P');
  assert.equal(lookups.getAgent('z').isCoordinator, true);
  assert.equal(lookups.resolution.coordinatorAgentID, 'z');
});
