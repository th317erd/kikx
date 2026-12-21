'use strict';

// Owner Vision 2026-12-21 (§3.1.3): two role forks — coordinator and
// non-coordinator (worker). Each gets its own dynamic prompt blocks:
// coordinator preamble / delegation nudge vs worker preamble / worker nudge.
// The coordinator fork is agent-level (`isCoordinator`), not party-count gated.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  COORDINATOR_DELEGATION_NUDGE_LINES,
  COORDINATOR_PREAMBLE_LINES,
  WORKER_DELEGATION_NUDGE_LINES,
  WORKER_PREAMBLE_LINES,
} from '../../../src/core/plugins/agent-precepts.mjs';
import {
  buildMessageBrief,
  buildStartBrief,
} from '../../../src/core/plugins/agent-brief-template.mjs';

function startBrief(isCoordinator, extra = {}) {
  return buildStartBrief({
    agent: { id: 'agent_1', name: isCoordinator ? 'Coord' : 'Worker' },
    isCoordinator,
    session: {
      id: 'ses_1',
      participantAgentIDs: [ 'agent_1' ],
      participantUserIDs: [ 'usr_1' ],
    },
    ...extra,
  }).text;
}

function messageBrief(isCoordinator) {
  return buildMessageBrief({
    frame: { id: 'm1', type: 'UserMessage', authorType: 'user', authorDisplayName: 'Wyatt', authorID: 'u1', timestamp: Date.UTC(2026, 11, 21), content: { text: 'Go.' } },
    agent: { id: 'agent_1', name: isCoordinator ? 'Coord' : 'Worker' },
    isCoordinator,
    session: { id: 'ses_1', participantAgentIDs: [ 'agent_1' ], participantUserIDs: [ 'u1' ] },
  }).text;
}

test('the worker prompt constants carry the worker doctrine', () => {
  let preamble = WORKER_PREAMBLE_LINES.join('\n');
  assert.match(preamble, /You are a worker agent/);
  assert.match(preamble, /do not coordinate the team/);
  assert.match(preamble, /follow your todo list/i);
  assert.match(preamble, /focused TODO item/);
  assert.match(preamble, /proof/i);
  assert.match(preamble, /question-create/);

  let nudge = WORKER_DELEGATION_NUDGE_LINES.join('\n');
  assert.match(nudge, /stay on your focused TODO item/i);
  assert.match(nudge, /required proof/i);
  assert.match(nudge, /question-create/);
});

test('Brief A gives the coordinator fork the coordinator preamble and the worker fork the worker preamble — never both', () => {
  let coordinatorBrief = startBrief(true);
  assert.match(coordinatorBrief, /COORDINATOR PREAMBLE/);
  assert.doesNotMatch(coordinatorBrief, /\[WORKER ROLE/);

  let workerBrief = startBrief(false);
  assert.match(workerBrief, /\[WORKER ROLE/);
  assert.match(workerBrief, /You are a worker agent/);
  assert.doesNotMatch(workerBrief, /COORDINATOR PREAMBLE/);
  assert.ok(COORDINATOR_PREAMBLE_LINES.some((line) => /COORDINATOR PREAMBLE/.test(line)));
});

test('Brief B gives each role fork its own per-turn nudge', () => {
  let coordinatorBrief = messageBrief(true);
  assert.match(coordinatorBrief, /Coordinator check:/);
  assert.doesNotMatch(coordinatorBrief, /Worker check:/);

  let workerBrief = messageBrief(false);
  assert.match(workerBrief, /Worker check:/);
  assert.doesNotMatch(workerBrief, /Coordinator check:/);
  assert.ok(COORDINATOR_DELEGATION_NUDGE_LINES.some((line) => /Coordinator check:/.test(line)));
});
