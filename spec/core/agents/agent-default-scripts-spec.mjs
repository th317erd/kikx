'use strict';

// Owner Vision 2026-12-21 (§3.1, §3.1.1):
// - all bots get default agentic scripts by default: coordinator-flagged
//   agents get coordinator-default, workers get worker-default;
// - omitted vs explicit clear are distinct: omitted => role default, explicit
//   null/'' => "just a bot" (origin 'none', no auto re-default);
// - provenance `behaviorScriptOrigin` marks an untouched default vs custom;
// - toggling the Coordinator Checkbox swaps the matching template ONLY while
//   the current script is still an untouched default.

import assert from 'node:assert/strict';
import test from 'node:test';

import { AgentManager } from '../../../src/core/agents/agent-manager.mjs';
import { AgentInterface, PluginRegistry } from '../../../src/core/plugins/index.mjs';
import { AgentCreateTool, AgentUpdateTool } from '../../../src/core/tools/index.mjs';
import { setAgentBehaviorScript } from '../../../src/core/plugins/agent-self-tools.mjs';
import { registerBuiltInTagDefinitions, TagsStore } from '../../../src/core/tags/index.mjs';
import { getBehaviorScript } from '../../../src/core/scripts/script-registry.mjs';
import { FakeAeorDBClient } from '../database/fake-aeordb-client.mjs';

class DefaultScriptProvider extends AgentInterface {
  static pluginID = 'default-script-agent';
  static displayName = 'Default Script Agent';
  static configFields = [];
}

function createManager() {
  let db = new FakeAeorDBClient();
  let registry = new PluginRegistry({ logger: { warn() {} } });
  registry.registerAgentProvider('default-script-agent', DefaultScriptProvider);
  registerBuiltInTagDefinitions(registry);
  let tagsStore = new TagsStore({ db, pluginRegistry: registry });
  let agentManager = new AgentManager({ db, pluginRegistry: registry, tagsStore });
  return { agentManager, db, registry };
}

const WORKER = getBehaviorScript('worker-default');
const COORDINATOR = getBehaviorScript('coordinator-default');

test('a new worker gets worker-default with compiled IR, initialized PC, and default-worker origin', async () => {
  let { agentManager } = createManager();
  let agent = await agentManager.createAgent({ name: 'Worker', pluginID: 'default-script-agent' });

  assert.equal(agent.behaviorScript, WORKER.script);
  assert.equal(agent.behaviorScriptOrigin, 'default-worker');
  assert.ok(agent.behaviorScriptIR && Array.isArray(agent.behaviorScriptIR.phases));
  assert.deepEqual(agent.behaviorScriptIR.phases.map((phase) => phase.id), WORKER.ir.phases.map((phase) => phase.id));
  assert.equal(agent.behaviorScriptPC.phase, WORKER.ir.phases[0].id);
  assert.ok(agent.behaviorScriptCompiledAt);
});

test('a new coordinator-flagged agent gets coordinator-default with default-coordinator origin', async () => {
  let { agentManager } = createManager();
  let agent = await agentManager.createAgent({
    name: 'Coord',
    pluginID: 'default-script-agent',
    isCoordinator: true,
  });

  assert.equal(agent.behaviorScript, COORDINATOR.script);
  assert.equal(agent.behaviorScriptOrigin, 'default-coordinator');
  assert.equal(agent.behaviorScriptIR.phases.length, COORDINATOR.ir.phases.length);
  assert.equal(agent.behaviorScriptPC.phase, COORDINATOR.ir.phases[0].id);
});

test('explicit empty/null behaviorScript creates a "just a bot" (no script, origin none)', async () => {
  let { agentManager } = createManager();
  for (let value of [ '', null ]) {
    let agent = await agentManager.createAgent({
      name: `Bot-${String(value)}`,
      pluginID: 'default-script-agent',
      behaviorScript: value,
    });
    assert.equal(agent.behaviorScript, '');
    assert.equal(agent.behaviorScriptOrigin, 'none');
    assert.equal(agent.behaviorScriptIR, null);
    assert.equal(agent.behaviorScriptPC, null);
  }
});

