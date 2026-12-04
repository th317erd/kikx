'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { AgentManager } from '../../../src/core/agents/agent-manager.mjs';
import { AgentInterface, PluginRegistry } from '../../../src/core/plugins/index.mjs';
import { buildStartBrief } from '../../../src/core/plugins/agent-brief-template.mjs';
import { compileScriptSource } from '../../../src/core/scripts/script-compiler.mjs';

// P6 slice (e) (plan section 7 P6, section 12.3): Vision + Mission are durable
// agent-record fields carried through the normalizeInput field gate (the
// P5(a) drop class, pinned) and injected into the start brief so a
// coordinator always works off both.

class VisionTestProvider extends AgentInterface {
  static pluginID = 'vision-test';
  static displayName = 'Vision Test';
  static description = 'Provider for vision/mission plumbing tests';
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
  pluginRegistry.registerAgentProvider('vision-test', VisionTestProvider);
  return new AgentManager({ pluginRegistry, agentStore: createMemoryStore() });
}

test('createAgent persists vision and mission', async () => {
  let manager = createManager();
  let agent = await manager.createAgent({
    name: 'C',
    pluginID: 'vision-test',
    vision: 'Ship the whole suite.',
    mission: 'Implement the Auth system.',
  });
  let stored = await manager.getAgent(agent.id);
  assert.equal(stored.vision, 'Ship the whole suite.');
  assert.equal(stored.mission, 'Implement the Auth system.');
});

test('unrelated updates and script-sets preserve vision and mission (field-gate class)', async () => {
  let manager = createManager();
  let agent = await manager.createAgent({
    name: 'C',
    pluginID: 'vision-test',
    vision: 'V original',
    mission: 'M original',
  });
  await manager.updateAgent(agent.id, { name: 'Renamed' });
  await manager.updateAgentScript(agent.id, 'SCRIPT x', {
    ir: compileScriptSource('SCRIPT x\nevents {\n  endTurn -> "n"\n}\nphase p1 {\n  branch {\n    "a" -> continue\n  }\n}\n'),
  });
  let stored = await manager.getAgent(agent.id);
  assert.equal(stored.name, 'Renamed');
  assert.equal(stored.vision, 'V original');
  assert.equal(stored.mission, 'M original');
});

test('targeted updates change one field and empty string clears', async () => {
  let manager = createManager();
  let agent = await manager.createAgent({ name: 'C', pluginID: 'vision-test', vision: 'old', mission: 'keep' });
  await manager.updateAgent(agent.id, { vision: 'new' });
  let stored = await manager.getAgent(agent.id);
  assert.equal(stored.vision, 'new');
  assert.equal(stored.mission, 'keep');
  await manager.updateAgent(agent.id, { vision: '' });
  stored = await manager.getAgent(agent.id);
  assert.equal(stored.vision, '');
});

test('start brief injects Vision and Mission with labels, before the script block', () => {
  let text = buildStartBrief({
    agent: {
      behaviorScript: 'SCRIPT x ... END',
      vision: 'Ship the whole suite.',
      mission: 'Implement the Auth system.',
    },
    pluginRegistry: { listPromptSections: () => [] },
  }).text;
  assert.match(text, /Vision \(the whole project\): Ship the whole suite\./);
  assert.match(text, /Mission \(the current implementation focus\): Implement the Auth system\./);
  assert.ok(text.indexOf('Vision (the whole project)') < text.indexOf('Mission (the current implementation focus)'));
  assert.ok(text.indexOf('Mission (the current implementation focus)') < text.indexOf('--- BEGIN BEHAVIOR SCRIPT ---'));
});

test('brief derives the project Vision when the field is empty, and never derives a Mission', () => {
  // CONTRACT CHANGE, deliberate and owner-driven: this test used to assert
  // that an absent or empty vision field produced NO Vision line at all,
  // which is the opposite of the rule docs/vision.md states — "an empty
  // Vision is a defect, not a default". The brief now derives the project
  // Vision (src/core/agents/project-vision.mjs); a declared field still
  // overrides it and keeps its own label. No derived Mission exists.
  let bare = buildStartBrief({ agent: { behaviorScript: 'SCRIPT x' }, pluginRegistry: { listPromptSections: () => [] } }).text;
  assert.doesNotMatch(bare, /Vision \(the whole project\)/, 'an undeclared Vision must not wear the agent-own label');
  assert.match(bare, /Vision \(derived project vision from docs\/vision\.md\)/, 'an undeclared Vision must derive from the project Vision');
  let cleared = buildStartBrief({ agent: { behaviorScript: 'SCRIPT x', vision: '', mission: '' }, pluginRegistry: { listPromptSections: () => [] } }).text;
  assert.doesNotMatch(cleared, /Vision \(the whole project\)/);
  assert.match(cleared, /Vision \(derived project vision from docs\/vision\.md\)/);
  assert.doesNotMatch(cleared, /Mission \(the current implementation focus\)/, 'Mission stays undeclared when empty — there is no derived Mission');
});
