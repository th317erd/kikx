'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import * as coordinatorScope from '../../../src/core/agents/coordinator-scope.mjs';

const {
  hasCoordinatorAuthority,
  resolveSessionCoordinator,
} = coordinatorScope;

// Vision §3.1.2 (agent-level coordinator role): coordinator status is a
// character property (`isCoordinator`), so a coordinator-flagged agent is a
// coordinator everywhere it participates; a session resolves the highest-ranked
// coordinator-flagged participant, walking ancestors when none participates.
// There is no join override and no forced promotion.

function session(id, { parentSessionID = null, participants = [] } = {}) {
  return { id, parentSessionID, participantAgentIDs: participants.slice() };
}

function tree(sessions, agents = []) {
  let byID = new Map(sessions.map((entry) => [ entry.id, entry ]));
  let agentByID = new Map(agents.map((entry) => [ entry.id, entry ]));
  return {
    byID,
    getSession: (id) => byID.get(id) || null,
    getAgent: (id) => agentByID.get(id) || null,
  };
}

function agent(id, isCoordinator = false, createdAt = 1) {
  return { id, isCoordinator, enabled: true, createdAt };
}

test('no export can crown a joining bot: the join-override helper is gone', () => {
  assert.equal(
    Object.hasOwn(coordinatorScope, 'applyJoinCoordinatorOverride'),
    false,
    'applyJoinCoordinatorOverride must not exist: coordinator status is the agent flag, never a join side effect',
  );
});

test('the resolver still exposes the read path', () => {
  assert.equal(typeof resolveSessionCoordinator, 'function');
  assert.equal(typeof hasCoordinatorAuthority, 'function');
});

test('a coordinator-flagged joiner is a coordinator of the session it joins (agent-level role)', () => {
  // X is a coordinator character; adding X to C makes X a coordinator participant
  // of C regardless of which other sessions X coordinates. No write happens.
  let { getSession, getAgent } = tree(
    [
      session('X', { participants: [ 'X', 'q' ] }),
      session('C', { parentSessionID: 'X', participants: [ 'X', 'a' ] }),
    ],
    [ agent('X', true, 1), agent('q'), agent('a') ],
  );

  let resolved = resolveSessionCoordinator({ sessionID: 'C', getSession, getAgent });
  assert.equal(resolved.coordinatorAgentID, 'X');
  assert.equal(resolved.source, 'explicit');
  assert.equal(resolved.ownerSessionID, 'C');
  assert.equal(Object.hasOwn(getSession('C'), 'coordinatorAgentID'), false, 'resolution never writes the session');
  assert.equal(hasCoordinatorAuthority({ agentID: 'X', targetSessionID: 'C', getSession, getAgent }).allowed, true);
});

test('a coordinator from an unrelated branch, once invited into C, coordinates C', () => {
  let { getSession, getAgent } = tree(
    [
      session('U', { participants: [ 'X', 'u1' ] }),
      session('P', { participants: [ 'p1', 'p2' ] }),
      session('C', { parentSessionID: 'P', participants: [ 'X', 'a' ] }),
    ],
    [ agent('X', true, 1), agent('u1'), agent('p1'), agent('p2'), agent('a') ],
  );

  // X is a coordinator character; C's own participant list contains X, so C
  // resolves X (closest session wins over the worker-only parent P).
  let resolved = resolveSessionCoordinator({ sessionID: 'C', getSession, getAgent });
  assert.equal(resolved.coordinatorAgentID, 'X');
  assert.equal(resolved.source, 'explicit');

  // A worker from an unrelated branch gains nothing by joining.
  let workerJoin = tree(
    [
      session('C', { parentSessionID: 'P', participants: [ 'w', 'a' ] }),
      session('P', { participants: [ 'p1' ] }),
    ],
    [ agent('w'), agent('a'), agent('p1') ],
  );
  let workerResolution = resolveSessionCoordinator({
    sessionID: 'C',
    getSession: workerJoin.getSession,
    getAgent: workerJoin.getAgent,
  });
  assert.equal(workerResolution.coordinatorAgentID, null);
  assert.equal(workerResolution.source, 'none');
  assert.equal(
    hasCoordinatorAuthority({ agentID: 'w', targetSessionID: 'C', ...workerJoin }).allowed,
    false,
  );
});

test('the closest coordinator wins: a joining coordinator outranks an inherited ancestor', () => {
  let { getSession, getAgent } = tree(
    [
      session('U', { participants: [ 'X', 'u1' ] }),
      session('P', { participants: [ 'Z', 'p2' ] }),
      session('C', { parentSessionID: 'P', participants: [ 'X', 'a' ] }),
    ],
    [ agent('X', true, 1), agent('Z', true, 2), agent('u1'), agent('p2'), agent('a') ],
  );

  // C's own coordinator-flagged participant X resolves before ancestor Z.
  let resolved = resolveSessionCoordinator({ sessionID: 'C', getSession, getAgent });
  assert.equal(resolved.coordinatorAgentID, 'X');
  assert.equal(resolved.source, 'explicit');
  assert.equal(resolved.ownerSessionID, 'C');

  // Z still has authority over C as an ancestor coordinator participant of P.
  let zOnC = hasCoordinatorAuthority({ agentID: 'Z', targetSessionID: 'C', getSession, getAgent });
  assert.equal(zOnC.allowed, true);
  assert.equal(zOnC.reason, 'ancestor');
});

test('a session of pure non-coordinator bots is legal and resolves to no coordinator', () => {
  let { getSession, getAgent } = tree(
    [ session('C', { participants: [ 'a', 'b', 'c', 'd', 'e' ] }) ],
    [ agent('a'), agent('b'), agent('c'), agent('d'), agent('e') ],
  );

  let resolved = resolveSessionCoordinator({ sessionID: 'C', getSession, getAgent });
  assert.equal(resolved.source, 'none');
  assert.equal(resolved.coordinatorAgentID, null);
  assert.equal(Object.hasOwn(getSession('C'), 'coordinatorAgentID'), false);
});
