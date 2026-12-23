'use strict';

// Owner report 2026-12-22 (umbrafox session, MiMo sub-agent):
// Zav created the MiMo agent with model "MiMo" (not an Ollama tag); MiMo died
// on its first turn with `Ollama HTTP 404: {"error":"model 'MiMo' not found"}`.
// The error was recorded as an AgentMessage only — the agent that created and
// dispatched the sub-agent was never notified or woken, so it could not correct
// the config and carry on. These tests pin the notice text and the target
// resolution (creator/author first, nearest coordinator fallback).

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildAgentErrorNotice,
  notifyParentOfAgentError,
  resolveAgentErrorNoticeTarget,
} from '../../../src/core/agents/end-turn-notification.mjs';

function runtimeFor(sessions = [], agents = []) {
  let sessionsByID = new Map(sessions.map((session) => [ session.id, session ]));
  let agentsByID = new Map(agents.map((agent) => [ agent.id, agent ]));
  let runtime = {
    services: {
      agentManager: {
        async getAgent(agentID) { return agentsByID.get(agentID) || null; },
      },
    },
    async ensureSessionEntry(id) { return { session: sessionsByID.get(id) || null }; },
    getSession(id) { return sessionsByID.get(id) || null; },
  };
  return runtime;
}

test('the error notice carries the failing bot, session, exact error payload and the correction duty', () => {
  let text = buildAgentErrorNotice({
    agentID: '74408230',
    agentName: 'MiMo',
    sessionID: '367d7dfc',
    errorMessage: 'Ollama HTTP 404: {"error":"model \'MiMo\' not found"}',
    reason: 'agent-error',
  });

  assert.match(text, /Bot MiMo \(74408230\) in session 367d7dfc FAILED before finishing its turn/);
  assert.match(text, /Error: Ollama HTTP 404: \{"error":"model 'MiMo' not found"\}/);
  assert.match(text, /Exit reason: agent-error/);
  assert.match(text, /You are the agent that tried to use this sub-agent/);
  assert.match(text, /correct the cause \(for example the model name or provider configuration\)/);
  assert.match(text, /re-dispatch the assignment or carry on with the work/);
  assert.match(text, /Do not wait for a completion notice — this failure is the notice/);
});

test('the creator/author is woken in the child session where they participate with the sub-agent failure', async () => {
  let sessions = [
    {
      id: 'child',
      parentSessionID: 'parent',
      createdByAgentID: 'zav',
      participantAgentIDs: [ 'zav', 'mimo' ],
    },
    {
      id: 'parent',
      parentSessionID: null,
      participantAgentIDs: [ 'zav' ],
    },
  ];
  let agents = [
    { id: 'zav', name: 'Zav', isCoordinator: true, enabled: true, createdAt: 1 },
    { id: 'mimo', name: 'MiMo', isCoordinator: false, enabled: true, createdAt: 2 },
  ];
  let posts = [];
  let result = await notifyParentOfAgentError({
    context: {
      agent: { id: 'mimo', name: 'MiMo' },
      session: sessions[0],
      frame: { id: 'assign-frame', authorType: 'agent', authorID: 'zav' },
      services: { frameRuntime: runtimeFor(sessions, agents) },
    },
    agentID: 'mimo',
    agentName: 'MiMo',
    sessionID: 'child',
    errorMessage: 'Ollama HTTP 404: {"error":"model \'MiMo\' not found"}',
    postMessage: async (input) => {
      posts.push(input);
      return { frame: { id: 'notice-frame' } };
    },
  });

  assert.equal(result.posted, true);
  assert.equal(result.targetAgentID, 'zav');
  assert.equal(result.targetSessionID, 'child', 'the creator participates in the child; waking them in the parent would continue child work there');
  assert.equal(result.via, 'author');
  assert.equal(result.frameID, 'notice-frame');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].sessionID, 'child');
  assert.equal(posts[0].targetAgentID, 'zav');
  assert.equal(posts[0].sourceSessionID, 'child');
  assert.equal(posts[0].sourceFrameID, 'assign-frame');
  assert.equal(posts[0].context.agent.id, 'mimo', 'notice is posted as the failing bot');
  assert.equal(posts[0].context.agent.name, 'MiMo');
  assert.match(posts[0].text, /Ollama HTTP 404: \{"error":"model 'MiMo' not found"\}/);
  assert.match(posts[0].text, /Do not wait for a completion notice/);
});

