'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { AgentManager } from '../../../src/core/agents/agent-manager.mjs';
import { AgentInterface, PluginRegistry } from '../../../src/core/plugins/index.mjs';
import { setAgentBehaviorScript } from '../../../src/core/plugins/agent-loop-tools.mjs';
import { AGENT_TOOL_DEFINITIONS } from '../../../src/core/plugins/agent-tool-definitions.mjs';

// P6 defects 1 and 4 (docs/reports/2026-12-01-agentic-scripts-p6-defect-report.md):
//
// Defect 1 — free-text script-set never compiled. The tool read
// `input.ir ?? input.behaviorScriptIR ?? templateIR`, so unless the caller
// hand-supplied an IR (a thing no agent can do: the schema is
// additionalProperties:false and advertises no `ir`), the source was stored
// with IR/PC null and SUCCESS was returned. next-step then threw on the next
// turn. An agent asked to write its own script got a record advertising a
// script that could never execute.
//
// Defect 4 — the recovery message told the agent to "script-set the source with
// IR first", an input the schema forbids. The advertised recovery was
// unperformable.
//
// Contract fixed here: the TOOL compiles. Source is authoritative and the IR is
// derived from it, so the tool must never persist executability it did not
// establish. Non-compilable free text is refused with the compiler's own
// message. A library template keeps using the registry IR it shipped with, and
// an explicitly supplied IR still wins (the manager validates it).

class CompileTestProvider extends AgentInterface {
  static pluginID = 'compile-test';
  static displayName = 'Compile Test';
  static description = 'Provider for script-set compilation tests';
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
      if (!agent)
        throw new Error(`missing ${id}`);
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
  pluginRegistry.registerAgentProvider('compile-test', CompileTestProvider);
  return new AgentManager({
    pluginRegistry,
    agentStore: createMemoryStore(),
  });
}

async function createScriptedAgent() {
  let manager = createManager();
  let agent = await manager.createAgent({ name: 'Scripted', pluginID: 'compile-test', behaviorScript: '' });
  return { manager, agent, context: { services: { agentManager: manager }, agent: { id: agent.id } } };
}

// Compilable AGIS source: two phases, both reachable, no dangling labels.
const COMPILABLE = `SCRIPT authored_by_agent

>>>Work the list; each turn reads the focus.<<<

phase 1_assign {
  >>>Create the todos this stroke needs.<<<
  branch {
    "Focus is assign" -> goto 1_assign
    "Focus is something else" -> goto 2_monitor
  }
}

phase 2_monitor {
  >>>Measure the workers.<<<
  branch {
    "Focus is monitor" -> goto 2_monitor
    "Focus is something else" -> goto 1_assign
  }
}
`;

const EXPLICIT_IR = {
  version: 1,
  events: { endTurn: { say: 'execution incomplete — ask with question-create, then continue' } },
  phases: [
    {
      id: 'explicit',
      branch: [ { when: 'always', then: [ { goto: 'explicit' } ] } ],
    },
  ],
};

test('defect 1: script-set compiles free text and stores an executable IR', async () => {
  let { manager, agent, context } = await createScriptedAgent();

  let result = await setAgentBehaviorScript({ behaviorScript: COMPILABLE }, context);

  assert.equal(result.action, 'script-set');
  assert.equal(result.content.irValidated, true, 'the tool reports the IR it established');

  let stored = await manager.getAgent(agent.id);
  // normalizeOptionalPromptString has always trimmed; that is pre-existing
  // behaviour, not part of this fix, so assert the content and not the
  // trailing newline.
  assert.equal(stored.behaviorScript, COMPILABLE.trim(), 'source is preserved');
  assert.ok(stored.behaviorScriptIR, 'free text must compile — IR must not be null');
  assert.deepEqual(
    stored.behaviorScriptIR.phases.map((phase) => phase.id),
    [ '1_assign', '2_monitor' ],
  );
  assert.ok(stored.behaviorScriptCompiledAt, 'compilation is stamped');
  assert.equal(stored.behaviorScriptPC?.phase, '1_assign', 'the cursor starts at phase 1');
});

test('defect 1: the compiled script is steppable — next-step does not throw', async () => {
  let { manager, agent, context } = await createScriptedAgent();
  await setAgentBehaviorScript({ behaviorScript: COMPILABLE }, context);

  // The whole point of defect 1: a stored-but-unexecutable script passed
  // script-set and then failed on the first step of the next turn.
  let advanced = await manager.advanceAgentScriptPC(agent.id);
  assert.equal(advanced.phase, '2_monitor');
  let stored = await manager.getAgent(agent.id);
  assert.equal(stored.behaviorScriptPC.phase, '2_monitor', 'the cursor moved and persisted');
});

