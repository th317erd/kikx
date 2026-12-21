'use strict';

// Vision property 6: "Pressing [the brain STOP] stops *that* agent and no one
// else. Stopping the **coordinator** stops every other agent automatically,
// because the coordinator is where the team's next step is decided."
//
// These tests pin the blast radius, because blast radius is the whole property.
// A STOP that hits one mind too many is not a smaller bug than a STOP that hits
// none -- it is the failure the asymmetry in the Vision exists to prevent.
//
// Two defects are pinned as negative controls:
//
//   1. An unresolvable target fell through to `participantAgentIDs`, so a
//      mistyped agent name suspended EVERY agent. The tests below fail against
//      that code because they assert nothing at all was suspended.
//   2. A targeted stop on the coordinator did not cascade, leaving the team
//      spending against a plan nobody could direct.
//
// The fake runtime below is deliberately dumb: it records the arguments it is
// called with. The assertions are about which agents were named, so the real
// question is what the function decided to pass -- not what a smarter fake would
// have inferred.

import test from 'node:test';
import assert from 'node:assert/strict';

import { suspendSessionAgents } from '../../../src/core/agents/agent-cancellation.mjs';

const SESSION_ID = 'session_1';
const COORDINATOR_ID = 'agent_coordinator';

function buildRuntime({ participants = [ COORDINATOR_ID, 'agent_a', 'agent_b' ], coordinatorAgentID = COORDINATOR_ID } = {}) {
  let calls = {
    suspendAgent: [],
    suspendSession: [],
    cancelAgentRuns: [],
    persistSessionSuspension: 0,
    notices: [],
  };

  let session = { id: SESSION_ID, participantAgentIDs: participants };

  let runtime = {
    calls,
    services: {
      agentManager: {
        async getAgent(agentID) {
          return { id: agentID, isCoordinator: agentID === coordinatorAgentID, enabled: true, createdAt: 1 };
        },
      },
    },
    requireSessionEntry() {
      return {
        session,
        frameEngine: {
          idGenerator: () => 'frame_notice',
          merge(frames) { calls.notices.push(...frames); },
        },
      };
    },
    suspendAgent(sessionID, agentID) { calls.suspendAgent.push({ sessionID, agentID }); },
    suspendSession(sessionID, options) { calls.suspendSession.push({ sessionID, options }); },
    cancelAgentRuns(sessionID, target) {
      calls.cancelAgentRuns.push({ sessionID, target });
      // Mirror the real contract: a null target means "every agent in this
      // session"; a named target means only that agent.
      if (target)
        return [ target ];
      return participants.filter((agentID) => agentID !== COORDINATOR_ID);
    },
    async persistSessionSuspension() { calls.persistSessionSuspension += 1; },
    frameStore: { async flush() {} },
  };

  return runtime;
}

// Resolves only the ids it knows, and returns a null agent for anything else --
// exactly what the real agent manager does when a name does not match.
function buildAgentManager(known = { 'agent_a': 'agent_a', 'agent_b': 'agent_b', 'Zav': COORDINATOR_ID }) {
  return {
    async getAgent(agentID) {
      return { id: agentID, isCoordinator: agentID === COORDINATOR_ID, enabled: true, createdAt: 1 };
    },
    async resolveAgent(reference) {
      let id = known[reference];
      return id ? { id, name: reference } : null;
    },
  };
}

test('an untargeted stop suspends every participant in the session', async () => {
  let frameRuntime = buildRuntime();

  let result = await suspendSessionAgents({
    sessionID: SESSION_ID,
    frameRuntime,
    agentManager: buildAgentManager(),
  });

  assert.deepEqual(
    result.suspendedAgentIDs,
    [ COORDINATOR_ID, 'agent_a', 'agent_b' ],
    'the untargeted stop is the team stop and must name the whole team',
  );
  assert.equal(result.cascaded, false, 'an untargeted stop is not a cascade; it is the base case');
});

test('a targeted stop on a specialist suspends that agent and no one else', async () => {
  let frameRuntime = buildRuntime();

  let result = await suspendSessionAgents({
    sessionID: SESSION_ID,
    target: 'agent_a',
    frameRuntime,
    agentManager: buildAgentManager(),
  });

  assert.deepEqual(result.suspendedAgentIDs, [ 'agent_a' ],
    'stopping a specialist must not touch its teammates -- this is the scalpel');
  assert.equal(result.cascaded, false, 'stopping a specialist is not a cascade');
  assert.deepEqual(frameRuntime.calls.suspendAgent, [ { sessionID: SESSION_ID, agentID: 'agent_a' } ],
    'per-agent suspension is what actually gates a later tool call');
  assert.deepEqual(frameRuntime.calls.cancelAgentRuns, [ { sessionID: SESSION_ID, target: 'agent_a' } ],
    'only the named agent run is cancelled');
});

