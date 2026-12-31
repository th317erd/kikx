'use strict';

// Owner Vision 2026-12-21 (§3.2, point 2): structured todos + scripted step
// discipline.
// - Todo items carry owner, cwd, definitionOfDone, requiredProof, proof.
// - Focus auto-advances depth-first in post-order (children then parent) when
//   the focused item completes, clearing when exhausted.
// - Scripted agents: only the focused item can complete; children must be
//   complete first; declared requiredProof needs recorded proof; completing
//   advances focus AND the script step (PC).
// - Brief B injects the owner's focus sentence every turn for scripted agents.

import assert from 'node:assert/strict';
import test from 'node:test';

import { AgentTodoStore } from '../../../src/core/agents/index.mjs';
import {
  TodoAddTool,
  TodoCompleteTool,
  TodoFocusSetTool,
  TodoUpdateTool,
} from '../../../src/core/tools/index.mjs';
import { buildMessageBrief } from '../../../src/core/plugins/agent-brief-template.mjs';

function createClient() {
  return {
    files: new Map(),
    async putFile(path, body) {
      this.files.set(path, JSON.parse(JSON.stringify(body)));
      return { path };
    },
    async getFile(path) {
      if (!this.files.has(path)) {
        let error = new Error('Not found');
        error.status = 404;
        throw error;
      }
      return JSON.parse(JSON.stringify(this.files.get(path)));
    },
    async deleteFile(path) { this.files.delete(path); },
    async listDirectory(path) {
      let prefix = path.endsWith('/') ? path : `${path}/`;
      let items = [ ...this.files.keys() ]
        .filter((key) => key.startsWith(prefix))
        .map((key) => ({ path: key }));
      return { items };
    },
  };
}

function createStore() {
  let ids = [];
  let next = 0;
  return new AgentTodoStore({
    aeordb: createClient(),
    clock: () => 1000,
    idGenerator: () => ids.shift() || `todo_${++next}`,
  });
}

const SCRIPTED_AGENT = {
  id: 'agent_1',
  behaviorScript: 'SCRIPT worker_default\n\nphase 1_p {\n  >>>x<<<\n  branch { "go" -> goto 1_p }\n}\nEND\n',
  behaviorScriptIR: {
    version: 1,
    phases: [
      { id: '1_p', branch: [ { when: '@focus.complete', predicate: { type: 'focus.complete' }, then: [ { goto: '2_w' } ] } ] },
      { id: '2_w' },
    ],
  },
  behaviorScriptPC: { phase: '1_p', lap: 1 },
};

function toolContext(store, { agent = SCRIPTED_AGENT, agentManager = null } = {}) {
  return {
    agent,
    session: { id: 'session_1' },
    agentTodoStore: store,
    agentManager,
    services: { agentTodoStore: store, ...(agentManager ? { agentManager } : {}) },
  };
}

function fakeAdvanceManager() {
  let calls = [];
  return {
    calls,
    async advanceAgentScriptPC(agentID) {
      calls.push(agentID);
      return { phase: '2_w', lap: 1, updatedAt: '2026-12-21T00:00:00.000Z' };
    },
  };
}

// ---------------------------------------------------------------------------
// Structured fields
// ---------------------------------------------------------------------------

