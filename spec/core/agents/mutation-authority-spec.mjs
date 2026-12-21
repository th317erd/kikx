'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  assertAgentMutationAllowed,
  checkAgentMutationAllowed,
  checkAgentMutationAllowedForSession,
} from '../../../src/core/agents/mutation-authority.mjs';

// Vision §3.1.2: coordinator is an agent-level flag; authority flows down the
// session tree from a coordinator-flagged participant of the session (or an
// ancestor).
function buildTree() {
  let S1 = { id: 'S1', participantAgentIDs: [ 'boss' ] };
  let S2 = { id: 'S2', parentSessionID: 'S1', participantAgentIDs: [ 'mid', 'w1' ] };
  let S3 = { id: 'S3', parentSessionID: 'S2', participantAgentIDs: [ 'w2' ] };
  let map = new Map([ [ 'S1', S1 ], [ 'S2', S2 ], [ 'S3', S3 ] ]);
  let agents = new Map([
    [ 'boss', { id: 'boss', isCoordinator: true, enabled: true, createdAt: 1 } ],
    [ 'mid', { id: 'mid', isCoordinator: true, enabled: true, createdAt: 2 } ],
    [ 'w1', { id: 'w1', isCoordinator: false, enabled: true, createdAt: 3 } ],
    [ 'w2', { id: 'w2', isCoordinator: false, enabled: true, createdAt: 4 } ],
  ]);
  return {
    map,
    getSession: (id) => map.get(id) || null,
    getAgent: (id) => agents.get(id) || null,
  };
}

test('self-mutation is always allowed', () => {
  let { getSession, getAgent } = buildTree();
  let result = checkAgentMutationAllowed({
    actorAgentID: 'w1',
    targetAgentID: 'w1',
    currentSessionID: 'S2',
    getSession,
    getAgent,
  });
  assert.equal(result.allowed, true);
  assert.equal(result.reason, 'self');
});

test('coordinator mutates its in-session workers', () => {
  let { getSession, getAgent } = buildTree();
  let result = checkAgentMutationAllowed({
    actorAgentID: 'mid',
    targetAgentID: 'w1',
    currentSessionID: 'S2',
    getSession,
    getAgent,
  });
  assert.equal(result.allowed, true);
  assert.equal(result.reason, 'coordinator-descendant');
});

test('coordinator mutates workers in descendant sessions', () => {
  let { getSession, getAgent } = buildTree();
  let result = checkAgentMutationAllowed({
    actorAgentID: 'mid',
    targetAgentID: 'w2',
    currentSessionID: 'S3',
    getSession,
    getAgent,
  });
  assert.equal(result.allowed, true);
});

test('a worker may not mutate its coordinator', () => {
  let { getSession, getAgent } = buildTree();
  let result = checkAgentMutationAllowed({
    actorAgentID: 'w1',
    targetAgentID: 'mid',
    currentSessionID: 'S2',
    getSession,
    getAgent,
  });
  assert.equal(result.allowed, false);
  assert.equal(result.reason, 'not-coordinator');
});

test('a coordinator may not mutate anything upstream', () => {
  let { map, getSession, getAgent } = buildTree();
  let S2WithBoss = { ...map.get('S2'), participantAgentIDs: [ 'mid', 'w1', 'boss' ] };
  map.set('S2', S2WithBoss);
  let result = checkAgentMutationAllowed({
    actorAgentID: 'mid',
    targetAgentID: 'boss',
    currentSessionID: 'S2',
    getSession,
    getAgent,
  });
  assert.equal(result.allowed, false);
  assert.equal(result.reason, 'upstream-coordinator');
});

test('a root coordinator may mutate a lower coordinator', () => {
  let { getSession, getAgent } = buildTree();
  let result = checkAgentMutationAllowed({
    actorAgentID: 'boss',
    targetAgentID: 'mid',
    currentSessionID: 'S2',
    getSession,
    getAgent,
  });
  assert.equal(result.allowed, true);
  assert.equal(result.reason, 'coordinator-descendant');
});

test('non-participants of the current session are refused', () => {
  let { getSession, getAgent } = buildTree();
  let result = checkAgentMutationAllowed({
    actorAgentID: 'mid',
    targetAgentID: 'boss',
    currentSessionID: 'S2',
    getSession,
    getAgent,
  });
  assert.equal(result.allowed, false);
  assert.equal(result.reason, 'not-in-session');
});

test('missing agents and sessions are refused', () => {
  let { getSession, getAgent } = buildTree();
  assert.equal(checkAgentMutationAllowed({ actorAgentID: '', targetAgentID: 'w1', currentSessionID: 'S2', getSession, getAgent }).allowed, false);
  assert.equal(checkAgentMutationAllowed({ actorAgentID: 'mid', targetAgentID: '', currentSessionID: 'S2', getSession, getAgent }).allowed, false);
  assert.equal(checkAgentMutationAllowed({ actorAgentID: 'mid', targetAgentID: 'w1', currentSessionID: '', getSession, getAgent }).reason, 'missing-session');
  assert.equal(checkAgentMutationAllowed({ actorAgentID: 'mid', targetAgentID: 'w1', currentSessionID: 'S404', getSession, getAgent }).reason, 'not-coordinator');
});

test('assertAgentMutationAllowed throws a refusal naming both agents', () => {
  let { getSession, getAgent } = buildTree();
  assert.throws(
    () => assertAgentMutationAllowed({
      actorAgentID: 'w1',
      targetAgentID: 'mid',
      currentSessionID: 'S2',
      getSession,
      getAgent,
    }),
    /w1 may not modify mid/,
  );
  assert.ok(assertAgentMutationAllowed({
    actorAgentID: 'w1',
    targetAgentID: 'w1',
    currentSessionID: 'S2',
    getSession,
  }).allowed);
});

test('session wrapper fails closed without runtime or session', async () => {
  assert.equal(
    (await checkAgentMutationAllowedForSession({ actorAgentID: 'a', targetAgentID: 'b' })).reason,
    'missing-session',
  );
  assert.equal(
    (await checkAgentMutationAllowedForSession({
      actorAgentID: 'a',
      targetAgentID: 'b',
      session: { id: 'S1' },
      runtime: null,
    })).reason,
    'missing-session',
  );
});
