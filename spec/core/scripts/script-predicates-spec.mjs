'use strict';

// Structured branch predicates (Owner Vision R1 follow-up): branch arms written
// as @predicate are evaluated by the runtime against the agent's live todo state
// on a no-target movement, while free-text arms stay model-interpreted and the
// old document-order fallback remains for scripts without predicates.

import assert from 'node:assert/strict';
import test from 'node:test';

import { compileScriptSource } from '../../../src/core/scripts/script-compiler.mjs';
import { validateScriptIR } from '../../../src/core/scripts/script-ir.mjs';
import { compilePlanToScript } from '../../../src/core/scripts/plan-compiler.mjs';
import {
  BRANCH_PREDICATE_TYPES,
  evaluateBranchPredicate,
  selectStructuredBranch,
} from '../../../src/core/scripts/script-predicates.mjs';
import { AgentManager } from '../../../src/core/agents/agent-manager.mjs';
import { AgentTodoStore } from '../../../src/core/agents/index.mjs';
import { AgentInterface, PluginRegistry } from '../../../src/core/plugins/index.mjs';
import { TodoCompleteTool } from '../../../src/core/tools/index.mjs';
import { registerBuiltInTagDefinitions, TagsStore } from '../../../src/core/tags/index.mjs';
import { FakeAeorDBClient } from '../database/fake-aeordb-client.mjs';

class PredicateProvider extends AgentInterface {
  static pluginID = 'predicate-agent';
  static displayName = 'Predicate Agent';
  static configFields = [];
}

function createMemoryStore() {
  let agents = new Map();
  return {
    async createAgent(input) {
      let id = `agent_${agents.size + 1}`;
      let agent = { id, enabled: true, createdAt: 1, updatedAt: 1, ...input };
      agents.set(id, agent);
      return agent;
    },
    async getAgent(id) { return agents.get(id); },
    async updateAgent(id, patch) {
      let agent = agents.get(id);
      if (!agent) throw new Error(`missing ${id}`);
      Object.assign(agent, patch, { updatedAt: 2 });
      return agent;
    },
    async listAgents() { return [ ...agents.values() ]; },
  };
}

function createManager() {
  let pluginRegistry = new PluginRegistry({ logger: { warn() {} } });
  pluginRegistry.registerAgentProvider('predicate-agent', PredicateProvider);
  return new AgentManager({ pluginRegistry, agentStore: createMemoryStore() });
}

function createDbBackedManager() {
  let db = new FakeAeorDBClient();
  let pluginRegistry = new PluginRegistry({ logger: { warn() {} } });
  pluginRegistry.registerAgentProvider('predicate-agent', PredicateProvider);
  registerBuiltInTagDefinitions(pluginRegistry);
  let tagsStore = new TagsStore({ db, pluginRegistry });
  let agentManager = new AgentManager({ db, pluginRegistry, tagsStore });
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

const MOVEMENT_SOURCE = [
  'SCRIPT predicate_move',
  '',
  'phase p1_start {',
  '  >>>Start.<<<',
  '  branch {',
  '    @focus.complete -> goto p3_done',
  '    "still working" -> continue',
  '  }',
  '}',
  '',
  'phase p2_middle {',
  '  >>>Middle.<<<',
  '  branch {',
  '    "next" -> goto p3_done',
  '  }',
  '}',
  '',
  'phase p3_done {',
  '  >>>Done.<<<',
  '  branch {',
  '    "again" -> goto p1_start',
  '  }',
  '}',
  '',
].join('\n');

test('compiler parses @predicate branch arms into structured IR and the validator accepts known atoms', () => {
  let ir = compileScriptSource(MOVEMENT_SOURCE);
  assert.deepEqual(ir.phases[0].branch[0], {
    when: '@focus.complete',
    predicate: { type: 'focus.complete' },
    then: [ { goto: 'p3_done' } ],
  });
  assert.equal('predicate' in ir.phases[0].branch[1], false, 'free-text arm stays unstructured');
  let validation = validateScriptIR(ir);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));
});

test('validator refuses an unknown @predicate and names the known vocabulary', () => {
  let source = MOVEMENT_SOURCE.replace('@focus.complete', '@not.a.predicate');
  let result = validateScriptIR(compileScriptSource(source));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => /unknown branch predicate/i.test(error)));
  assert.ok(result.errors.some((error) => error.includes('focus.complete')));
  assert.ok(BRANCH_PREDICATE_TYPES.includes('todos.allComplete'));
});

