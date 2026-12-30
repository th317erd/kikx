'use strict';

// Owner Vision 2026-12-21 (§3.3): a subordinate's completed todo notifies the
// nearest coordinator automatically so its coordinator prompting can verify the
// work and push back when it is incomplete, undone, or untested.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildTodoCompleteNotice,
  notifyCoordinatorOfTodoComplete,
} from '../../../src/core/agents/todo-complete-notification.mjs';
import { COORDINATOR_DELEGATION_NUDGE_LINES } from '../../../src/core/plugins/agent-precepts.mjs';
import { AgentTodoStore } from '../../../src/core/agents/index.mjs';
import { TodoCompleteTool } from '../../../src/core/tools/index.mjs';

const ITEM = {
  id: 'todo_7',
  title: 'Fix the parser edge case',
  notes: 'Nested input breaks',
  definitionOfDone: 'Parser handles nested input',
  requiredProof: 'Focused spec green',
  proof: 'npm test -- parser: 12 pass / 0 fail',
};

function createClient() {
  return {
    files: new Map(),
    async putFile(path, body) { this.files.set(path, JSON.parse(JSON.stringify(body))); return { path }; },
    async getFile(path) {
      if (!this.files.has(path)) { let error = new Error('Not found'); error.status = 404; throw error; }
      return JSON.parse(JSON.stringify(this.files.get(path)));
    },
    async deleteFile(path) { this.files.delete(path); },
    async listDirectory() { return { items: [] }; },
  };
}

function createFixture({ sessions, agents }) {
  let sessionMap = new Map(sessions.map((entry) => [ entry.id, entry ]));
  let agentMap = new Map(agents.map((entry) => [ entry.id, entry ]));
  let frames = [];
  let agentManager = {
    async getAgent(id) { return agentMap.get(id) || null; },
    async resolveAgent(ref) { return agentMap.get(ref) || null; },
  };
  let runtime = {
    services: { agentManager },
    getSession(id) { return sessionMap.get(id) || null; },
    async ensureSessionEntry(id) {
      return {
        session: sessionMap.get(id) || null,
        frameEngine: { merge(list) { frames.push(...list); return list; } },
      };
    },
    nextClockStamp() { return { at: 1000, clock: 'clock_1' }; },
    idGenerator() { return 'notice_frame_1'; },
    clock: () => 1000,
    frameStore: { async flush() {} },
    syncSessionManifestFromEngine() {},
  };
  return { sessionMap, agentMap, agentManager, runtime, frames };
}

test('the notice names the item, its definition of done, required and recorded proof, and the verification/push-back duty', () => {
  let text = buildTodoCompleteNotice({ agentID: 'agent_w', sessionID: 'child', item: ITEM });
  assert.match(text, /Bot agent_w in session child completed TODO item "Fix the parser edge case" \(id: todo_7\)/);
  assert.match(text, /Notes: Nested input breaks/);
  assert.match(text, /Definition of done: Parser handles nested input/);
  assert.match(text, /Required proof: Focused spec green/);
  assert.match(text, /Recorded proof: npm test -- parser: 12 pass \/ 0 fail/);
  assert.match(text, /Coordinator validation required/);
  assert.match(text, /incomplete, undone, or untested/);
  assert.match(text, /push back/i);
  assert.match(text, /do not accept the claim without proof/);
});

test('the coordinator nudge carries the verification and push-back duty', () => {
  let nudge = COORDINATOR_DELEGATION_NUDGE_LINES.join('\n');
  assert.match(nudge, /completed TODO item/i);
  assert.match(nudge, /verify the\s+work yourself with evidence/);
  assert.match(nudge, /push back/i);
  assert.match(nudge, /never accept a claim without proof/);
});

test('notifyCoordinatorOfTodoComplete posts to the nearest ancestor coordinator in its session', async () => {
  let { runtime, agentManager, agentMap, sessionMap } = createFixture({
    sessions: [
      { id: 'child', parentSessionID: 'root', participantAgentIDs: [ 'agent_w' ] },
      { id: 'root', participantAgentIDs: [ 'agent_c' ] },
    ],
    agents: [
      { id: 'agent_w', isCoordinator: false, enabled: true, createdAt: 2 },
      { id: 'agent_c', isCoordinator: true, enabled: true, createdAt: 1 },
    ],
  });
  let posts = [];
  let result = await notifyCoordinatorOfTodoComplete({
    context: { agent: agentMap.get('agent_w'), services: { frameRuntime: runtime, agentManager } },
    agentID: 'agent_w',
    session: sessionMap.get('child'),
    runtime,
    agentManager,
    item: ITEM,
    postMessage: async (input) => { posts.push(input); return { frame: { id: 'notice_1' } }; },
  });

  assert.equal(result.posted, true);
  assert.equal(result.coordinatorAgentID, 'agent_c');
  assert.equal(result.coordinatorSessionID, 'root');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].sessionID, 'root');
  assert.equal(posts[0].targetAgentID, 'agent_c');
  assert.equal(posts[0].sourceSessionID, 'child');
  assert.match(posts[0].text, /completed TODO item "Fix the parser edge case"/);
});