test('todo items carry owner, cwd, definitionOfDone, requiredProof, and proof', async () => {
  let store = createStore();
  let added = await store.addItem('agent_1', 'session_1', {
    title: 'Ship parser fix',
    notes: 'Fix the edge case',
    owner: 'agent_worker',
    cwd: '/repo',
    definitionOfDone: 'Parser handles nested input',
    requiredProof: 'Focused spec green',
  });
  let item = added.items[0];
  assert.equal(item.owner, 'agent_worker');
  assert.equal(item.cwd, '/repo');
  assert.equal(item.definitionOfDone, 'Parser handles nested input');
  assert.equal(item.requiredProof, 'Focused spec green');
  assert.equal(item.proof, '');

  let completed = await store.completeItem('agent_1', 'session_1', { id: item.id, proof: 'spec output: 12/12 pass' });
  assert.equal(completed.items[0].proof, 'spec output: 12/12 pass');

  let updated = await store.updateItem('agent_1', 'session_1', {
    id: item.id,
    owner: 'agent_other',
    cwd: '/other',
    definitionOfDone: 'New DoD',
    requiredProof: 'New proof',
    proof: 'New evidence',
  });
  assert.equal(updated.items[0].owner, 'agent_other');
  assert.equal(updated.items[0].cwd, '/other');
  assert.equal(updated.items[0].definitionOfDone, 'New DoD');
  assert.equal(updated.items[0].requiredProof, 'New proof');
  assert.equal(updated.items[0].proof, 'New evidence');

  let reloaded = await store.getTodoState('agent_1', 'session_1');
  assert.equal(reloaded.items[0].owner, 'agent_other');
  assert.equal(reloaded.items[0].requiredProof, 'New proof');
});

// ---------------------------------------------------------------------------
// Focus auto-advance (post-order depth-first)
// ---------------------------------------------------------------------------

test('completing the focused item auto-advances focus depth-first (children then parent, then sibling)', async () => {
  let store = createStore();
  let next = 0;
  store.idGenerator = () => `t${++next}`;

  // P (milestone) with children C1, C2; sibling S.
  await store.addItem('agent_1', 'session_1', { id: 'P', title: 'Milestone P' });
  await store.addItem('agent_1', 'session_1', { id: 'C1', title: 'Step C1', parentID: 'P' });
  await store.addItem('agent_1', 'session_1', { id: 'C2', title: 'Step C2', parentID: 'P' });
  await store.addItem('agent_1', 'session_1', { id: 'S', title: 'Step S' });

  await store.setFocus('agent_1', 'session_1', { id: 'C1' });
  let afterC1 = await store.completeItem('agent_1', 'session_1', { id: 'C1', advanceFocus: true });
  assert.equal(afterC1.focus.targetID, 'C2', 'next open child/sibling becomes focus');

  let afterC2 = await store.completeItem('agent_1', 'session_1', { id: 'C2', advanceFocus: true });
  assert.equal(afterC2.focus.targetID, 'P', 'after the last child, the parent milestone becomes focus');

  let afterP = await store.completeItem('agent_1', 'session_1', { id: 'P', advanceFocus: true });
  assert.equal(afterP.focus.targetID, 'S', 'then the next top-level sibling');

  let afterS = await store.completeItem('agent_1', 'session_1', { id: 'S', advanceFocus: true });
  assert.equal(afterS.focus, null, 'focus clears when the list is exhausted');
});

test('without advanceFocus the store leaves focus untouched', async () => {
  let store = createStore();
  await store.addItem('agent_1', 'session_1', { id: 'A', title: 'A', focus: true });
  await store.addItem('agent_1', 'session_1', { id: 'B', title: 'B' });
  let done = await store.completeItem('agent_1', 'session_1', { id: 'A' });
  assert.equal(done.focus.targetID, 'A');
});

// ---------------------------------------------------------------------------
// Scripted step gates
// ---------------------------------------------------------------------------

test('a scripted agent cannot complete without a focus item', async () => {
  let store = createStore();
  await store.addItem('agent_1', 'session_1', { id: 'A', title: 'A' });
  let tool = new TodoCompleteTool(toolContext(store));
  await assert.rejects(
    () => tool.execute({ id: 'A' }),
    /No TODO item is focused/,
  );
});

