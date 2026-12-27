'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { nextStallGuardState, STALL_LAP_LIMIT } from '../../../src/core/scripts/stall-guard.mjs';
import { AgentManager } from '../../../src/core/agents/agent-manager.mjs';
import { AgentInterface, PluginRegistry } from '../../../src/core/plugins/index.mjs';
import { compileScriptSource } from '../../../src/core/scripts/script-compiler.mjs';
import { createLoopTools } from '../../../src/core/plugins/agent-loop-tools.mjs';
import { createLoopState } from '../../../src/core/plugins/agent-loop-state.mjs';

// P6 slice (f) (plan section 7 P6, section 12.4): progress = proof-passing
// ACCEPTED todos per outer lap. N consecutive zero-acceptance laps => the
// guard reports stalled with a visible notice and an owner question — no
// matter how much todo churn happened. Intra-lap: the streak refreshes on
// every PC advance, so stopped inner loops trip it too (wiring note: the
// guard state rides the agent record and advances with the PC).

const SOURCE = [
  'SCRIPT stall_demo',
  'events {',
  '  endTurn -> "n"',
  '}',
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

test('guard: zero-acceptance laps accumulate, positive laps reset', () => {
  let s = nextStallGuardState(null, { lap: 1, acceptCount: 0 });
  assert.equal(s.zeroAcceptStreak, 1);
  assert.equal(s.stalled, false);
  s = nextStallGuardState(s, { lap: 2, acceptCount: 0 });
  assert.equal(s.zeroAcceptStreak, 2);
  assert.equal(s.stalled, false);
  s = nextStallGuardState(s, { lap: 3, acceptCount: 0 });
  assert.equal(s.zeroAcceptStreak, 3);
  assert.equal(s.stalled, true);
  s = nextStallGuardState(s, { lap: 4, acceptCount: 2 });
  assert.equal(s.zeroAcceptStreak, 0);
  assert.equal(s.stalled, false);
  assert.equal(s.acceptCount, 2);
});

test('guard: limit is explicit and configurable', () => {
  assert.equal(STALL_LAP_LIMIT, 3);
  let s = null;
  s = nextStallGuardState(s, { lap: 1, acceptCount: 0, limit: 1 });
  assert.equal(s.stalled, true);
});

class StallTestProvider extends AgentInterface {
  static pluginID = 'stall-test';
  static displayName = 'Stall Test';
  static description = 'Provider for stall-guard plumbing tests';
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
  pluginRegistry.registerAgentProvider('stall-test', StallTestProvider);
  return new AgentManager({ pluginRegistry, agentStore: createMemoryStore() });
}

function todosWithDone(count) {
  return {
    async getTodoState() {
      return { items: [ ...Array(count).keys() ].map((i) => ({ id: `t${i}`, status: 'complete' })) };
    },
  };
}

test('next-step reports a stall notice after N zero-acceptance laps', async () => {
  let manager = createManager();
  let agent = await manager.createAgent({ name: 'S', pluginID: 'stall-test' });
  await manager.updateAgentScript(agent.id, 'SCRIPT stall_demo', { ir: compileScriptSource(SOURCE) });
  let ctx = {
    services: { agentManager: manager, agentTodoStore: todosWithDone(0) },
    agent: { id: agent.id },
    session: { id: 'session_1' },
    isCoordinator: false,
  };
  let tools = createLoopTools(createLoopState(), ctx);
  let r1 = await tools['next-step']({});
  let r2 = await tools['next-step']({});
  assert.equal(r1.stall, undefined);
  assert.equal(r2.stall, undefined);
  let r3 = await tools['next-step']({});
  assert.equal(r3.content.phase, 'p2');
  assert.equal(r3.content.lap, 2);
  assert.ok(r3.stall, 'third zero-acceptance lap must stall');
  assert.equal(r3.stall.streak, STALL_LAP_LIMIT);
  assert.match(r3.stall.notice, /question/i);
});

test('next-step stays quiet when todos are being accepted, and without a store', async () => {
  let manager = createManager();
  let agent = await manager.createAgent({ name: 'S', pluginID: 'stall-test' });
  await manager.updateAgentScript(agent.id, 'SCRIPT stall_demo', { ir: compileScriptSource(SOURCE) });
  // P6 defect 3: this case used to hold the completed count FIXED at 5 and
  // assert the guard never fired. A frozen total means nothing is being
  // accepted, so that expectation pinned the bug rather than the contract.
  // Genuine acceptance is a RISING total between advances.
  let accepting = createLoopTools(createLoopState(), {
    services: {
      agentManager: manager,
      agentTodoStore: {
        async getTodoState() {
          return { items: [ ...Array(complete).keys() ].map((i) => ({ id: `t${i}`, status: 'complete' })) };
        },
      },
    },
    agent: { id: agent.id },
    session: { id: 'session_1' },
    isCoordinator: false,
  });
  let complete = 5;
  for (let i = 0; i < 6; i++) {
    complete += 1;
    let r = await accepting['next-step']({});
    assert.equal(r.stall, undefined, `lap ${i} accepted work and must not stall`);
  }
  let noStore = createLoopTools(createLoopState(), {
    services: { agentManager: manager },
    agent: { id: agent.id },
    session: { id: 'session_1' },
    isCoordinator: false,
  });
  for (let i = 0; i < 4; i++) {
    let r = await noStore['next-step']({});
    assert.equal(r.stall, undefined);
  }
});