test('a same-session coordinator is notified in that session; a coordinator completing its own todo notifies nobody', async () => {
  let { runtime, agentManager, agentMap, sessionMap } = createFixture({
    sessions: [ { id: 'root', participantAgentIDs: [ 'agent_c', 'agent_w' ] } ],
    agents: [
      { id: 'agent_w', isCoordinator: false, enabled: true, createdAt: 2 },
      { id: 'agent_c', isCoordinator: true, enabled: true, createdAt: 1 },
    ],
  });
  let posts = [];
  let posted = await notifyCoordinatorOfTodoComplete({
    context: { agent: agentMap.get('agent_w') },
    agentID: 'agent_w',
    session: sessionMap.get('root'),
    runtime,
    agentManager,
    item: ITEM,
    postMessage: async (input) => { posts.push(input); return { frame: { id: 'f' } }; },
  });
  assert.equal(posted.posted, true);
  assert.equal(posted.coordinatorAgentID, 'agent_c');
  assert.equal(posted.coordinatorSessionID, 'root');

  let selfResult = await notifyCoordinatorOfTodoComplete({
    context: { agent: agentMap.get('agent_c') },
    agentID: 'agent_c',
    session: sessionMap.get('root'),
    runtime,
    agentManager,
    item: ITEM,
    postMessage: async (input) => { posts.push(input); return { frame: { id: 'f' } }; },
  });
  assert.equal(selfResult.posted, false);
  assert.equal(selfResult.reason, 'no-coordinator');
  assert.equal(posts.length, 1);
});

test('no coordinator above => nothing posted', async () => {
  let { runtime, agentManager, sessionMap } = createFixture({
    sessions: [ { id: 'root', participantAgentIDs: [ 'agent_w' ] } ],
    agents: [ { id: 'agent_w', isCoordinator: false, enabled: true, createdAt: 2 } ],
  });
  let posts = [];
  let result = await notifyCoordinatorOfTodoComplete({
    context: { agent: { id: 'agent_w' } },
    agentID: 'agent_w',
    session: sessionMap.get('root'),
    runtime,
    agentManager,
    item: ITEM,
    postMessage: async (input) => { posts.push(input); return { frame: { id: 'f' } }; },
  });
  assert.equal(result.posted, false);
  assert.equal(result.reason, 'no-coordinator');
  assert.equal(posts.length, 0);
});

test('completing a todo posts the coordinator notice frame; a notice failure never fails the completion', async () => {
  let sessions = new Map([
    [ 'root', { id: 'root', parentSessionID: null, participantAgentIDs: [ 'agent_c', 'agent_w' ] } ],
  ]);
  let agents = new Map([
    [ 'agent_c', { id: 'agent_c', name: 'Coord', isCoordinator: true, enabled: true, createdAt: 1, behaviorScript: '' } ],
    [ 'agent_w', {
      id: 'agent_w',
      name: 'Worker',
      isCoordinator: false,
      enabled: true,
      createdAt: 2,
      behaviorScript: 'SCRIPT w\n\nphase 1_p { >>>x<<< branch { "go" -> goto 1_p } }\nEND\n',
      behaviorScriptIR: { version: 1, phases: [ { id: '1_p' }, { id: '2_p' } ] },
      behaviorScriptPC: { phase: '1_p', lap: 1 },
    } ],
  ]);
  let agentManager = {
    async getAgent(id) { return agents.get(id) || null; },
    async resolveAgent(ref) { return agents.get(ref) || null; },
    async advanceAgentScriptPC() { return { phase: '2_p', lap: 1 }; },
  };
  let frames = [];
  let runtime = {
    services: { agentManager },
    getSession(id) { return sessions.get(id) || null; },
    async ensureSessionEntry(id) {
      return {
        session: sessions.get(id) || null,
        frameEngine: { merge(list) { frames.push(...list); return list; } },
      };
    },
    nextClockStamp() { return { at: 1000, clock: 'clock_1' }; },
    idGenerator() { return 'notice_frame_1'; },
    clock: () => 1000,
    frameStore: { async flush() {} },
    syncSessionManifestFromEngine() {},
  };
  let nextTodo = 0;
  let store = new AgentTodoStore({ aeordb: createClient(), clock: () => 1000, idGenerator: () => `todo_${++nextTodo}` });
  await store.addItem('agent_w', 'root', {
    title: 'Fix parser',
    notes: 'edge',
    definitionOfDone: 'ok',
    requiredProof: 'spec green',
    focus: true,
  });
  let context = {
    agent: agents.get('agent_w'),
    session: sessions.get('root'),
    agentTodoStore: store,
    agentManager,
    frameRuntime: runtime,
    frameId: 'frame_x',
    frame: { id: 'frame_x' },
    services: { agentTodoStore: store, agentManager, frameRuntime: runtime },
  };
  let result = await new TodoCompleteTool(context).execute({
    id: 'todo_1',
    proof: 'spec: 5/5 pass',
  });
  assert.equal(result.items[0].status, 'complete');

  let notice = frames.find((frame) => frame.type === 'AgentMessage' && String(frame.content?.text || '').includes('completed TODO item'));
  assert.ok(notice, 'a coordinator notice frame was posted');
  assert.equal(notice.targetAgentID, 'agent_c');
  assert.equal(notice.authorID, 'agent_w');
  assert.match(notice.content.text, /completed TODO item "Fix parser" \(id: todo_1\)/);
  assert.match(notice.content.text, /Definition of done: ok/);
  assert.match(notice.content.text, /Recorded proof: spec: 5\/5 pass/);
  assert.match(notice.content.text, /Coordinator validation required/);

  // Failure of the notice path must not fail the completion itself.
  await store.addItem('agent_w', 'root', { title: 'Second', requiredProof: '', focus: true });
  let failingContext = { ...context, frameRuntime: { ...runtime, ensureSessionEntry: async () => { throw new Error('store offline'); } } };
  let second = await new TodoCompleteTool(failingContext).execute({ id: 'todo_2' });
  assert.equal(second.items.find((item) => item.id === 'todo_2').status, 'complete');
});