test('the session creator is woken when the triggering frame is a user message', async () => {
  let sessions = [
    {
      id: 'child',
      parentSessionID: 'parent',
      createdByAgentID: 'zav',
      participantAgentIDs: [ 'zav', 'mimo' ],
    },
    { id: 'parent', parentSessionID: null, participantAgentIDs: [ 'zav' ] },
  ];
  let agents = [
    { id: 'zav', name: 'Zav', isCoordinator: true, enabled: true, createdAt: 1 },
    { id: 'mimo', name: 'MiMo', isCoordinator: false, enabled: true, createdAt: 2 },
  ];
  let posts = [];
  let result = await notifyParentOfAgentError({
    context: {
      agent: { id: 'mimo', name: 'MiMo' },
      session: sessions[0],
      frame: { id: 'user-frame', authorType: 'user', authorID: 'wyatt' },
      services: { frameRuntime: runtimeFor(sessions, agents) },
    },
    agentID: 'mimo',
    agentName: 'MiMo',
    sessionID: 'child',
    errorMessage: 'provider exploded',
    postMessage: async (input) => {
      posts.push(input);
      return { frame: { id: 'notice-frame' } };
    },
  });

  assert.equal(result.posted, true);
  assert.equal(result.targetAgentID, 'zav');
  assert.equal(result.targetSessionID, 'child');
  assert.equal(result.via, 'creator');
});

test('without a creator the nearest non-self coordinator is notified in their own session', async () => {
  let sessions = [
    { id: 'child', parentSessionID: 'parent', participantAgentIDs: [ 'worker', 'coord' ] },
    { id: 'parent', parentSessionID: null, participantAgentIDs: [ 'coord' ] },
  ];
  let agents = [
    { id: 'coord', name: 'Coord', isCoordinator: true, enabled: true, createdAt: 1 },
    { id: 'worker', name: 'Worker', isCoordinator: false, enabled: true, createdAt: 2 },
  ];
  let runtime = runtimeFor(sessions, agents);
  let target = await resolveAgentErrorNoticeTarget({
    context: {
      agent: { id: 'worker' },
      session: sessions[0],
      frame: { id: 'f', authorType: 'user', authorID: 'wyatt' },
    },
    agentID: 'worker',
    sessionID: 'child',
    runtime,
  });

  assert.equal(target.targetAgentID, 'coord');
  assert.equal(target.targetSessionID, 'child');
  assert.equal(target.via, 'coordinator');
});

test('a creator who only participates in the parent is woken in the parent session', async () => {
  let sessions = [
    {
      id: 'child',
      parentSessionID: 'parent',
      createdByAgentID: 'zav',
      participantAgentIDs: [ 'mimo' ],
    },
    { id: 'parent', parentSessionID: null, participantAgentIDs: [ 'zav' ] },
  ];
  let agents = [
    { id: 'zav', name: 'Zav', isCoordinator: true, enabled: true, createdAt: 1 },
    { id: 'mimo', name: 'MiMo', isCoordinator: false, enabled: true, createdAt: 2 },
  ];
  let target = await resolveAgentErrorNoticeTarget({
    context: {
      agent: { id: 'mimo' },
      session: sessions[0],
      frame: { id: 'assign-frame', authorType: 'agent', authorID: 'zav' },
    },
    agentID: 'mimo',
    sessionID: 'child',
    runtime: runtimeFor(sessions, agents),
  });

  assert.equal(target.targetAgentID, 'zav');
  assert.equal(target.targetSessionID, 'parent');
  assert.equal(target.via, 'author');
});

test('a coordinator who only participates in the parent is notified in the parent session', async () => {
  let sessions = [
    { id: 'child', parentSessionID: 'parent', participantAgentIDs: [ 'worker' ] },
    { id: 'parent', parentSessionID: null, participantAgentIDs: [ 'coord' ] },
  ];
  let agents = [
    { id: 'coord', name: 'Coord', isCoordinator: true, enabled: true, createdAt: 1 },
    { id: 'worker', name: 'Worker', isCoordinator: false, enabled: true, createdAt: 2 },
  ];
  let target = await resolveAgentErrorNoticeTarget({
    context: {
      agent: { id: 'worker' },
      session: sessions[0],
      frame: { id: 'f', authorType: 'user', authorID: 'wyatt' },
    },
    agentID: 'worker',
    sessionID: 'child',
    runtime: runtimeFor(sessions, agents),
  });

  assert.equal(target.targetAgentID, 'coord');
  assert.equal(target.targetSessionID, 'parent');
  assert.equal(target.via, 'coordinator');
});

test('an erroring agent is never notified about itself; no parent/coordinator means no notice', async () => {
  let sessions = [
    { id: 'solo', parentSessionID: null, participantAgentIDs: [ 'solo-coord' ] },
  ];
  let agents = [
    { id: 'solo-coord', name: 'Solo', isCoordinator: true, enabled: true, createdAt: 1 },
  ];
  let posts = [];
  let result = await notifyParentOfAgentError({
    context: {
      agent: { id: 'solo-coord', name: 'Solo' },
      session: sessions[0],
      frame: { id: 'f', authorType: 'agent', authorID: 'solo-coord' },
      services: { frameRuntime: runtimeFor(sessions, agents) },
    },
    agentID: 'solo-coord',
    agentName: 'Solo',
    sessionID: 'solo',
    errorMessage: 'provider exploded',
    postMessage: async (input) => {
      posts.push(input);
      return { frame: { id: 'n' } };
    },
  });

  assert.equal(result.posted, false);
  assert.equal(result.reason, 'no-parent');
  assert.equal(posts.length, 0);
});