test('branch predicates evaluate focus status, open children, and todo completion', () => {
  let state = {
    items: [
      { id: 'a', status: 'pending', children: [ { id: 'a1', status: 'pending' } ] },
      { id: 'b', status: 'complete' },
    ],
    focus: { targetID: 'a' },
  };
  let evalPred = (type) => evaluateBranchPredicate({ type }, { todoState: state });

  assert.equal(evalPred('focus.set'), true);
  assert.equal(evalPred('focus.unset'), false);
  assert.equal(evalPred('focus.open'), true);
  assert.equal(evalPred('focus.complete'), false);
  assert.equal(evalPred('focus.hasOpenChildren'), true);
  assert.equal(evalPred('focus.noOpenChildren'), false);
  assert.equal(evalPred('todos.empty'), false);
  assert.equal(evalPred('todos.open'), true);
  assert.equal(evalPred('todos.allComplete'), false);

  // completedItemID evaluates the just-completed focused item even after the
  // store advanced focus to the next open item.
  let afterComplete = {
    items: [
      { id: 'a', status: 'complete', children: [ { id: 'a1', status: 'complete' } ] },
      { id: 'b', status: 'pending' },
    ],
    focus: { targetID: 'b' },
  };
  assert.equal(evaluateBranchPredicate({ type: 'focus.complete' }, {
    todoState: afterComplete,
    completedItemID: 'a',
  }), true);
  assert.equal(evaluateBranchPredicate({ type: 'focus.noOpenChildren' }, {
    todoState: afterComplete,
    completedItemID: 'a',
  }), true);

  let empty = { items: [], focus: null };
  assert.equal(evaluateBranchPredicate({ type: 'todos.empty' }, { todoState: empty }), true);
  assert.equal(evaluateBranchPredicate({ type: 'focus.unset' }, { todoState: empty }), true);
  assert.equal(evaluateBranchPredicate({ type: 'todos.allComplete' }, { todoState: empty }), false);
  assert.equal(evaluateBranchPredicate({ type: 'not.real' }, { todoState: state }), false);
});

test('selectStructuredBranch returns goto, stay, or null for document-order fallback', () => {
  let phase = compileScriptSource(MOVEMENT_SOURCE).phases[0];
  assert.deepEqual(
    selectStructuredBranch(phase, { todoState: { items: [ { id: 'x', status: 'pending' } ], focus: { targetID: 'x' } } }),
    null,
  );
  assert.deepEqual(
    selectStructuredBranch(phase, { todoState: { items: [ { id: 'x', status: 'complete' } ], focus: { targetID: 'x' } } }),
    { predicate: 'focus.complete', to: 'p3_done', stay: false },
  );

  let stayPhase = {
    branch: [
      { when: '@focus.open', predicate: { type: 'focus.open' }, then: [ { continue: true } ] },
    ],
  };
  assert.deepEqual(
    selectStructuredBranch(stayPhase, { todoState: { items: [ { id: 'x', status: 'pending' } ], focus: { targetID: 'x' } } }),
    { predicate: 'focus.open', to: null, stay: true },
  );
});

test('advanceAgentScriptPC uses a matching predicate, falls back in order, and explicit to still wins', async () => {
  let manager = createManager();
  let agent = await manager.createAgent({ name: 'Mover', pluginID: 'predicate-agent' });
  await manager.updateAgentScript(agent.id, MOVEMENT_SOURCE, { ir: compileScriptSource(MOVEMENT_SOURCE) });

  let completeState = { items: [ { id: 'x', status: 'complete' } ], focus: { targetID: 'x' } };
  let pc = await manager.advanceAgentScriptPC(agent.id, { todoState: completeState });
  assert.equal(pc.phase, 'p3_done', 'matching predicate target wins over document order');

  // Reset to p1: an unmatched/open state falls back to document order (p2).
  await manager.updateAgentScript(agent.id, MOVEMENT_SOURCE, { ir: compileScriptSource(MOVEMENT_SOURCE) });
  let openState = { items: [ { id: 'x', status: 'pending' } ], focus: { targetID: 'x' } };
  pc = await manager.advanceAgentScriptPC(agent.id, { todoState: openState });
  assert.equal(pc.phase, 'p2_middle', 'no matching predicate keeps the old document-order move');

  // No todo state at all also keeps document order.
  await manager.updateAgentScript(agent.id, MOVEMENT_SOURCE, { ir: compileScriptSource(MOVEMENT_SOURCE) });
  pc = await manager.advanceAgentScriptPC(agent.id);
  assert.equal(pc.phase, 'p2_middle');

  // Explicit target beats a matching predicate.
  await manager.updateAgentScript(agent.id, MOVEMENT_SOURCE, { ir: compileScriptSource(MOVEMENT_SOURCE) });
  pc = await manager.advanceAgentScriptPC(agent.id, { to: 'p2_middle', todoState: completeState });
  assert.equal(pc.phase, 'p2_middle');
});

