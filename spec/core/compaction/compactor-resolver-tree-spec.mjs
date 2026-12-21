'use strict';

// Coordinator rung reachability through the async resolver.
//
// Vision §3.1.2: the coordinator is an agent-level role. `resolveCompactionAgent`
// resolves the session coordinator (coordinator-flagged participants, ranked)
// and hands it to the pure `selectCompactor`. These tests drive the production
// entry point so the wiring is measured, not assumed.

import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveCompactionAgent } from '../../../src/core/compaction/compactor-resolver.mjs';
import { COMPACTOR_REASON, selectCompactor } from '../../../src/core/compaction/select-compactor.mjs';

// Minimal agent manager: knows the agents it is asked to load and nothing else.
function agentManager(coordinators = []) {
  let coordinatorsSet = new Set(coordinators);
  let known = new Set([ 'root', 'big', 'worker' ]);
  return {
    async getAgent(id) {
      if (!known.has(id))
        return null;
      return {
        id,
        pluginID: 'test',
        enabled: true,
        createdAt: id === 'root' ? 1 : id === 'big' ? 2 : 3,
        isCoordinator: coordinatorsSet.has(id),
      };
    },
    async refreshCompactionBots() {},
    listModels() {
      return [];
    },
  };
}

const CHILD = {
  id: 'C',
  parentSessionID: null,
  participantAgentIDs: [ 'big', 'root' ],
};

const META = [
  { id: 'root', window: 32768 },
  { id: 'big', window: 200000 },
];

test('resolveCompactionAgent selects the coordinator-flagged participant even with a smaller window', async () => {
  let selected = await resolveCompactionAgent({
    agentManager: agentManager([ 'root' ]),
    pluginRegistry: { getAgentProvider: () => null },
    catalog: [],
    input: {
      session: CHILD,
      services: {},
      participantAgentsWithMeta: META,
    },
  });

  assert.equal(selected?.id, 'root');
});

test('resolveCompactionAgent falls back to largest window when no participant is a coordinator', async () => {
  let selected = await resolveCompactionAgent({
    agentManager: agentManager([]),
    pluginRegistry: { getAgentProvider: () => null },
    catalog: [],
    input: {
      session: CHILD,
      services: {},
      participantAgentsWithMeta: META,
    },
  });

  // No coordinator-flagged participant: rung 5 tie-breaks by participant order.
  assert.equal(selected?.id, 'big');
});

test('the resolver works with an injected getSession', async () => {
  let sessions = new Map([ [ 'C', CHILD ] ]);
  let selected = await resolveCompactionAgent({
    agentManager: agentManager([ 'root' ]),
    pluginRegistry: { getAgentProvider: () => null },
    catalog: [],
    input: {
      session: CHILD,
      getSession: (id) => sessions.get(id) || null,
      participantAgentsWithMeta: META,
    },
  });

  assert.equal(selected?.id, 'root');
});

test('selectCompactor itself returns the coordinator reason for a flagged participant', () => {
  let result = selectCompactor({
    session: CHILD,
    participantAgentsWithMeta: [
      { id: 'root', window: 32768, agent: { id: 'root', isCoordinator: true } },
      { id: 'big', window: 200000, agent: { id: 'big' } },
    ],
  });

  assert.deepEqual(result, { agentID: 'root', reason: COMPACTOR_REASON.COORDINATOR });
});

test('selectCompactor accepts a pre-resolved coordinatorAgentID from the async resolver', () => {
  let result = selectCompactor({
    session: CHILD,
    participantAgentsWithMeta: META,
    coordinatorAgentID: 'root',
  });

  assert.deepEqual(result, { agentID: 'root', reason: COMPACTOR_REASON.COORDINATOR });
});