test('defect 1: non-compilable free text is refused with the compiler message', async () => {
  let { manager, agent, context } = await createScriptedAgent();

  await assert.rejects(
    () => setAgentBehaviorScript({ behaviorScript: 'Just do good work, carefully.' }, context),
    /SCRIPT <name>/,
    'the refusal must carry the compiler error, not a vague rejection',
  );

  let stored = await manager.getAgent(agent.id);
  assert.equal(stored.behaviorScript, '', 'a refused set writes nothing');
});

test('defect 1: free text that parses but cannot execute is also refused', async () => {
  let { manager, agent, context } = await createScriptedAgent();

  // Valid prologue, zero phases: the parser rejects it downstream.
  await assert.rejects(
    () => setAgentBehaviorScript({ behaviorScript: 'SCRIPT empty\n\n>>>nothing to do<<<' }, context),
    /at least one phase/,
  );

  let stored = await manager.getAgent(agent.id);
  assert.equal(stored.behaviorScript, '');
});

test('defect 1: a dangling goto in authored text is refused, so bad IR never lands', async () => {
  let { manager, agent, context } = await createScriptedAgent();
  let dangling = `SCRIPT bad\n\nphase 1_a {\n  >>>go<<<\n  branch {\n    "always" -> goto 2_missing\n  }\n}\n`;

  await assert.rejects(
    () => setAgentBehaviorScript({ behaviorScript: dangling }, context),
    /unknown label/i,
  );

  let stored = await manager.getAgent(agent.id);
  assert.equal(stored.behaviorScript, '');
  assert.equal(stored.behaviorScriptIR, null);
});

// Controls: the paths that already worked must keep working.
test('control: script-set by template id still materializes the registry IR', async () => {
  let { manager, agent, context } = await createScriptedAgent();

  let result = await setAgentBehaviorScript({ scriptID: 'coordinator-v6' }, context);

  assert.equal(result.content.scriptID, 'coordinator-v6');
  let stored = await manager.getAgent(agent.id);
  assert.equal(stored.behaviorScriptIR.phases.length, 6);
  assert.equal(stored.behaviorScriptPC.phase, '1_set_vision');
});

test('control: an explicitly supplied IR still wins over compilation', async () => {
  let { manager, agent, context } = await createScriptedAgent();

  await setAgentBehaviorScript({ behaviorScript: 'SCRIPT hand_supplied', ir: EXPLICIT_IR }, context);

  let stored = await manager.getAgent(agent.id);
  assert.deepEqual(stored.behaviorScriptIR.phases.map((phase) => phase.id), [ 'explicit' ]);
});

test('control: an empty behaviorScript still clears the script', async () => {
  let { manager, agent, context } = await createScriptedAgent();
  await setAgentBehaviorScript({ behaviorScript: COMPILABLE }, context);

  let cleared = await setAgentBehaviorScript({ behaviorScript: '' }, context);
  assert.equal(cleared.content.irValidated, undefined, 'a clear reports no validated IR');

  let stored = await manager.getAgent(agent.id);
  assert.equal(stored.behaviorScript, '');
  assert.equal(stored.behaviorScriptIR, null);
  assert.equal(stored.behaviorScriptPC, null);
});

test('control: omitting the source entirely is still an error', async () => {
  let { context } = await createScriptedAgent();

  await assert.rejects(
    () => setAgentBehaviorScript({}, context),
    /requires behaviorScript text or a scriptID/,
    'the clear path must not be reachable by simply leaving the field out',
  );
});

test('defect 4: the script-set schema accepts the ir its recovery message demands', () => {
  let definition = AGENT_TOOL_DEFINITIONS.find((entry) => entry.name === 'script-set');
  assert.ok(definition, 'script-set must be advertised');

  let properties = definition.parameters.properties;
  assert.ok(
    properties.ir,
    'next-step tells the agent to "script-set the source with IR first"; '
    + 'additionalProperties:false made that instruction impossible to follow',
  );
  assert.equal(properties.ir.type, 'object');

  // The schema must not advertise free-text compilation as an optional extra:
  // it is the only path an agent can take, so behaviorScript must stay.
  assert.ok(properties.behaviorScript);
  assert.equal(definition.parameters.additionalProperties, false);
});
