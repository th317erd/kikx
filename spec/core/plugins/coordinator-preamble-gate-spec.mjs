'use strict';

// Owner ruling 2026-12-21 (Vision §3.1.2 / §3.1.3): with the coordinator role
// moving to the agent level, a coordinator agent ALWAYS receives the
// coordinator preamble in Brief A — the old `hasCoordinatorParties` (>=3
// parties) prose gate is dropped. The coordinator prompt is where the
// team-building / management duty lives, which matters most when the
// coordinator is alone with the user (or a single worker) and must invite
// help. The primary coordinator role/routing was never the question here.

import assert from 'node:assert/strict';
import test from 'node:test';

import { buildStartBrief } from '../../../src/core/plugins/agent-brief-template.mjs';

const COORDINATOR_BANNER = /COORDINATOR PREAMBLE/;

test('a coordinator agent gets the coordinator preamble in a 2-party (agent + user) session', () => {
  let { text } = buildStartBrief({
    agent: { id: 'agent_1', name: 'Kikx' },
    isCoordinator: true,
    session: {
      id: 'ses_1',
      participantAgentIDs: [ 'agent_1' ],
      participantUserIDs: [ 'usr_1' ],
      coordinatorAgentID: 'agent_1',
    },
  });
  assert.match(text, COORDINATOR_BANNER);
  assert.match(text, /You are the coordinator and router/);
});

test('a coordinator agent gets the coordinator preamble alone in a 1-party session too', () => {
  let { text } = buildStartBrief({
    agent: { id: 'agent_1', name: 'Kikx' },
    isCoordinator: true,
    session: { id: 'ses_1', participantAgentIDs: [ 'agent_1' ] },
  });
  assert.match(text, COORDINATOR_BANNER);
});

test('a non-coordinator never gets the coordinator preamble', () => {
  let { text } = buildStartBrief({
    agent: { id: 'agent_2', name: 'Worker' },
    isCoordinator: false,
    session: {
      id: 'ses_1',
      participantAgentIDs: [ 'agent_1', 'agent_2' ],
      participantUserIDs: [ 'usr_1' ],
      coordinatorAgentID: 'agent_1',
    },
  });
  assert.doesNotMatch(text, COORDINATOR_BANNER);
});
