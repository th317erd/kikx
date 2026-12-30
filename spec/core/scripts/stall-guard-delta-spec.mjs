'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { nextStallGuardState, STALL_LAP_LIMIT } from '../../../src/core/scripts/stall-guard.mjs';
import { AgentManager } from '../../../src/core/agents/agent-manager.mjs';
import { AgentInterface, PluginRegistry } from '../../../src/core/plugins/index.mjs';
import { compileScriptSource } from '../../../src/core/scripts/script-compiler.mjs';
import { createLoopTools } from '../../../src/core/plugins/agent-loop-tools.mjs';
import { createLoopState } from '../../../src/core/plugins/agent-loop-state.mjs';

// P6 defect 3 (docs/reports/2026-12-01-agentic-scripts-p6-defect-report.md):
//
// The guard was fed `todoItems.filter(status === 'complete').length` — a
// CUMULATIVE count of every completed todo in the list. nextStallGuardState
// resets the streak whenever the count is positive, so after a single
// acceptance anywhere in the run's history the streak could never rise again
// and the guard was permanently inert. The old spec asserted exactly that
// ("stays quiet ... with 5 accepted"), which is how a green suite coexisted
// with a dead guard.
//
// The guard must measure ACCEPTANCES PER ADVANCE (a delta), because its stated
// purpose is "N consecutive advances with zero acceptances". Stored state
// carries the previous total so the next advance can tell whether anything was
// actually accepted in between.

const SOURCE = [
  'SCRIPT stall_delta',
  'phase p1 {',
  '  branch {',
  '    "a" -> goto p2',
  '  }',
  '}',
  'phase p2 {',
  '  branch {',
  '    "b" -> goto p1',
  '  }',
  '}',
  '',
].join('\n');

test('guard: a static lifetime total is not progress — delta does not rise', () => {
  let s = nextStallGuardState(null, { lap: 1, acceptCount: 5 });
  assert.equal(s.zeroAcceptStreak, 0, 'first observation has no prior baseline');

  s = nextStallGuardState(s, { lap: 2, acceptCount: 5 });
  assert.equal(s.zeroAcceptStreak, 1, 'the same total means nothing was accepted');

  s = nextStallGuardState(s, { lap: 3, acceptCount: 5 });
  assert.equal(s.zeroAcceptStreak, 2);

  s = nextStallGuardState(s, { lap: 4, acceptCount: 5 });
  assert.equal(s.stalled, true, 'a frozen total must trip the guard');
});

test('guard: a genuine increase is progress and clears the streak', () => {
  let s = nextStallGuardState(null, { lap: 1, acceptCount: 2 });
  s = nextStallGuardState(s, { lap: 2, acceptCount: 2 });
  s = nextStallGuardState(s, { lap: 3, acceptCount: 2 });
  assert.equal(s.zeroAcceptStreak, 2);

  s = nextStallGuardState(s, { lap: 4, acceptCount: 3 });
  assert.equal(s.zeroAcceptStreak, 0, 'one newly accepted todo is progress');
  assert.equal(s.stalled, false);
});

test('guard: the reported count is the per-advance delta, not the total', () => {
  let s = nextStallGuardState(null, { lap: 1, acceptCount: 10 });
  s = nextStallGuardState(s, { lap: 2, acceptCount: 13 });
  assert.equal(s.acceptedSinceLastAdvance, 3);
  assert.equal(s.acceptCount, 13, 'the total is still tracked for the baseline');
});

test('guard: a decreasing total (todos reopened) is not progress', () => {
  let s = nextStallGuardState(null, { lap: 1, acceptCount: 4 });
  s = nextStallGuardState(s, { lap: 2, acceptCount: 1 });
  assert.equal(s.zeroAcceptStreak, 1, 'reopening todos is not an acceptance');
});

