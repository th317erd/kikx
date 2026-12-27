'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { AgentTodoStore } from '../../../src/core/agents/index.mjs';

test('AgentTodoStore creates, updates, focuses, completes, and deletes per-session todos', async () => {
  let aeordb = createClient();
  let now = 1000;
  let ids = [ 'todo_1', 'todo_2' ];
  let store = new AgentTodoStore({
    aeordb,
    clock: () => now++,
    idGenerator: () => ids.shift(),
  });

  let empty = await store.getTodoState('agent_1', 'session_1');
  assert.deepEqual(empty.items, []);
  assert.equal(empty.focus, null);

  let withParent = await store.addItem('agent_1', 'session_1', {
    title: 'Build todo feature',
    notes: 'Keep one-level children only.',
    focus: true,
  });
  assert.equal(withParent.items.length, 1);
  assert.equal(withParent.items[0].id, 'todo_1');
  assert.equal(withParent.focus.name, 'Build todo feature');

  let withChild = await store.addItem('agent_1', 'session_1', {
    parentID: 'todo_1',
    title: 'Add tool coverage',
  });
  assert.equal(withChild.items[0].children.length, 1);
  assert.equal(withChild.items[0].children[0].id, 'todo_2');

  let updated = await store.updateItem('agent_1', 'session_1', {
    id: 'todo_2',
    parentID: 'todo_1',
    title: 'Add focused tool coverage',
    status: 'complete',
  });
  assert.equal(updated.items[0].children[0].title, 'Add focused tool coverage');
  assert.equal(updated.items[0].children[0].status, 'complete');
  assert.ok(updated.items[0].children[0].completedAt);

  let focused = await store.setFocus('agent_1', 'session_1', {
    id: 'todo_2',
    parentID: 'todo_1',
  });
  assert.equal(focused.focus.itemID, 'todo_1');
  assert.equal(focused.focus.childID, 'todo_2');
  assert.equal(focused.focus.name, 'Add focused tool coverage');
  assert.equal(typeof focused.focus.setAt, 'number');

  let deleted = await store.deleteItem('agent_1', 'session_1', { id: 'todo_2' });
  assert.equal(deleted.items[0].children.length, 0);
  assert.equal(deleted.focus, null);
  // The removed item rides on the returned object so a result summary can name
  // it, but it must not be persisted.
  assert.equal(deleted.deleted.id, 'todo_2');
  assert.equal(deleted.deleted.title, 'Add focused tool coverage');
  let persisted = aeordb.files.get('/kikx/sessions/session_1/values/agents/agent_1/todo.json');
  assert.ok(!('deleted' in persisted), 'deleted must not be written to disk');
  assert.equal(persisted.items[0].children.length, 0);

  let cleared = await store.clearTodoState('agent_1', 'session_1');
  assert.deepEqual(cleared.items, []);
  assert.equal(cleared.focus, null);
  assert.deepEqual(aeordb.files.get('/kikx/sessions/session_1/values/agents/agent_1/todo.json').items, []);
});

test('AgentTodoStore.deleteItem reports the removed top-level item without persisting it', async () => {
  let aeordb = createClient();
  let ids = [ 'todo_1', 'todo_2' ];
  let store = new AgentTodoStore({
    aeordb,
    idGenerator: () => ids.shift(),
  });

  await store.addItem('agent_1', 'session_1', { title: 'Keep me' });
  await store.addItem('agent_1', 'session_1', { title: 'Delete me' });

  let deleted = await store.deleteItem('agent_1', 'session_1', { id: 'todo_2' });

  assert.deepEqual(deleted.items.map((item) => item.id), [ 'todo_1' ]);
  assert.equal(deleted.deleted.id, 'todo_2');
  assert.equal(deleted.deleted.title, 'Delete me');
  // Same object stripped of the extra key when serialized to the store.
  let persisted = aeordb.files.get('/kikx/sessions/session_1/values/agents/agent_1/todo.json');
  assert.deepEqual(persisted.items.map((item) => item.id), [ 'todo_1' ]);
  assert.ok(!('deleted' in persisted));
});

test('AgentTodoStore supports child todos nested to arbitrary depth', async () => {
  let aeordb = createClient();
  let ids = [ 'todo_1', 'todo_2', 'todo_3', 'todo_4', 'todo_5' ];
  let store = new AgentTodoStore({
    aeordb,
    idGenerator: () => ids.shift(),
  });

  await store.addItem('agent_1', 'session_1', { title: 'Parent' });
  await store.addItem('agent_1', 'session_1', { parentID: 'todo_1', title: 'Child' });
  await store.addItem('agent_1', 'session_1', { parentID: 'todo_2', title: 'Grandchild' });
  let state = await store.addItem('agent_1', 'session_1', { parentID: 'todo_3', title: 'Great-grandchild' });

  let child = state.items[0].children[0];
  assert.equal(child.id, 'todo_2');
  assert.equal(child.children[0].id, 'todo_3');
  assert.equal(child.children[0].children[0].id, 'todo_4');
  assert.equal(child.children[0].children[0].title, 'Great-grandchild');

  // Round-trip through persistence keeps the deeper tree.
  let reloaded = await store.getTodoState('agent_1', 'session_1');
  assert.equal(reloaded.items[0].children[0].children[0].children[0].id, 'todo_4');

  // Unknown parents are still rejected.
  await assert.rejects(
    () => store.addItem('agent_1', 'session_1', { parentID: 'missing', title: 'Orphan' }),
    /Todo item not found: missing/,
  );
});

