'use strict';

// Routing vs authority under the agent-level coordinator role (Vision §3.1.2).
//
//   routing   : "who should RUN because of this frame?"      -> participants
//   authority : "who may COMMAND in this session subtree?"    -> coordinator
//               flag + participation on the ancestor-or-self chain
//
// A coordinator inherited from an ancestor may not be a participant of the
// child session; resolveRouteTargets filters to participants, so routing must
// never hand it a frame it cannot run. The router wakes local participants when
// the resolved coordinator is not among them (no silent unrouted message).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  resolveSessionCoordinator,
  resolveLocalCoordinatorAgentID,
  hasCoordinatorAuthority,
} from '../../../src/core/agents/coordinator-scope.mjs';
import { resolveRouteTargets } from '../../../src/core/agents/agent-route/targeting.mjs';

function agent(id, isCoordinator = false, createdAt = 1) {
  return { id, isCoordinator, enabled: true, createdAt };
}

// Three-level shape: Z coordinates the ROOT (P) and is not a participant of C.
//   P  participants [z, p1]   z is coordinator-flagged
//   └── C  participants [c1]  c1 is a worker
function tree({ zInChild = false } = {}) {
  let sessions = new Map([
    [ 'P', { id: 'P', parentSessionID: null, participantAgentIDs: [ 'z', 'p1' ] } ],
    [ 'C', { id: 'C', parentSessionID: 'P', participantAgentIDs: zInChild ? [ 'c1', 'z' ] : [ 'c1' ] } ],
  ]);
  let agents = new Map([
    [ 'z', agent('z', true, 1) ],
    [ 'p1', agent('p1', false, 2) ],
    [ 'c1', agent('c1', false, 3) ],
  ]);
  return {
    sessions,
    getSession: (id) => sessions.get(id) || null,
    getAgent: (id) => agents.get(id) || null,
  };
}

function unaddressedUserFrame() {
  return { id: 'f1', sessionID: 'C', authorID: 'user', authorType: 'user', content: { text: 'hello' } };
}

test('tree resolver inherits the root coordinator at depth 1', () => {
  let { getSession, getAgent } = tree();
  let resolution = resolveSessionCoordinator({ sessionID: 'C', getSession, getAgent });

  assert.equal(resolution.coordinatorAgentID, 'z');
  assert.equal(resolution.source, 'inherited');
  assert.equal(resolution.ownerSessionID, 'P');
});

test('local coordinator resolution returns null for a worker-only session (no forced promotion)', () => {
  let { sessions, getAgent } = tree();
  let local = resolveLocalCoordinatorAgentID(
    sessions.get('C'),
    sessions.get('C').participantAgentIDs,
    getAgent,
  );
  assert.equal(local, null);
});

test('an inherited coordinator that is not a participant yields no route targets from resolveRouteTargets', () => {
  let { sessions, getSession, getAgent } = tree();
  let inherited = resolveSessionCoordinator({ sessionID: 'C', getSession, getAgent });
  let participants = sessions.get('C').participantAgentIDs;

  assert.equal(inherited.coordinatorAgentID, 'z');

  let targets = resolveRouteTargets({
    frame: unaddressedUserFrame(),
    participantAgentIDs: participants,
    coordinatorAgentID: inherited.coordinatorAgentID,
  });

  // The inherited coordinator cannot run in C; the router separately falls back
  // to the local participants so the message is not silently unrouted.
  assert.deepEqual(targets, []);
  assert.deepEqual(participants, [ 'c1' ]);
});

test('when the coordinator is also a participant, routing targets it', () => {
  let { sessions, getSession, getAgent } = tree({ zInChild: true });
  let inherited = resolveSessionCoordinator({ sessionID: 'C', getSession, getAgent });
  assert.equal(inherited.coordinatorAgentID, 'z');

  let targets = resolveRouteTargets({
    frame: unaddressedUserFrame(),
    participantAgentIDs: sessions.get('C').participantAgentIDs,
    coordinatorAgentID: inherited.coordinatorAgentID,
  });

  assert.deepEqual(targets, [ 'z' ]);
});

test('authority flows DOWN: Z may command C, c1 may not', () => {
  let { getSession, getAgent } = tree();

  let forRootCoordinator = hasCoordinatorAuthority({ agentID: 'z', targetSessionID: 'C', getSession, getAgent });
  assert.equal(forRootCoordinator.allowed, true);
  assert.equal(forRootCoordinator.reason, 'ancestor');

  let forLocalBot = hasCoordinatorAuthority({ agentID: 'c1', targetSessionID: 'C', getSession, getAgent });
  assert.equal(forLocalBot.allowed, false);
  assert.equal(forLocalBot.reason, 'not-coordinator');
});

test('forward routing and authority agree on the agent-level coordinator flag', () => {
  let { getSession, getAgent } = tree();

  // The forwardFrame gate admits coordinator-flagged agents only (agent-level).
  let gateAdmits = (agentID) => getAgent(agentID)?.isCoordinator === true;
  assert.equal(gateAdmits('z'), true);
  assert.equal(gateAdmits('c1'), false);

  let zAuthority = hasCoordinatorAuthority({ agentID: 'z', targetSessionID: 'C', getSession, getAgent });
  let c1Authority = hasCoordinatorAuthority({ agentID: 'c1', targetSessionID: 'C', getSession, getAgent });
  assert.equal(gateAdmits('z'), zAuthority.allowed);
  assert.equal(gateAdmits('c1'), c1Authority.allowed);
});

test('authority does not flow UP: a child coordinator cannot command its parent', () => {
  let sessions = new Map([
    [ 'P', { id: 'P', parentSessionID: null, participantAgentIDs: [ 'p1' ] } ],
    [ 'C', { id: 'C', parentSessionID: 'P', participantAgentIDs: [ 'c1' ] } ],
  ]);
  let agents = new Map([
    [ 'c1', agent('c1', true, 1) ],
    [ 'p1', agent('p1', false, 2) ],
  ]);
  let getSession = (id) => sessions.get(id) || null;
  let getAgent = (id) => agents.get(id) || null;

  let upward = hasCoordinatorAuthority({ agentID: 'c1', targetSessionID: 'P', getSession, getAgent });
  assert.equal(upward.allowed, false);
  assert.equal(upward.reason, 'not-coordinator');
});
