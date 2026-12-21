'use strict';

// Owner Vision 2026-12-21 (§3.1.2): boot backfills the agent-level
// `isCoordinator` flag from legacy session coordinator pointers so existing
// sessions keep a coordinator after the session pointer is retired. Crowned
// masters are NOT coordinators (crown is ranking only), and the migration runs
// once so an explicitly unticked agent is never resurrected.
//
// Regression (owner, 2026-12-21): "a very confused session where there are TWO
// coordinators" — the old migration promoted every crowned master (Zav) next
// to the real coordinator (Marie), and re-ran on every boot.

import assert from 'node:assert/strict';
import test from 'node:test';

import { scheduleCoordinatorFlagMigration } from '../../src/server/boot-repair.mjs';

function createMarkerStore(initial = new Map()) {
  let files = new Map(initial);
  return {
    files,
    async getFile(path) {
      if (!files.has(path)) {
        let error = new Error('Not Found');
        error.status = 404;
        throw error;
      }
      return files.get(path);
    },
    async putFile(path, body) {
      files.set(path, body);
    },
  };
}

function createContext({ agents = [], sessions = [], markerStore = null } = {}) {
  let store = new Map();
  let agentsByID = new Map(agents.map((agent) => [ agent.id, { ...agent } ]));
  let updates = [];
  let agentManager = {
    ...(markerStore ? { agentStore: { rootPath: '/kikx', aeordb: markerStore } } : {}),
    async listAgents() {
      return [ ...agentsByID.values() ];
    },
    async updateAgent(agentID, patch) {
      updates.push({ agentID, patch });
      Object.assign(agentsByID.get(agentID), patch);
      return agentsByID.get(agentID);
    },
  };
  let frameRuntime = {
    frameStore: {
      async listSessions() { return sessions; },
    },
  };
  return {
    agentsByID,
    updates,
    context: {
      has(name) { return store.has(name) || name === 'agentManager' || name === 'frameRuntime'; },
      require(name) {
        if (name === 'agentManager') return agentManager;
        if (name === 'frameRuntime') return frameRuntime;
        if (store.has(name)) return store.get(name);
        throw new Error(`Unknown service: ${name}`);
      },
      set(name, value) { store.set(name, value); },
      get(name) { return store.get(name); },
    },
  };
}

test('boot migration flags legacy session coordinators but never crowned masters', async () => {
  let markerStore = createMarkerStore();
  let { context, agentsByID, updates } = createContext({
    agents: [
      { id: 'master', name: 'Master', crownedClock: 'c1', crownedAt: 10, isCoordinator: false },
      { id: 'legacy_coord', name: 'Legacy Coordinator', isCoordinator: false },
      { id: 'worker', name: 'Worker', isCoordinator: false },
    ],
    sessions: [
      { id: 'ses_1', coordinatorAgentID: 'legacy_coord' },
      { id: 'ses_3', coordinatorAgentID: 'ghost' },
    ],
    markerStore,
  });

  scheduleCoordinatorFlagMigration(context, { warn() {}, error() {} });
  let result = await context.get('coordinatorFlagMigrationPromise');

  assert.equal(agentsByID.get('master').isCoordinator, false, 'a crowned master is not promoted to coordinator');
  assert.equal(agentsByID.get('legacy_coord').isCoordinator, true, 'legacy session coordinator migrated');
  assert.equal(agentsByID.get('worker').isCoordinator, false, 'unrelated worker untouched');
  assert.deepEqual(updates.map((entry) => entry.agentID), [ 'legacy_coord' ]);
  assert.deepEqual(result.migrated, [ 'legacy_coord' ]);

  // Idempotent re-schedule: the cached promise is returned, no second mutation.
  scheduleCoordinatorFlagMigration(context, { warn() {}, error() {} });
  let again = await context.get('coordinatorFlagMigrationPromise');
  assert.equal(again, result);
  assert.equal(updates.length, 1);
});

test('boot migration runs once and never resurrects an agent unticked after migration', async () => {
  let markerStore = createMarkerStore();
  let agents = [
    { id: 'legacy_coord', name: 'Legacy Coordinator', isCoordinator: false },
  ];
  let sessions = [ { id: 'ses_1', coordinatorAgentID: 'legacy_coord' } ];

  let first = createContext({ agents, sessions, markerStore });
  scheduleCoordinatorFlagMigration(first.context, { warn() {}, error() {} });
  await first.context.get('coordinatorFlagMigrationPromise');
  assert.equal(first.agentsByID.get('legacy_coord').isCoordinator, true);

  // The owner/coordinator unticked the agent afterwards.
  first.agentsByID.get('legacy_coord').isCoordinator = false;

  let second = createContext({
    agents: [ ...first.agentsByID.values() ],
    sessions,
    markerStore,
  });
  scheduleCoordinatorFlagMigration(second.context, { warn() {}, error() {} });
  let result = await second.context.get('coordinatorFlagMigrationPromise');
  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'already-migrated');
  assert.equal(second.agentsByID.get('legacy_coord').isCoordinator, false, 'explicit untick survives the next boot');
  assert.equal(second.updates.length, 0);
});

test('boot migration leaves an already-configured coordinator setup alone and retires itself', async () => {
  // Live Kikx2 incident: Marie already flagged coordinator, Zav unticked by the
  // owner, while legacy pointers and a crown still mention Zav.
  let markerStore = createMarkerStore();
  let { context, agentsByID, updates } = createContext({
    agents: [
      { id: 'marie', name: 'Marie', isCoordinator: true },
      { id: 'zav', name: 'Zav', isCoordinator: false, crownedClock: 'c1', crownedAt: 10 },
    ],
    sessions: [ { id: 'Kikx2', coordinatorAgentID: 'zav' } ],
    markerStore,
  });

  scheduleCoordinatorFlagMigration(context, { warn() {}, error() {} });
  let result = await context.get('coordinatorFlagMigrationPromise');

  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'already-configured');
  assert.equal(updates.length, 0, 'no agent is mutated over an existing configuration');
  assert.equal(agentsByID.get('marie').isCoordinator, true);
  assert.equal(agentsByID.get('zav').isCoordinator, false, 'the second coordinator is never resurrected');
  assert.equal([ ...markerStore.files.values() ][0]?.completed, true, 'marker recorded so legacy pointers stay retired');
});

test('boot migration never backfills scripts', async () => {
  let { context, agentsByID } = createContext({
    agents: [ { id: 'legacy_coord', name: 'Coord', isCoordinator: false, behaviorScript: '' } ],
    sessions: [ { id: 'ses_1', coordinatorAgentID: 'legacy_coord' } ],
  });
  scheduleCoordinatorFlagMigration(context, { warn() {}, error() {} });
  await context.get('coordinatorFlagMigrationPromise');
  assert.equal(agentsByID.get('legacy_coord').isCoordinator, true);
  assert.equal(agentsByID.get('legacy_coord').behaviorScript, '', 'existing agents keep null/empty agentic scripts');
});
