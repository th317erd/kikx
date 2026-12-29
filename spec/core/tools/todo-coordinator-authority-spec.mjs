'use strict';

// Owner Vision 2026-12-21 (§3.3): todo tools gain an optional target-agent
// parameter guarded by the same mutation authority as script-set/next-step —
// self, or a coordinator over descendants. A coordinator can read and manage
// subordinate todo lists; workers cannot touch anyone else's.

import assert from 'node:assert/strict';
import test from 'node:test';

import { AgentTodoStore } from '../../../src/core/agents/index.mjs';
import {
  TodoAddTool,
  TodoCompleteTool,
  TodoFocusSetTool,
  TodoGetTool,
} from '../../../src/core/tools/index.mjs';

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

function setup() {
  let next = 0;
  let store = new AgentTodoStore({
    aeordb: createClient(),
    clock: () => 1000,
    idGenerator: () => `todo_${++next}`,
  });
  let sessions = new Map([
    [ 'root', { id: 'root', parentSessionID: null, participantAgentIDs: [ 'coord', 'worker1' ] } ],
    [ 'child', { id: 'child', parentSessionID: 'root', participantAgentIDs: [ 'worker1' ] } ],
  ]);
  let agents = new Map([
    [ 'coord', { id: 'coord', name: 'Coordinator', isCoordinator: true, enabled: true, createdAt: 1, behaviorScript: '' } ],
    [ 'worker1', { id: 'worker1', name: 'Worker One', isCoordinator: false, enabled: true, createdAt: 2, behaviorScript: '' } ],
    [ 'outsider', { id: 'outsider', name: 'Outsider', isCoordinator: true, enabled: true, createdAt: 3, behaviorScript: '' } ],
  ]);
  let agentManager = {
    async getAgent(idOrName) {
      return agents.get(idOrName) || [ ...agents.values() ].find((agent) => agent.name === idOrName) || null;
    },
    async resolveAgent(ref) {
      return agents.get(ref) || [ ...agents.values() ].find((agent) => agent.name === ref) || null;
    },
  };
  let runtime = {
    services: { agentManager },
    getSession(id) { return sessions.get(id) || null; },
    async ensureSessionEntry(id) { return { session: sessions.get(id) || null }; },
  };
  let contextFor = (agent, sessionID = 'root') => ({
    agent,
    session: sessions.get(sessionID),
    agentTodoStore: store,
    agentManager,
    frameRuntime: runtime,
    services: { agentTodoStore: store, agentManager, frameRuntime: runtime },
  });
  return { store, agents, contextFor };
}

test('a coordinator can read and manage a descendant agent todo list via the agent parameter', async () => {
  let { store, contextFor } = setup();
  let coord = contextFor(agentsGet('coord', contextFor));
  await store.addItem('worker1', 'root', { title: 'Worker task', owner: 'worker1' });

  let get = await new TodoGetTool(contextFor({ id: 'coord' })).execute({ agent: 'Worker One' });
  assert.equal(get.items.length, 1);
  assert.equal(get.items[0].title, 'Worker task');

  let added = await new TodoAddTool(contextFor({ id: 'coord' })).execute({
    agent: 'worker1',
    title: 'Coordinator-assigned step',
    definitionOfDone: 'Done',
    requiredProof: 'Spec green',
  });
  assert.equal(added.items.length, 2);
  assert.equal(added.items[1].title, 'Coordinator-assigned step');
  assert.equal(added.items[1].definitionOfDone, 'Done');

  let focused = await new TodoFocusSetTool(contextFor({ id: 'coord' })).execute({
    agent: 'worker1',
    id: added.items[0].id,
  });
  assert.equal(focused.focus.targetID, added.items[0].id, 'coordinator can move a subordinate focus');

  let completed = await new TodoCompleteTool(contextFor({ id: 'coord' })).execute({
    agent: 'worker1',
    id: added.items[1].id,
  });
  assert.equal(completed.items[1].status, 'complete');

  // The coordinator's own list is untouched.
  let own = await store.getTodoState('coord', 'root');
  assert.deepEqual(own.items, []);
});

test('a worker cannot read or modify another agent todo list (403 not-coordinator)', async () => {
  let { contextFor } = setup();
  let context = contextFor({ id: 'worker1' });

  await assert.rejects(
    () => new TodoGetTool(context).execute({ agent: 'coord' }),
    (error) => error.status === 403 && /may not modify coord \(not-coordinator\)/.test(error.message),
  );
  await assert.rejects(
    () => new TodoAddTool(context).execute({ agent: 'coord', title: 'Nope' }),
    (error) => error.status === 403 && /not-coordinator/.test(error.message),
  );
});

test('a coordinator cannot target an agent outside its session subtree', async () => {
  let { contextFor } = setup();
  let context = contextFor({ id: 'coord' });
  await assert.rejects(
    () => new TodoGetTool(context).execute({ agent: 'outsider' }),
    (error) => error.status === 403 && /not-in-session/.test(error.message),
  );
});

test('self todo operations need no agent parameter and remain allowed', async () => {
  let { store, contextFor } = setup();
  let context = contextFor({ id: 'worker1' });
  let added = await new TodoAddTool(context).execute({ title: 'Own work' });
  assert.equal(added.items[0].title, 'Own work');
  let state = await store.getTodoState('worker1', 'root');
  assert.equal(state.items.length, 1);
});

test('the same agent has a separate todo list in each session', async () => {
  let { store, contextFor } = setup();
  await store.addItem('worker1', 'root', { title: 'Root task', focus: true });
  await store.addItem('worker1', 'child', { title: 'Child task', focus: true });

  let root = await new TodoGetTool(contextFor({ id: 'worker1' }, 'root')).execute({});
  let child = await new TodoGetTool(contextFor({ id: 'worker1' }, 'child')).execute({});
  assert.deepEqual(root.items.map((item) => item.title), [ 'Root task' ]);
  assert.deepEqual(child.items.map((item) => item.title), [ 'Child task' ]);

  let added = await new TodoAddTool(contextFor({ id: 'worker1' }, 'child')).execute({ title: 'Child second' });
  assert.deepEqual(added.items.map((item) => item.title), [ 'Child task', 'Child second' ]);
  let rootAfter = await store.getTodoState('worker1', 'root');
  assert.deepEqual(rootAfter.items.map((item) => item.title), [ 'Root task' ]);
});

function agentsGet(id, contextFor) {
  return contextFor({ id }).agent;
}


test('same-agent todo tools refresh context.todoState for the end-turn gate', async () => {
  let { contextFor } = setup();
  let context = contextFor({
    id: 'worker1',
    name: 'Worker One',
    isCoordinator: false,
    enabled: true,
    behaviorScript: 'SCRIPT x END',
  });
  context.todoState = { items: [], focus: null };

  let added = await new TodoAddTool({ ...context }).execute({ title: 'Do the work', focus: true });
  assert.equal(context.todoState.items.length, 1);
  assert.equal(context.todoState.items[0].status, 'pending');
  let itemID = added.items[0].id;

  let updated = await new TodoFocusSetTool({ ...context }).execute({ id: itemID });
  assert.equal(context.todoState.focus.targetID, itemID);
  assert.equal(updated.focus.targetID, itemID);

  let completed = await new TodoCompleteTool({ ...context }).execute({ id: itemID, proof: 'verified' });
  assert.equal(context.todoState.items[0].status, 'complete');
  assert.equal(completed.items[0].status, 'complete');
});