class StallDeltaProvider extends AgentInterface {
  static pluginID = 'stall-delta-test';
  static displayName = 'Stall Delta Test';
  static description = 'Provider for stall delta tests';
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
  pluginRegistry.registerAgentProvider('stall-delta-test', StallDeltaProvider);
  return new AgentManager({ pluginRegistry, agentStore: createMemoryStore() });
}

// A todo store whose completed count the test controls between advances.
function mutableTodos(initialComplete) {
  let state = { complete: initialComplete };
  return {
    setComplete(n) {
      state.complete = n;
    },
    async getTodoState() {
      return {
        items: [ ...Array(state.complete).keys() ].map((i) => ({ id: `t${i}`, status: 'complete' })),
      };
    },
  };
}

async function scriptedAgent() {
  let manager = createManager();
  let agent = await manager.createAgent({ name: 'S', pluginID: 'stall-delta-test' });
  await manager.updateAgentScript(agent.id, SOURCE, { ir: compileScriptSource(SOURCE) });
  return { manager, agent };
}

test('next-step trips after N advances with a frozen completed count', async () => {
  let { manager, agent } = await scriptedAgent();
  let store = mutableTodos(4);
  let tools = createLoopTools(createLoopState(), {
    services: { agentManager: manager, agentTodoStore: store },
    agent: { id: agent.id },
    session: { id: 'session_1' },
    isCoordinator: false,
  });

  let r1 = await tools['next-step']({});
  assert.equal(r1.stall, undefined, 'baseline observation');
  let r2 = await tools['next-step']({});
  assert.equal(r2.stall, undefined);
  let r3 = await tools['next-step']({});
  assert.equal(r3.stall, undefined);
  let r4 = await tools['next-step']({});
  assert.ok(r4.stall, 'four advances with no new acceptance must stall');
  assert.equal(r4.stall.streak, STALL_LAP_LIMIT);
  assert.match(r4.stall.notice, /question/i);
});

test('next-step stays quiet while todos keep being accepted', async () => {
  let { manager, agent } = await scriptedAgent();
  let store = mutableTodos(1);
  let tools = createLoopTools(createLoopState(), {
    services: { agentManager: manager, agentTodoStore: store },
    agent: { id: agent.id },
    session: { id: 'session_1' },
    isCoordinator: false,
  });

  let complete = 1;
  for (let i = 0; i < 6; i++) {
    complete += 1;
    store.setComplete(complete);
    let r = await tools['next-step']({});
    assert.equal(r.stall, undefined, `advance ${i} accepted work and must not stall`);
  }
});

test('next-step persists the guard on the agent record, including the baseline', async () => {
  let { manager, agent } = await scriptedAgent();
  let store = mutableTodos(2);
  let tools = createLoopTools(createLoopState(), {
    services: { agentManager: manager, agentTodoStore: store },
    agent: { id: agent.id },
    session: { id: 'session_1' },
    isCoordinator: false,
  });

  await tools['next-step']({});
  let stored = await manager.getAgent(agent.id);
  assert.ok(stored.scriptStallGuard, 'guard state must survive to the next advance');
  assert.equal(stored.scriptStallGuard.acceptCount, 2, 'the baseline total is stored');
});

test('a fresh script-set resets the guard so a new run starts clean', async () => {
  let { manager, agent } = await scriptedAgent();
  let store = mutableTodos(3);
  let tools = createLoopTools(createLoopState(), {
    services: { agentManager: manager, agentTodoStore: store },
    agent: { id: agent.id },
    session: { id: 'session_1' },
    isCoordinator: false,
  });

  for (let i = 0; i < 4; i++)
    await tools['next-step']({});
  let stalled = await manager.getAgent(agent.id);
  assert.equal(stalled.scriptStallGuard.stalled, true);

  await manager.updateAgentScript(agent.id, SOURCE, { ir: compileScriptSource(SOURCE) });
  let fresh = await manager.getAgent(agent.id);
  assert.equal(fresh.scriptStallGuard, null, 'a new run must not inherit the old streak');
});
