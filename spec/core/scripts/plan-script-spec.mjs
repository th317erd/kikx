'use strict';

// Owner Vision 2026-12-21 (R1): "generate a structured script AS A TODO LIST…
// bind to script steps." compilePlanToScript turns a structured plan tree into
// a todo tree + a behavior script with one phase per todo step (post-order:
// children before parent), bound 1:1; script-from-plan installs it and seeds
// the todos; completing the focused step advances both focus and the script PC.

import assert from 'node:assert/strict';
import test from 'node:test';

import { compilePlanToScript } from '../../../src/core/scripts/plan-compiler.mjs';
import { validateScriptIR } from '../../../src/core/scripts/script-ir.mjs';
import { ScriptFromPlanTool, TodoCompleteTool } from '../../../src/core/tools/index.mjs';
import { AgentManager } from '../../../src/core/agents/agent-manager.mjs';
import { AgentTodoStore } from '../../../src/core/agents/index.mjs';
import { AgentInterface, PluginRegistry } from '../../../src/core/plugins/index.mjs';
import { registerBuiltInTagDefinitions, TagsStore } from '../../../src/core/tags/index.mjs';
import { FakeAeorDBClient } from '../database/fake-aeordb-client.mjs';

class PlanProvider extends AgentInterface {
  static pluginID = 'plan-agent';
  static displayName = 'Plan Agent';
  static configFields = [];
}

const PLAN = [
  {
    title: 'Milestone M',
    definitionOfDone: 'Both parts done',
    requiredProof: 'all specs green',
    children: [
      { title: 'Part A', notes: 'Do A', definitionOfDone: 'A done', requiredProof: 'A proof' },
      { title: 'Part B', notes: 'Do B', definitionOfDone: 'B done', requiredProof: 'B proof' },
    ],
  },
  { title: 'Final polish', notes: 'Polish' },
];

test('compilePlanToScript binds one phase per todo step in post-order with instructions, DoD and required proof', () => {
  let compiled = compilePlanToScript(PLAN, { name: 'mission' });
  assert.equal(compiled.scriptName, 'plan_mission');
  assert.equal(compiled.phases, 4);
  assert.equal(validateScriptIR(compiled.ir).ok, true);

  // Todo seed tree: parents before children; ids auto-assigned t1..t4.
  assert.deepEqual(compiled.todos.map((entry) => [ entry.id, entry.parentID, entry.title ]), [
    [ 't1', null, 'Milestone M' ],
    [ 't2', 't1', 'Part A' ],
    [ 't3', 't1', 'Part B' ],
    [ 't4', null, 'Final polish' ],
  ]);

  // Post-order phase binding: Part A, Part B, Milestone M, Final polish.
  assert.deepEqual(compiled.ir.phases.map((phase) => phase.id), [ 'step_1', 'step_2', 'step_3', 'step_4' ]);
  assert.deepEqual(compiled.binding, [
    { phaseID: 'step_1', todoID: 't2' },
    { phaseID: 'step_2', todoID: 't3' },
    { phaseID: 'step_3', todoID: 't1' },
    { phaseID: 'step_4', todoID: 't4' },
  ]);
  assert.equal(compiled.firstTodoID, 't2');

  // Phase prose carries the step's own instructions + definition of done + proof.
  assert.match(compiled.ir.phases[0].prose.join(' '), /Part A/);
  assert.match(compiled.ir.phases[0].prose.join(' '), /Instructions: Do A/);
  assert.match(compiled.ir.phases[0].prose.join(' '), /Definition of done: A done/);
  assert.match(compiled.ir.phases[0].prose.join(' '), /Required proof: A proof/);
  assert.match(compiled.ir.phases[2].prose.join(' '), /Milestone M/);
  assert.match(compiled.ir.phases[2].prose.join(' '), /Required proof: all specs green/);

  // Branch order follows the post-order steps and wraps.
  assert.deepEqual(compiled.ir.phases[0].branch[0].then, [ { goto: 'step_2' } ]);
  assert.deepEqual(compiled.ir.phases[3].branch[0].then, [ { goto: 'step_1' } ]);
  assert.match(compiled.script, /SCRIPT plan_mission/);
  assert.match(compiled.script, /endTurn ->/);
  assert.match(compiled.script, /Check next todo list item; if none, end turn\./);
});

test('compilePlanToScript rejects empty plans, missing titles, duplicate ids; sanitizes prose terminators', () => {
  assert.throws(() => compilePlanToScript([]), /non-empty array/);
  assert.throws(() => compilePlanToScript([ { notes: 'no title' } ]), /title/);
  assert.throws(() => compilePlanToScript([
    { id: 'dup', title: 'One' },
    { id: 'dup', title: 'Two' },
  ]), /duplicated/);

  let compiled = compilePlanToScript([ { title: 'Edge', notes: 'contains <<< terminator' } ]);
  assert.equal(compiled.ir.phases.length, 1);
  assert.doesNotMatch(compiled.ir.phases[0].prose.join(' '), /<<</);
});