test('explicit custom source compiles, validates, and records origin custom', async () => {
  let { agentManager } = createManager();
  let source = 'SCRIPT mine\n\nphase 1_own {\n  >>>mine<<<\n  branch {\n    "done" -> goto 1_own\n  }\n}\nEND\n';
  let agent = await agentManager.createAgent({
    name: 'Custom',
    pluginID: 'default-script-agent',
    behaviorScript: source,
  });

  assert.equal(agent.behaviorScript, source);
  assert.equal(agent.behaviorScriptOrigin, 'custom');
  assert.equal(agent.behaviorScriptIR.phases[0].id, '1_own');
  assert.equal(agent.behaviorScriptPC.phase, '1_own');
});

test('an explicit template source text records the matching default origin', async () => {
  let { agentManager } = createManager();
  let worker = await agentManager.createAgent({
    name: 'Explicit Worker',
    pluginID: 'default-script-agent',
    behaviorScript: WORKER.script,
  });
  assert.equal(worker.behaviorScriptOrigin, 'default-worker');

  let coordinator = await agentManager.createAgent({
    name: 'Explicit Coordinator',
    pluginID: 'default-script-agent',
    behaviorScript: COORDINATOR.script,
  });
  assert.equal(coordinator.behaviorScriptOrigin, 'default-coordinator');
});

test('an uncompilable explicit script is refused at create with status 400', async () => {
  let { agentManager } = createManager();
  await assert.rejects(
    () => agentManager.createAgent({
      name: 'Broken',
      pluginID: 'default-script-agent',
      behaviorScript: 'not a script at all',
    }),
    (error) => /could not be compiled/i.test(error.message) && error.status === 400,
  );
});

test('toggling isCoordinator swaps an untouched default to the role template and back', async () => {
  let { agentManager } = createManager();
  let agent = await agentManager.createAgent({ name: 'Switch', pluginID: 'default-script-agent' });
  assert.equal(agent.behaviorScriptOrigin, 'default-worker');

  let promoted = await agentManager.updateAgent(agent.id, { isCoordinator: true });
  assert.equal(promoted.behaviorScript, COORDINATOR.script);
  assert.equal(promoted.behaviorScriptOrigin, 'default-coordinator');
  assert.equal(promoted.behaviorScriptIR.phases.length, COORDINATOR.ir.phases.length);

  let demoted = await agentManager.updateAgent(agent.id, { isCoordinator: false });
  assert.equal(demoted.behaviorScript, WORKER.script);
  assert.equal(demoted.behaviorScriptOrigin, 'default-worker');
  assert.deepEqual(
    demoted.behaviorScriptIR.phases.map((phase) => phase.id),
    WORKER.ir.phases.map((phase) => phase.id),
  );
});

test('toggling isCoordinator never overwrites a custom or cleared script', async () => {
  let { agentManager } = createManager();
  let customSource = 'SCRIPT mine\n\nphase 1_own {\n  >>>mine<<<\n  branch {\n    "done" -> goto 1_own\n  }\n}\nEND\n';

  let custom = await agentManager.createAgent({
    name: 'CustomToggle',
    pluginID: 'default-script-agent',
    behaviorScript: customSource,
  });
  let toggled = await agentManager.updateAgent(custom.id, { isCoordinator: true });
  assert.equal(toggled.behaviorScript, customSource);
  assert.equal(toggled.behaviorScriptOrigin, 'custom');
  assert.equal(toggled.isCoordinator, true);

  let cleared = await agentManager.createAgent({
    name: 'ClearedToggle',
    pluginID: 'default-script-agent',
    behaviorScript: '',
  });
  let clearedToggle = await agentManager.updateAgent(cleared.id, { isCoordinator: true });
  assert.equal(clearedToggle.behaviorScript, '');
  assert.equal(clearedToggle.behaviorScriptOrigin, 'none');
});