test('a scripted agent can only complete the focused item (todo-complete and todo-update)', async () => {
  let store = createStore();
  await store.addItem('agent_1', 'session_1', { id: 'A', title: 'A' });
  await store.addItem('agent_1', 'session_1', { id: 'B', title: 'B' });
  await store.setFocus('agent_1', 'session_1', { id: 'A' });

  let completeTool = new TodoCompleteTool(toolContext(store));
  await assert.rejects(
    () => completeTool.execute({ id: 'B' }),
    /only complete the focused TODO item/i,
  );

  let updateTool = new TodoUpdateTool(toolContext(store));
  await assert.rejects(
    () => updateTool.execute({ id: 'B', status: 'complete' }),
    /only complete the focused TODO item/i,
  );
  // The unfocused item remains pending.
  let state = await store.getTodoState('agent_1', 'session_1');
  assert.equal(state.items.find((item) => item.id === 'B').status, 'pending');
});

test('a scripted agent cannot complete a parent with open children', async () => {
  let store = createStore();
  await store.addItem('agent_1', 'session_1', { id: 'P', title: 'Parent' });
  await store.addItem('agent_1', 'session_1', { id: 'C', title: 'Child', parentID: 'P' });
  await store.setFocus('agent_1', 'session_1', { id: 'P' });
  let tool = new TodoCompleteTool(toolContext(store));
  await assert.rejects(
    () => tool.execute({ id: 'P' }),
    /open child items/i,
  );
});

test('requiredProof demands recorded proof, and completion stores it + advances focus and the script step', async () => {
  let store = createStore();
  await store.addItem('agent_1', 'session_1', {
    id: 'A',
    title: 'Prove it',
    requiredProof: 'test suite green',
    focus: true,
  });
  await store.addItem('agent_1', 'session_1', { id: 'B', title: 'Next step' });
  let agentManager = fakeAdvanceManager();
  let agent = { ...SCRIPTED_AGENT };
  let tool = new TodoCompleteTool(toolContext(store, { agent, agentManager }));

  await assert.rejects(
    () => tool.execute({ id: 'A' }),
    /requires recorded proof for this item: test suite green/i,
  );
  let unchanged = await store.getTodoState('agent_1', 'session_1');
  assert.equal(unchanged.items.find((item) => item.id === 'A').status, 'pending');
  assert.equal(agentManager.calls.length, 0);

  let result = await tool.execute({ id: 'A', proof: 'npm test: 42 pass / 0 fail' });
  let itemA = result.items.find((item) => item.id === 'A');
  assert.equal(itemA.status, 'complete');
  assert.equal(itemA.proof, 'npm test: 42 pass / 0 fail');
  assert.equal(result.focus.targetID, 'B', 'focus auto-advances to the next open item');
  assert.deepEqual(agentManager.calls, [ 'agent_1' ], 'the script step advances with the todo');
  assert.equal(agent.behaviorScriptPC.phase, '2_w');
});

test('an unscripted agent has no focus/proof/children gates (just a bot)', async () => {
  let store = createStore();
  await store.addItem('agent_1', 'session_1', { id: 'P', title: 'Parent', requiredProof: 'proof please' });
  await store.addItem('agent_1', 'session_1', { id: 'C', title: 'Child', parentID: 'P' });
  await store.addItem('agent_1', 'session_1', { id: 'B', title: 'B' });
  let tool = new TodoCompleteTool(toolContext(store, {
    agent: { id: 'agent_1', behaviorScript: '' },
  }));
  let result = await tool.execute({ id: 'B' });
  assert.equal(result.items.find((item) => item.id === 'B').status, 'complete');
  assert.equal(result.focus, null, 'unscripted completion does not invent or move focus');
});

test('todo-add and focus-set tools persist structured fields', async () => {
  let store = createStore();
  let context = toolContext(store);
  let add = new TodoAddTool(context);
  let added = await add.execute({
    title: 'Structured',
    owner: 'worker',
    cwd: '/tmp/work',
    definitionOfDone: 'Works',
    requiredProof: 'Spec green',
    focus: true,
  });
  let item = added.items[0];
  assert.equal(item.owner, 'worker');
  assert.equal(item.cwd, '/tmp/work');
  assert.equal(item.definitionOfDone, 'Works');
  assert.equal(item.requiredProof, 'Spec green');

  let focus = new TodoFocusSetTool(context);
  let refocused = await focus.execute({ id: item.id });
  assert.equal(refocused.focus.targetID, item.id);
});