function createManager() {
  let db = new FakeAeorDBClient();
  let registry = new PluginRegistry({ logger: { warn() {} } });
  registry.registerAgentProvider('plan-agent', PlanProvider);
  registerBuiltInTagDefinitions(registry);
  let tagsStore = new TagsStore({ db, pluginRegistry: registry });
  let agentManager = new AgentManager({ db, pluginRegistry: registry, tagsStore });
  return { agentManager, db };
}

function createTodoStore() {
  let next = 0;
  return new AgentTodoStore({
    aeordb: new FakeAeorDBClient(),
    clock: () => 1000,
    idGenerator: () => `todo_${++next}`,
  });
}

test('script-from-plan installs the generated script, seeds the todo tree, and sets focus on the first step', async () => {
  let { agentManager } = createManager();
  let agent = await agentManager.createAgent({ name: 'Worker', pluginID: 'plan-agent' });
  let todoStore = createTodoStore();
  let context = {
    agent: { id: agent.id, name: 'Worker' },
    session: { id: 'root' },
    agentManager,
    agentTodoStore: todoStore,
    services: { agentManager, agentTodoStore: todoStore },
  };

  let tool = new ScriptFromPlanTool(context);
  let result = await tool.execute({ plan: PLAN, scriptName: 'mission' });
  assert.equal(result.action, 'script-from-plan');
  assert.equal(result.content.agentID, agent.id);
  assert.equal(result.content.phases, 4);
  assert.equal(result.content.todoCount, 4);
  assert.equal(result.content.firstTodoID, 't2');
  assert.equal(result.content.seeded, true);

  let stored = await agentManager.getAgent(agent.id);
  assert.match(stored.behaviorScript, /SCRIPT plan_mission/);
  assert.equal(stored.behaviorScriptOrigin, 'custom');
  assert.deepEqual(stored.behaviorScriptIR.phases.map((phase) => phase.id), [ 'step_1', 'step_2', 'step_3', 'step_4' ]);
  assert.equal(stored.behaviorScriptPC.phase, 'step_1');

  let state = await todoStore.getTodoState(agent.id, 'root');
  assert.equal(state.items.length, 2);
  assert.equal(state.items[0].id, 't1');
  assert.equal(state.items[0].children.length, 2);
  assert.equal(state.items[0].children[0].id, 't2');
  assert.equal(state.items[0].children[0].requiredProof, 'A proof');
  assert.equal(state.items[1].id, 't4');
  assert.equal(state.focus.targetID, 't2', 'focus starts on the first post-order step');

  // End-to-end step binding: completing the focused todo advances BOTH focus
  // and the script PC, with the scripted gates active.
  let updatedAgent = await agentManager.getAgent(agent.id);
  let completeContext = {
    ...context,
    agent: updatedAgent,
    frameRuntime: null,
  };
  let completed = await new TodoCompleteTool(completeContext).execute({
    id: 't2',
    proof: 'npm test A: 5/5 pass',
  });
  assert.equal(completed.items[0].children[0].status, 'complete');
  assert.equal(completed.focus.targetID, 't3', 'focus advances to the next step');
  let afterAgent = await agentManager.getAgent(agent.id);
  assert.equal(afterAgent.behaviorScriptPC.phase, 'step_2', 'the script step advances with the todo');
});

test('script-from-plan enforces mutation authority when targeting another agent', async () => {
  let { agentManager } = createManager();
  let coord = await agentManager.createAgent({ name: 'Coordinator', pluginID: 'plan-agent', isCoordinator: true });
  let worker = await agentManager.createAgent({ name: 'Worker', pluginID: 'plan-agent' });
  let todoStore = createTodoStore();
  let sessions = new Map([
    [ 'root', { id: 'root', parentSessionID: null, participantAgentIDs: [ coord.id, worker.id ] } ],
  ]);
  let runtime = {
    services: { agentManager },
    getSession(id) { return sessions.get(id) || null; },
    async ensureSessionEntry(id) { return { session: sessions.get(id) || null }; },
  };

  let coordContext = {
    agent: { id: coord.id, name: 'Coordinator' },
    session: sessions.get('root'),
    agentManager,
    agentTodoStore: todoStore,
    frameRuntime: runtime,
    services: { agentManager, agentTodoStore: todoStore, frameRuntime: runtime },
  };
  let result = await new ScriptFromPlanTool(coordContext).execute({
    plan: [ { title: 'Only step' } ],
    agent: 'Worker',
  });
  assert.equal(result.content.agentID, worker.id);
  let workerState = await todoStore.getTodoState(worker.id, 'root');
  assert.equal(workerState.items[0].title, 'Only step');

  let workerContext = {
    ...coordContext,
    agent: { id: worker.id, name: 'Worker' },
  };
  await assert.rejects(
    () => new ScriptFromPlanTool(workerContext).execute({
      plan: [ { title: 'Hijack' } ],
      agent: 'Coordinator',
    }),
    (error) => error.status === 403 && /may not modify/.test(error.message),
  );
});