test('plan-compiler emits a structured focus.complete branch for each generated step', () => {
  let compiled = compilePlanToScript([
    {
      title: 'Root',
      children: [ { title: 'First' }, { title: 'Second' } ],
    },
  ], { name: 'predicate_plan' });
  assert.deepEqual(compiled.ir.phases[0].branch[0], {
    when: '@focus.complete',
    predicate: { type: 'focus.complete' },
    then: [ { goto: 'step_2' } ],
  });
  assert.equal(validateScriptIR(compiled.ir).ok, true);
});

test('todo-complete does not auto-advance a prose-only branch phase (no structured predicate)', async () => {
  let { agentManager } = createDbBackedManager();
  let agent = await agentManager.createAgent({ name: 'Worker', pluginID: 'predicate-agent' });
  let todoStore = createTodoStore();
  let source = [
    'SCRIPT prose_only_drift',
    '',
    'phase p1_manage {',
    '  >>>Manage.<<<',
    '  branch {',
    '    "work is handled" -> goto p2_verify',
    '  }',
    '}',
    '',
    'phase p2_verify {',
    '  >>>Verify.<<<',
    '  branch {',
    '    "verified" -> goto p1_manage',
    '  }',
    '}',
    '',
  ].join('\n');
  await agentManager.updateAgentScript(agent.id, source, { ir: compileScriptSource(source) });
  let added = await todoStore.addItem(agent.id, 'root', { title: 'A task', focus: true });
  await agentManager.updateAgent(agent.id, { chainDepthReset: false });
  let record = await agentManager.getAgent(agent.id);
  let context = {
    agent: record,
    session: { id: 'root' },
    agentManager,
    agentTodoStore: todoStore,
    services: { agentManager, agentTodoStore: todoStore },
    frameRuntime: null,
  };
  let completed = await new TodoCompleteTool(context).execute({ id: added.items[0].id });

  assert.equal(completed.items[0].status, 'complete');
  let after = await agentManager.getAgent(agent.id);
  assert.equal(after.behaviorScriptPC.phase, 'p1_manage', 'free-text scripts must not drift by document order on todo completion');
  assert.equal(after.chainDepthReset, false, 'no PC advance happened, so no chain refresh was armed');
});

test('todo-complete auto-advance selects a structured branch instead of document order', async () => {
  let { agentManager } = createDbBackedManager();
  let agent = await agentManager.createAgent({ name: 'Worker', pluginID: 'predicate-agent' });
  let todoStore = createTodoStore();
  let source = [
    'SCRIPT all_done_jump',
    '',
    'phase p1_start {',
    '  >>>Work.<<<',
    '  branch {',
    '    @todos.allComplete -> goto p3_done',
    '    "work remains" -> continue',
    '  }',
    '}',
    '',
    'phase p2_never {',
    '  >>>Middle.<<<',
    '  branch {',
    '    "next" -> goto p3_done',
    '  }',
    '}',
    '',
    'phase p3_done {',
    '  >>>Done.<<<',
    '  branch {',
    '    "again" -> goto p1_start',
    '  }',
    '}',
    '',
  ].join('\n');
  await agentManager.updateAgentScript(agent.id, source, { ir: compileScriptSource(source) });
  let added = await todoStore.addItem(agent.id, 'root', { title: 'Only step', focus: true });
  let record = await agentManager.getAgent(agent.id);
  let context = {
    agent: record,
    session: { id: 'root' },
    agentManager,
    agentTodoStore: todoStore,
    services: { agentManager, agentTodoStore: todoStore },
    frameRuntime: null,
  };
  let completed = await new TodoCompleteTool(context).execute({ id: added.items[0].id });

  assert.equal(completed.items[0].status, 'complete');
  let after = await agentManager.getAgent(agent.id);
  assert.equal(after.behaviorScriptPC.phase, 'p3_done', 'allComplete predicate jumps over p2_never');
});