// ---------------------------------------------------------------------------
// Dynamic focus prompt (Brief B)
// ---------------------------------------------------------------------------

function briefFor({ behaviorScript, todoState }) {
  return buildMessageBrief({
    frame: { id: 'm1', type: 'UserMessage', authorType: 'user', authorDisplayName: 'Wyatt', authorID: 'u1', timestamp: Date.UTC(2026, 11, 21), content: { text: 'Continue.' } },
    agent: { id: 'agent_w', name: 'Worker', behaviorScript },
    todoState,
    session: { id: 's1', participantAgentIDs: [ 'agent_w' ], participantUserIDs: [ 'u1' ] },
  }).text;
}

test('Brief B declares the focused TODO item with the owner exact wording for a scripted agent', () => {
  let text = briefFor({
    behaviorScript: SCRIPTED_AGENT.behaviorScript,
    todoState: {
      items: [
        {
          id: 'P',
          title: 'Milestone',
          status: 'pending',
          children: [
            { id: 'C1', title: 'Fix parser', notes: 'handle nested cases', definitionOfDone: 'nested input parses', requiredProof: 'focused spec', status: 'pending', children: [] },
          ],
        },
      ],
      focus: { itemID: 'P', childID: 'C1', targetID: 'C1', path: [ 'P', 'C1' ], name: 'Fix parser' },
    },
  });

  assert.match(text, /You are currently working on TODO Item: Fix parser — handle nested cases — definition of done: nested input parses — required proof: focused spec\. Please stay focused on this\. If you have concerns, or need assistance, please discuss them with the coordinator\./);
});

test('Brief B instructs a scripted agent with open todos but no focus', () => {
  let text = briefFor({
    behaviorScript: SCRIPTED_AGENT.behaviorScript,
    todoState: { items: [ { id: 'A', title: 'Next thing', status: 'pending', children: [] } ], focus: null },
  });
  assert.match(text, /No TODO item is focused\. Set focus on the next open todo item \(todo-focus-set\) before working on it\. Next open item: "Next thing" \(A\)\./);
});

test('Brief B instructs a scripted agent with an empty todo list to plan first', () => {
  let text = briefFor({
    behaviorScript: SCRIPTED_AGENT.behaviorScript,
    todoState: { items: [], focus: null },
  });
  assert.match(text, /Your todo list is empty\. Plan your work as TODO items first \(todo-add\), then set focus on the next open item \(todo-focus-set\)\./);
});

test('Brief B adds no scripted focus lines for an unscripted agent', () => {
  let text = briefFor({
    behaviorScript: '',
    todoState: { items: [ { id: 'A', title: 'X', status: 'pending', children: [] } ], focus: { targetID: 'A', name: 'X' } },
  });
  assert.doesNotMatch(text, /You are currently working on TODO Item/);
  assert.doesNotMatch(text, /No TODO item is focused/);
  assert.doesNotMatch(text, /Your todo list is empty/);
});

test('a very long todo description is capped in the focus line', () => {
  let text = briefFor({
    behaviorScript: SCRIPTED_AGENT.behaviorScript,
    todoState: {
      items: [ { id: 'A', title: 'Long', notes: 'x'.repeat(600), status: 'pending', children: [] } ],
      focus: { targetID: 'A', name: 'Long' },
    },
  });
  let line = text.split('\n').find((entry) => entry.startsWith('You are currently working on TODO Item:'));
  assert.ok(line.length < 520, `focus line should be bounded, got ${line.length}`);
  assert.match(line, /\.\.\./);
});