test('AgentTodoStore addresses deeply nested items in update, focus, and delete', async () => {
  let aeordb = createClient();
  let ids = [ 'todo_1', 'todo_2', 'todo_3', 'todo_4', 'todo_5' ];
  let store = new AgentTodoStore({
    aeordb,
    idGenerator: () => ids.shift(),
  });

  await store.addItem('agent_1', 'session_1', { title: 'Parent' });
  await store.addItem('agent_1', 'session_1', { parentID: 'todo_1', title: 'Child' });
  await store.addItem('agent_1', 'session_1', { parentID: 'todo_2', title: 'Grandchild' });
  await store.addItem('agent_1', 'session_1', { parentID: 'todo_3', title: 'Great-grandchild' });

  // update/complete reach the deep item without needing parentID.
  let updated = await store.updateItem('agent_1', 'session_1', { id: 'todo_4', title: 'Renamed deep', status: 'complete' });
  let deep = updated.items[0].children[0].children[0].children[0];
  assert.equal(deep.title, 'Renamed deep');
  assert.equal(deep.status, 'complete');
  assert.ok(deep.completedAt);

  // Focus on a deep item records its full path and target.
  let focused = await store.setFocus('agent_1', 'session_1', { id: 'todo_4' });
  assert.equal(focused.focus.name, 'Renamed deep');
  assert.equal(focused.focus.targetID, 'todo_4');
  assert.deepEqual(focused.focus.path, [ 'todo_1', 'todo_2', 'todo_3', 'todo_4' ]);
  assert.equal(focused.focus.itemID, 'todo_1', 'itemID stays the top-level ancestor');
  assert.equal(focused.focus.childID, 'todo_2', 'childID stays the first-level child');

  // Updating the focused deep item's title keeps focus.name in step.
  let renamed = await store.updateItem('agent_1', 'session_1', { id: 'todo_4', title: 'Renamed again' });
  assert.equal(renamed.focus.name, 'Renamed again');

  // Deleting an ancestor subtree removes the whole subtree and clears focus.
  let deleted = await store.deleteItem('agent_1', 'session_1', { id: 'todo_3' });
  assert.equal(deleted.items[0].children[0].children.length, 0);
  assert.equal(deleted.focus, null);
  assert.equal(deleted.deleted.id, 'todo_3');

  // A deeply nested leaf can be focused and deleted too.
  await store.addItem('agent_1', 'session_1', { parentID: 'todo_2', title: 'Leaf' });
  let leaf = await store.setFocus('agent_1', 'session_1', { id: 'todo_5' });
  assert.equal(leaf.focus.targetID, 'todo_5');
  assert.deepEqual(leaf.focus.path, [ 'todo_1', 'todo_2', 'todo_5' ]);
  let afterLeaf = await store.deleteItem('agent_1', 'session_1', { id: 'todo_5' });
  assert.equal(afterLeaf.focus, null);
});

test('AgentTodoStore scopes todo lists per session, not per agent', async () => {
  let aeordb = createClient();
  let ids = [ 'todo_a', 'todo_b' ];
  let store = new AgentTodoStore({
    aeordb,
    idGenerator: () => ids.shift(),
  });

  let addedA = await store.addItem('agent_1', 'session_a', { title: 'Session A task' });
  assert.equal(addedA.sessionID, 'session_a');
  let stateA = await store.getTodoState('agent_1', 'session_a');
  let stateB = await store.getTodoState('agent_1', 'session_b');
  assert.deepEqual(stateA.items.map((item) => item.title), [ 'Session A task' ]);
  assert.deepEqual(stateB.items, [], 'a different session must start with an empty todo list');
  assert.equal(stateA.sessionID, 'session_a');
  assert.equal(stateB.sessionID, 'session_b');

  await store.addItem('agent_1', 'session_b', { title: 'Session B task' });
  assert.deepEqual((await store.getTodoState('agent_1', 'session_a')).items.map((item) => item.title), [ 'Session A task' ]);
  assert.deepEqual((await store.getTodoState('agent_1', 'session_b')).items.map((item) => item.title), [ 'Session B task' ]);
  assert.notEqual(store.todoPath('session_a', 'agent_1'), store.todoPath('session_b', 'agent_1'));
  assert.equal(aeordb.files.has('/kikx/sessions/session_a/values/agents/agent_1/todo.json'), true);
  assert.equal(aeordb.files.has('/kikx/sessions/session_b/values/agents/agent_1/todo.json'), true);
  assert.equal(aeordb.files.has('/kikx/sessions/session_1/values/agents/agent_1/todo.json'), false, 'must not write a global per-agent list');
});

function createClient() {
  return {
    files: new Map(),
    async getFile(path) {
      if (!this.files.has(path)) {
        let error = new Error('Not found');
        error.status = 404;
        throw error;
      }

      return this.files.get(path);
    },
    async putFile(path, body) {
      this.files.set(path, JSON.parse(JSON.stringify(body)));
      return { path };
    },
  };
}
