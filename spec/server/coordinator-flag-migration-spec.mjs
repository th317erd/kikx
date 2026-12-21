'use strict';

// Owner Vision 2026-12-21 (§3.1.2): boot backfills the agent-level
// `isCoordinator` flag from legacy session coordinator pointers and crowned
// masters so existing sessions keep a coordinator after the session pointer is
// retired. Scripts are NOT backfilled.

import assert from 'node:assert/strict';
import test from 'node:test';

import { scheduleCoordinatorFlagMigration } from '../../src/server/boot-repair.mjs';

function createContext({ agents = [], sessions = [] } = {}) {
  let store = new Map();
  let agentsByID = new Map(agents.map((agent) => [ agent.id, { ...agent } ]));
  let updates = [];
  let agentManager = {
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

test('boot migration flags legacy session coordinators and crowned masters, once', async () => {
  let { context, agentsByID, updates } = createContext({
    agents: [
      { id: 'master', name: 'Master', crownedClock: 'c1', crownedAt: 10, isCoordinator: false },
      { id: 'legacy_coord', name: 'Legacy Coordinator', isCoordinator: false },
      { id: 'worker', name: 'Worker', isCoordinator: false },
      { id: 'already', name: 'Already', isCoordinator: true },
    ],
    sessions: [
      { id: 'ses_1', coordinatorAgentID: 'legacy_coord' },
      { id: 'ses_2', coordinatorAgentID: 'already' },
      { id: 'ses_3', coordinatorAgentID: 'ghost' },
    ],
  });

  scheduleCoordinatorFlagMigration(context, { warn() {}, error() {} });
  let result = await context.get('coordinatorFlagMigrationPromise');

  assert.equal(agentsByID.get('master').isCoordinator, true, 'crowned master migrated');
  assert.equal(agentsByID.get('legacy_coord').isCoordinator, true, 'legacy session coordinator migrated');
  assert.equal(agentsByID.get('already').isCoordinator, true);
  assert.equal(agentsByID.get('worker').isCoordinator, false, 'unrelated worker untouched');
  assert.deepEqual(updates.map((entry) => entry.agentID).sort(), [ 'legacy_coord', 'master' ]);
  assert.equal(result.migrated.sort().length, 2);

  // Idempotent re-schedule: the cached promise is returned, no second mutation.
  scheduleCoordinatorFlagMigration(context, { warn() {}, error() {} });
  let again = await context.get('coordinatorFlagMigrationPromise');
  assert.equal(again, result);
  assert.equal(updates.length, 2);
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
