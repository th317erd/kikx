'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveScriptEvent } from '../../../src/core/scripts/script-events.mjs';
import { refuseScriptedEndTurn } from '../../../src/core/agents/turn-completion.mjs';
import { compileScriptSource } from '../../../src/core/scripts/script-compiler.mjs';
import { AgentManager } from '../../../src/core/agents/agent-manager.mjs';
import { AgentInterface, PluginRegistry } from '../../../src/core/plugins/index.mjs';
import { createLoopTools } from '../../../src/core/plugins/agent-loop-tools.mjs';
import { createLoopState } from '../../../src/core/plugins/agent-loop-state.mjs';

// P6 slice (c) (plan section 7 P6, section 12.2(7)): the event layer —
// phase-local handler wins, then script-global, then per-event fallback.
// The end-turn refusal is READ FROM SCRIPT CONTENT (the teleprompter rule);
// todoListEmpty surfaces from next-step when the target's todo list is empty.

const SOURCE = [
  'SCRIPT events_demo',
  '',
  'events {',
  '  endTurn -> "GLOBAL: execution is not complete — continue."',
  '  userResponded -> "GLOBAL: fold the answer in."',
  '}',
  '',
  'phase p1 {',
  '  branch {',
  '    "always" -> goto p2',
  '  }',
  '  events {',
  '    endTurn -> "PHASE1: not done here — keep going."',
  '    todoListEmpty -> "PHASE1: no todos left — prove or plan."',
  '  }',
  '}',
  '',
  'phase p2 {',
  '  branch {',
  '    "always" -> goto p1',
  '  }',
  '}',
  '',
].join('\n');

function agentWith(phase) {
  return {
    behaviorScript: 'SCRIPT events_demo',
    behaviorScriptIR: compileScriptSource(SOURCE),
    behaviorScriptPC: { phase, lap: 1, updatedAt: 'x' },
  };
}

test('resolver: phase-local handler wins over global', () => {
  let r = resolveScriptEvent(agentWith('p1'), 'endTurn');
  assert.equal(r.source, 'phase');
  assert.equal(r.say, 'PHASE1: not done here — keep going.');
});

test('resolver: falls back to the script-global handler', () => {
  let r = resolveScriptEvent(agentWith('p2'), 'endTurn');
  assert.equal(r.source, 'global');
  assert.equal(r.say, 'GLOBAL: execution is not complete — continue.');
  let u = resolveScriptEvent(agentWith('p2'), 'userResponded');
  assert.equal(u.source, 'global');
  assert.equal(u.say, 'GLOBAL: fold the answer in.');
});

test('resolver: per-event fallback marker for endTurn, null for undefined events', () => {
  let bare = { behaviorScript: 'SCRIPT legacy', behaviorScriptIR: null, behaviorScriptPC: null };
  let fb = resolveScriptEvent(bare, 'endTurn');
  assert.equal(fb.source, 'fallback');
  assert.equal(resolveScriptEvent(bare, 'todoListEmpty'), null);
  assert.equal(resolveScriptEvent(agentWith('p1'), 'noSuchEvent'), null);
  assert.equal(resolveScriptEvent(agentWith('p2'), 'todoListEmpty'), null);
});

test('end-turn refusal text comes from the script (phase then global)', () => {
  let phaseMsg = refuseScriptedEndTurn({ agent: agentWith('p1'), reason: 'step-complete' });
  assert.equal(phaseMsg, 'PHASE1: not done here — keep going.');
  let globalMsg = refuseScriptedEndTurn({ agent: agentWith('p2'), reason: 'step-complete' });
  assert.equal(globalMsg, 'GLOBAL: execution is not complete — continue.');
  let legacy = refuseScriptedEndTurn({ agent: { behaviorScript: 'SCRIPT legacy' }, reason: 'done' });
  assert.match(legacy, /not complete/i);
  assert.match(legacy, /question-create/);
  assert.equal(refuseScriptedEndTurn({ agent: { behaviorScript: 'SCRIPT legacy', behaviorScriptIR: null }, reason: 'blocked' }), null);
});

class EventTestProvider extends AgentInterface {
  static pluginID = 'event-test';
  static displayName = 'Event Test';
  static description = 'Provider for script-event plumbing tests';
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
    async getAgent(id) {
      return agents.get(id);
    },
    async updateAgent(id, patch) {
      let agent = agents.get(id);
      Object.assign(agent, patch, { updatedAt: 2 });
      return agent;
    },
    async listAgents() {
      return [ ...agents.values() ];
    },
  };
}

function createManager() {
  let pluginRegistry = new PluginRegistry({ logger: { warn() {} } });
  pluginRegistry.registerAgentProvider('event-test', EventTestProvider);
  return new AgentManager({ pluginRegistry, agentStore: createMemoryStore() });
}

test('next-step surfaces todoListEmpty from the script when the list is empty', async () => {
  let manager = createManager();
  let agent = await manager.createAgent({ name: 'E', pluginID: 'event-test' });
  await manager.updateAgentScript(agent.id, 'SCRIPT events_demo', { ir: compileScriptSource(SOURCE) });
  let ctx = {
    services: {
      agentManager: manager,
      agentTodoStore: { async getTodoState() { return { items: [] }; } },
    },
    agent: { id: agent.id },
    session: { id: 'session_1' },
    isCoordinator: false,
  };
  let tools = createLoopTools(createLoopState(), ctx);
  let result = await tools['next-step']({});
  assert.equal(result.content.phase, 'p2');
  assert.equal(result.event, undefined, 'p2 has no todoListEmpty handler');
  // step back to p1 where the handler lives, with an empty list
  let r2 = await tools['next-step']({ to: 'p1' });
  assert.ok(r2.event && r2.event.name === 'todoListEmpty', JSON.stringify(r2));
  assert.equal(r2.event.say, 'PHASE1: no todos left — prove or plan.');
  assert.equal(r2.event.source, 'phase');
});

test('next-step omits the event when todos exist or no store is present', async () => {
  let manager = createManager();
  let agent = await manager.createAgent({ name: 'E', pluginID: 'event-test' });
  await manager.updateAgentScript(agent.id, 'SCRIPT events_demo', { ir: compileScriptSource(SOURCE) });
  let withTodos = createLoopTools(createLoopState(), {
    services: { agentManager: manager, agentTodoStore: { async getTodoState() { return { items: [ { id: 't1' } ] }; } } },
    agent: { id: agent.id },
    session: { id: 'session_1' },
    isCoordinator: false,
  });
  let r1 = await withTodos['next-step']({ to: 'p1' });
  assert.equal(r1.event, undefined);
  let noStore = createLoopTools(createLoopState(), {
    services: { agentManager: manager },
    agent: { id: agent.id },
    session: { id: 'session_1' },
    isCoordinator: false,
  });
  let r2 = await noStore['next-step']({ to: 'p1' });
  assert.equal(r2.event, undefined);
});
