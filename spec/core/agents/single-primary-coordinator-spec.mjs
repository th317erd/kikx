'use strict';

// Owner incident fix (2026-12-21): "a very confused session where there are TWO
// coordinators" — only the session's resolved PRIMARY coordinator acts with the
// coordinator role. Any other participant that happens to carry the
// isCoordinator flag (e.g. from legacy data) is an ordinary participant in this
// session: no coordinator preamble, no coordinator tool set, and not labelled
// Coordinator in the participant roster.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  normalizeParticipantAgent,
  normalizeParticipantAgents,
} from '../../../src/core/plugins/agent-participants.mjs';
import { AgentInterface } from '../../../src/core/plugins/agent-interface.mjs';

class TestProvider extends AgentInterface {
  static pluginID = 'test-provider';
  static displayName = 'Test Provider';
}

test('participant normalization marks only the resolved primary coordinator', () => {
  let roster = normalizeParticipantAgents(
    [
      { id: 'marie', name: 'Marie', isCoordinator: true },
      { id: 'zav', name: 'Zav', isCoordinator: true },
      { id: 'tile', name: 'TileForge', isCoordinator: false },
    ],
    { participantAgentIDs: [ 'marie', 'zav', 'tile' ], coordinatorAgentID: 'marie' },
  );

  assert.deepEqual(roster.map((agent) => [ agent.id, agent.isCoordinator ]), [
    [ 'marie', true ],
    [ 'zav', false ],
    [ 'tile', false ],
  ]);

  // Without a resolved session coordinator, the character-level flag is kept.
  assert.equal(normalizeParticipantAgent({ id: 'solo', isCoordinator: true }).isCoordinator, true);
  assert.equal(normalizeParticipantAgent({ id: 'worker', isCoordinator: false }).isCoordinator, false);
});

test('an agent loop context never assigns the coordinator role to a second flagged participant', () => {
  let provided = new TestProvider();
  let context = provided.createAgentLoopContext({
    agent: { id: 'zav', name: 'Zav', isCoordinator: true },
    session: { id: 'kikx2', participantAgentIDs: [ 'marie', 'zav' ] },
    participantAgents: [
      { id: 'marie', name: 'Marie', isCoordinator: true },
      { id: 'zav', name: 'Zav', isCoordinator: true },
    ],
    coordinatorAgentID: 'marie',
  });

  assert.equal(context.isCoordinator, false, 'Zav is not the primary coordinator of this session');
  let byID = new Map(context.participantAgents.map((agent) => [ agent.id, agent ]));
  assert.equal(byID.get('marie').isCoordinator, true);
  assert.equal(byID.get('zav').isCoordinator, false);

  let primary = provided.createAgentLoopContext({
    agent: { id: 'marie', name: 'Marie', isCoordinator: true },
    session: { id: 'kikx2', participantAgentIDs: [ 'marie', 'zav' ] },
    coordinatorAgentID: 'marie',
  });
  assert.equal(primary.isCoordinator, true);
});