test('updateAgent with a behaviorScript source compiles it and sets origin; invalid source is refused', async () => {
  let { agentManager } = createManager();
  let agent = await agentManager.createAgent({ name: 'Updater', pluginID: 'default-script-agent' });

  let source = 'SCRIPT updated\n\nphase 1_edit {\n  >>>edit<<<\n  branch {\n    "loop" -> goto 1_edit\n  }\n}\nEND\n';
  let updated = await agentManager.updateAgent(agent.id, { behaviorScript: source });
  assert.equal(updated.behaviorScript, source);
  assert.equal(updated.behaviorScriptOrigin, 'custom');
  assert.equal(updated.behaviorScriptIR.phases[0].id, '1_edit');

  await assert.rejects(
    () => agentManager.updateAgent(agent.id, { behaviorScript: 'broken(' }),
    (error) => error.status === 400,
  );
  let still = await agentManager.getAgent(agent.id);
  assert.equal(still.behaviorScript, source, 'a refused update leaves the stored script intact');

  let cleared = await agentManager.updateAgent(agent.id, { behaviorScript: '' });
  assert.equal(cleared.behaviorScript, '');
  assert.equal(cleared.behaviorScriptOrigin, 'none');
  assert.equal(cleared.behaviorScriptIR, null);
});

test('updateAgentScript clears with empty/null and records origin none', async () => {
  let { agentManager } = createManager();
  let agent = await agentManager.createAgent({ name: 'ScriptClear', pluginID: 'default-script-agent' });

  let cleared = await agentManager.updateAgentScript(agent.id, null);
  assert.equal(cleared.behaviorScript, '');
  assert.equal(cleared.behaviorScriptOrigin, 'none');
  assert.equal(cleared.behaviorScriptIR, null);
});

test('script-set accepts null to fully clear the script (just a bot)', async () => {
  let { agentManager } = createManager();
  let agent = await agentManager.createAgent({ name: 'SelfClear', pluginID: 'default-script-agent' });

  let cleared = await setAgentBehaviorScript(
    { behaviorScript: null },
    { agent: { id: agent.id }, services: { agentManager }, agentManager },
  );
  assert.equal(cleared.content.behaviorScript, '');

  let stored = await agentManager.getAgent(agent.id);
  assert.equal(stored.behaviorScript, '');
  assert.equal(stored.behaviorScriptOrigin, 'none');
  assert.equal(stored.behaviorScriptIR, null);
});

test('script-set with a template scriptID materializes the template and origin', async () => {
  let { agentManager } = createManager();
  let agent = await agentManager.createAgent({
    name: 'TemplateSelf',
    pluginID: 'default-script-agent',
    behaviorScript: '',
  });

  await setAgentBehaviorScript(
    { scriptID: 'worker-default' },
    { agent: { id: agent.id }, services: { agentManager }, agentManager },
  );
  let stored = await agentManager.getAgent(agent.id);
  assert.equal(stored.behaviorScript, WORKER.script);
  assert.equal(stored.behaviorScriptOrigin, 'default-worker');
  assert.ok(stored.behaviorScriptIR);
});

test('agent-create tool omits behaviorScript when unspecified so the role default applies', async () => {
  let { agentManager } = createManager();
  let tool = new AgentCreateTool({ agentManager, services: { agentManager } });
  let result = await tool.execute({ name: 'ToolWorker', pluginID: 'default-script-agent' });
  assert.equal(result.agent.behaviorScript, WORKER.script);
  assert.equal(result.agent.behaviorScriptOrigin, 'default-worker');
  assert.equal(result.agent.isCoordinator, false);

  let coordTool = await tool.execute({
    name: 'ToolCoordinator',
    pluginID: 'default-script-agent',
    isCoordinator: true,
  });
  assert.equal(coordTool.agent.behaviorScript, COORDINATOR.script);
  assert.equal(coordTool.agent.behaviorScriptOrigin, 'default-coordinator');
  assert.equal(coordTool.agent.isCoordinator, true);
});

test('agent-update tool compiles behaviorScript changes via the same door', async () => {
  let { agentManager } = createManager();
  let agent = await agentManager.createAgent({ name: 'ToolUpdate', pluginID: 'default-script-agent' });
  let tool = new AgentUpdateTool({ agentManager, services: { agentManager } });
  await assert.rejects(
    () => tool.execute({ agent: agent.id, behaviorScript: 'broken(' }),
  );
  let unchanged = await agentManager.getAgent(agent.id);
  assert.equal(unchanged.behaviorScript, WORKER.script);
});