test('a targeted stop on the coordinator cascades to the whole session', async () => {
  let frameRuntime = buildRuntime();

  let result = await suspendSessionAgents({
    sessionID: SESSION_ID,
    target: 'Zav',
    frameRuntime,
    agentManager: buildAgentManager(),
  });

  assert.equal(result.targetAgentID, COORDINATOR_ID, 'the target resolved to the coordinator');
  assert.equal(result.cascaded, true, 'stopping the decider is stopping the team');
  assert.deepEqual(result.suspendedAgentIDs, [ COORDINATOR_ID, 'agent_a', 'agent_b' ],
    'every agent in the session is suspended with the coordinator');

  let suspended = frameRuntime.calls.suspendAgent.map((call) => call.agentID).sort();
  assert.deepEqual(suspended, [ COORDINATOR_ID, 'agent_a', 'agent_b' ].sort(),
    'the cascade must gate each agent individually, not just flip a session flag');
});

test('a cascade cancels every frozen mind, not just the one that was clicked', async () => {
  let frameRuntime = buildRuntime();

  let result = await suspendSessionAgents({
    sessionID: SESSION_ID,
    target: 'Zav',
    frameRuntime,
    agentManager: buildAgentManager(),
  });

  assert.deepEqual(frameRuntime.calls.cancelAgentRuns, [ { sessionID: SESSION_ID, target: null } ],
    'a cascade must use the session-wide cancel form; cancelling only the coordinator leaves the team live');
  assert.deepEqual(result.cancelledAgentIDs.sort(), [ 'agent_a', 'agent_b' ].sort(),
    'the reported cancellations are the teammates, because the fake runtime never returns the coordinator');
});

test('an unresolvable target stops nothing rather than widening to the team', async () => {
  let frameRuntime = buildRuntime();

  await assert.rejects(
    () => suspendSessionAgents({
      sessionID: SESSION_ID,
      target: 'someone-who-does-not-exist',
      frameRuntime,
      agentManager: buildAgentManager(),
    }),
    (error) => {
      assert.equal(error.status, 404, 'the client must be able to tell "no such mind" apart from a bad request');
      assert.equal(error.code, 'AGENT_NOT_FOUND');
      assert.match(error.message, /someone-who-does-not-exist/, 'the failing name is reported, not swallowed');
      return true;
    },
  );

  // The negative control. Against the previous code these three assertions fail:
  // the unresolved name fell through to the participant list and suspended all.
  assert.deepEqual(frameRuntime.calls.suspendSession, [], 'nothing was suspended');
  assert.deepEqual(frameRuntime.calls.suspendAgent, [], 'no agent was gated');
  assert.deepEqual(frameRuntime.calls.cancelAgentRuns, [], 'no run was cancelled');
});

test('the cascade notice names the coordinator and says the team was suspended', async () => {
  let frameRuntime = buildRuntime();

  await suspendSessionAgents({
    sessionID: SESSION_ID,
    target: 'Zav',
    frameRuntime,
    agentManager: buildAgentManager(),
  });

  let notices = frameRuntime.calls.notices;
  assert.equal(notices.length, 1, 'exactly one suspension notice is written');
  let notice = notices[0];
  assert.equal(notice.content.kind, 'session-suspend');
  assert.equal(notice.content.cascaded, true);
  assert.equal(notice.content.targetAgentID, COORDINATOR_ID);
  assert.match(notice.content.text, /every other agent in this session was suspended/,
    'the transcript must say the team went down, otherwise the blast radius is invisible afterwards');
});

test('a specialist notice does not claim the team was stopped', async () => {
  let frameRuntime = buildRuntime();

  await suspendSessionAgents({
    sessionID: SESSION_ID,
    target: 'agent_b',
    frameRuntime,
    agentManager: buildAgentManager(),
  });

  let notice = frameRuntime.calls.notices[0];
  assert.equal(notice.content.cascaded, false);
  assert.doesNotMatch(notice.content.text, /every other agent in this session was suspended/,
    'a scalpel stop must not be recorded as a circuit breaker');
});
