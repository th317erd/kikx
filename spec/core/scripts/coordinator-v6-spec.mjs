'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { getBehaviorScript, listBehaviorScripts } from '../../../src/core/scripts/script-registry.mjs';
import { validateScriptIR } from '../../../src/core/scripts/script-ir.mjs';
import { AgentManager } from '../../../src/core/agents/agent-manager.mjs';
import { AgentInterface, PluginRegistry } from '../../../src/core/plugins/index.mjs';
import { createLoopTools, setAgentBehaviorScript } from '../../../src/core/plugins/agent-loop-tools.mjs';
import { createLoopState } from '../../../src/core/plugins/agent-loop-state.mjs';
import { refuseScriptedEndTurn } from '../../../src/core/agents/turn-completion.mjs';
import { buildStartBrief } from '../../../src/core/plugins/agent-brief-template.mjs';

// P6 slice (h) (plan section 7 P6, section 12.5): coordinator_v6 ships as a
// registry library entry whose six-phase source compiles through the
// deterministic compiler and validates — then materializes end to end:
// script-set by id stores source + IR + PC, movement walks all six phases,
// the end-turn refusal comes from the script's own global handler, and the
// brief carries cursor + Vision + Mission. This spec IS the P6 pipeline.

const PHASES = [ '1_set_vision', '2_plan_mission', '3_confirm_plan', '4_implement', '5_prove', '6_check_vision' ];

class V6TestProvider extends AgentInterface {
  static pluginID = 'v6-test';
  static displayName = 'V6 Test';
  static description = 'Provider for coordinator-v6 demo tests';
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
  pluginRegistry.registerAgentProvider('v6-test', V6TestProvider);
  return new AgentManager({ pluginRegistry, agentStore: createMemoryStore() });
}

test('registry lists coordinator-v6 and its source compiles to valid six-phase IR', () => {
  assert.ok(listBehaviorScripts().some((entry) => entry.id === 'coordinator-v6'));
  let template = getBehaviorScript('coordinator-v6');
  assert.ok(template, 'template must resolve');
  assert.ok(template.script.includes('SCRIPT coordinator_v6'));
  let validation = validateScriptIR(template.ir);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));
  assert.deepEqual(validation.labels, PHASES);
});

test('script-set by id materializes source, IR, and the phase-1 cursor', async () => {
  let manager = createManager();
  let agent = await manager.createAgent({ name: 'Coord', pluginID: 'v6-test' });
  let ctx = { services: { agentManager: manager }, agent: { id: agent.id }, isCoordinator: true };
  let result = await setAgentBehaviorScript({ scriptID: 'coordinator-v6' }, ctx);
  assert.equal(result.action, 'script-set');
  assert.equal(result.content.scriptID, 'coordinator-v6');
  let stored = await manager.getAgent(agent.id);
  assert.ok(stored.behaviorScript.includes('SCRIPT coordinator_v6'));
  assert.equal(stored.behaviorScriptIR.phases.length, 6);
  assert.equal(stored.behaviorScriptPC.phase, '1_set_vision');
  assert.equal(stored.behaviorScriptPC.lap, 1);
});

test('movement walks all six phases and wraps to lap 2', async () => {
  let manager = createManager();
  let agent = await manager.createAgent({ name: 'Coord', pluginID: 'v6-test' });
  await setAgentBehaviorScript({ scriptID: 'coordinator-v6' }, {
    services: { agentManager: manager },
    agent: { id: agent.id },
    isCoordinator: true,
  });
  let tools = createLoopTools(createLoopState(), {
    services: { agentManager: manager },
    agent: { id: agent.id },
    isCoordinator: true,
  });
  let seen = [];
  for (let i = 0; i < 6; i++) {
    let r = await tools['next-step']({});
    seen.push(r.content.phase);
  }
  assert.deepEqual(seen, PHASES.slice(1).concat([ '1_set_vision' ]));
  let final = await manager.getAgent(agent.id);
  assert.equal(final.behaviorScriptPC.phase, '1_set_vision');
  assert.equal(final.behaviorScriptPC.lap, 2);
});

test('the end-turn refusal is the scripts own global handler text', async () => {
  let manager = createManager();
  let agent = await manager.createAgent({ name: 'Coord', pluginID: 'v6-test' });
  await setAgentBehaviorScript({ scriptID: 'coordinator-v6' }, {
    services: { agentManager: manager },
    agent: { id: agent.id },
    isCoordinator: true,
  });
  let stored = await manager.getAgent(agent.id);
  let message = refuseScriptedEndTurn({ agent: stored, reason: 'done' });
  assert.equal(typeof message, 'string');
  assert.match(message, /question-create/);
  assert.match(message, /not complete/i);
  assert.equal(refuseScriptedEndTurn({ agent: stored, reason: 'blocked' }), null);
});

test('the brief carries cursor, Vision, and Mission for a v6 agent', async () => {
  let manager = createManager();
  let agent = await manager.createAgent({
    name: 'Coord',
    pluginID: 'v6-test',
    vision: 'Ship the whole suite.',
    mission: 'Implement the Auth system.',
  });
  await setAgentBehaviorScript({ scriptID: 'coordinator-v6' }, {
    services: { agentManager: manager },
    agent: { id: agent.id },
    isCoordinator: true,
  });
  let stored = await manager.getAgent(agent.id);
  let text = buildStartBrief({ agent: stored, pluginRegistry: { listPromptSections: () => [] } }).text;
  assert.match(text, /Cursor — phase: 1_set_vision \(lap 1\)/);
  assert.match(text, /Vision \(the whole project\): Ship the whole suite\./);
  assert.match(text, /Mission \(the current implementation focus\): Implement the Auth system\./);
  assert.ok(text.includes('Your Vision lives in your record field.'), 'phase prose rides the cursor');
});

// Defect 7 applied to v6 (2026-12-01). v6 is the template the owner's live
// coordinator bots actually run, and it carried the same blind spot: an endTurn
// line that blamed the PHASE when the real cause was an unpermitted REASON, and
// no prose anywhere naming a permitted exit. A refused agent receives only this
// text, so if the exits are not in it, the agent cannot learn them from the loop.
test('the v6 end-turn refusal names the permitted exits', async () => {
  let manager = createManager();
  let agent = await manager.createAgent({ name: 'Coord', pluginID: 'v6-test' });
  await setAgentBehaviorScript({ scriptID: 'coordinator-v6' }, {
    services: { agentManager: manager },
    agent: { id: agent.id },
    isCoordinator: true,
  });
  let stored = await manager.getAgent(agent.id);
  let message = refuseScriptedEndTurn({ agent: stored, reason: 'paused-for-now' });
  assert.equal(typeof message, 'string');
  assert.match(message, /responding-to-user/, 'v6 must name the answer-the-user exit');
  assert.match(message, /task-complete/, 'v6 must name the done exit and its condition');
  assert.match(message, /blocked/, 'v6 must name the blocker exit');
  assert.match(message, /summary|reply/i, 'the reply itself is the evidence; say so');
  assert.doesNotMatch(message, /you are at your active phase/, 'the misdiagnosis must not come back');
});
