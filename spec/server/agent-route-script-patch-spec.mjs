'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { AgentManager } from '../../src/core/agents/agent-manager.mjs';
import { AgentInterface, PluginRegistry } from '../../src/core/plugins/index.mjs';
import { handleAgentRoutes } from '../../src/server/routes/agent-routes.mjs';

// P6 defect 2 (docs/reports/2026-12-01-agentic-scripts-p6-defect-report.md):
//
// PATCH /api/v1/agents/:id called agentManager.updateAgent(id, body) with the
// raw body, so the script fields bypassed updateAgentScript entirely. Three
// consequences, all measured live before this spec existed:
//
//   1. a structurally invalid IR was accepted and persisted (HTTP 200);
//   2. a program counter naming a phase that does not exist was accepted and
//      persisted, so next-step would step from a phantom phase;
//   3. a text-only patch left the PREVIOUS script's IR and PC in place, so the
//      record advertised a compiled script that no longer matched its source.
//
// These are the same class of hole script-set already closed. The route must
// not be a second, weaker door into the same record.

class RouteTestProvider extends AgentInterface {
  static pluginID = 'route-test';
  static displayName = 'Route Test';
  static description = 'Provider for PATCH route tests';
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
  pluginRegistry.registerAgentProvider('route-test', RouteTestProvider);
  return new AgentManager({ pluginRegistry, agentStore: createMemoryStore() });
}

// Minimal request/response doubles: the route reads the body by iterating the
// request and replies through writeJSON, so this exercises the real handler
// rather than a re-implementation of it.
function makeRequest(method, body) {
  let payload = body === undefined ? [] : [ Buffer.from(JSON.stringify(body), 'utf8') ];
  return {
    method,
    async* [Symbol.asyncIterator]() {
      for (const chunk of payload)
        yield chunk;
    },
  };
}

function makeResponse() {
  let state = { statusCode: null, body: null };
  return {
    state,
    writeHead(statusCode) {
      state.statusCode = statusCode;
    },
    end(text) {
      state.body = text ? JSON.parse(text) : null;
    },
    setHeader() {},
    getHeader() {},
  };
}

async function patchAgent(context, agentID, body) {
  let response = makeResponse();
  let handled = await handleAgentRoutes({
    request: makeRequest('PATCH', body),
    response,
    url: new URL(`http://localhost/api/v1/agents/${agentID}`),
    context,
  });
  assert.equal(handled, true, 'the agent route must claim the request');
  return response.state;
}

async function setup() {
  let manager = createManager();
  let agent = await manager.createAgent({ name: 'Scripted', pluginID: 'route-test', behaviorScript: '' });
  let context = {
    require(name) {
      if (name === 'agentManager')
        return manager;
      throw new Error(`unexpected require: ${name}`);
    },
  };
  return { manager, agent, context };
}

const VALID_SOURCE = `SCRIPT route_authored

phase 1_a {
  >>>work<<<
  branch {
    "Focus is a" -> goto 1_a
    "Focus is b" -> goto 2_b
  }
}

phase 2_b {
  >>>finish<<<
  branch {
    "Focus is b" -> goto 2_b
  }
}
`;

const JUNK_IR = {
  version: 1,
  phases: [ { id: 'p1', branch: [ { when: 'always', then: [ { goto: 'DOES_NOT_EXIST' } ] } ] } ],
};

test('defect 2: PATCH with a text script compiles it and establishes the cursor', async () => {
  let { manager, agent, context } = await setup();

  let state = await patchAgent(context, agent.id, { behaviorScript: VALID_SOURCE });
  assert.equal(state.statusCode, 200);

  let stored = await manager.getAgent(agent.id);
  // The tool trims via its own prompt normalizer; the route stores the body
  // as given. Padding is cosmetic, so assert the content, not the whitespace.
  assert.equal(stored.behaviorScript.trim(), VALID_SOURCE.trim());
  assert.ok(stored.behaviorScriptIR, 'PATCH must not persist uncompiled source');
  assert.equal(stored.behaviorScriptIR.phases.length, 2);
  assert.equal(stored.behaviorScriptPC.phase, '1_a');
});

test('defect 2: PATCH refuses a structurally invalid IR instead of persisting it', async () => {
  let { manager, agent, context } = await setup();

  let error;
  try {
    await patchAgent(context, agent.id, { behaviorScriptIR: JUNK_IR });
  } catch (thrown) {
    error = thrown;
  }
  assert.ok(error, 'a dangling goto must not be accepted over HTTP');

  let stored = await manager.getAgent(agent.id);
  assert.equal(stored.behaviorScriptIR, null, 'nothing is written when the patch is refused');
});

test('defect 2: PATCH refuses a program counter that names a phantom phase', async () => {
  let { manager, agent, context } = await setup();
  await patchAgent(context, agent.id, { behaviorScript: VALID_SOURCE });

  let error;
  try {
    await patchAgent(context, agent.id, { behaviorScriptPC: { phase: 'no_such_phase', lap: 99 } });
  } catch (thrown) {
    error = thrown;
  }
  assert.ok(error, 'a cursor must not be pointable at a phase the IR does not declare');

  let stored = await manager.getAgent(agent.id);
  assert.equal(stored.behaviorScriptPC.phase, '1_a', 'the real cursor is intact');
});

test('defect 2: a text-only PATCH clears the stale IR and cursor', async () => {
  let { manager, agent, context } = await setup();
  await patchAgent(context, agent.id, { behaviorScript: VALID_SOURCE });

  await patchAgent(context, agent.id, { behaviorScript: 'SCRIPT replaced\n\nphase 1_only {\n  >>>x<<<\n  branch {\n    "always" -> goto 1_only\n  }\n}\n' });

  let stored = await manager.getAgent(agent.id);
  assert.equal(stored.behaviorScriptIR.phases.length, 1, 'the IR matches the new source');
  assert.equal(stored.behaviorScriptPC.phase, '1_only');
});

test('defect 2: uncompilable text over PATCH is refused, not stored', async () => {
  let { manager, agent, context } = await setup();

  let error;
  try {
    await patchAgent(context, agent.id, { behaviorScript: 'just prose, no script' });
  } catch (thrown) {
    error = thrown;
  }
  assert.ok(error);

  let stored = await manager.getAgent(agent.id);
  assert.equal(stored.behaviorScript, '');
});

test('control: PATCH still updates ordinary fields', async () => {
  let { manager, agent, context } = await setup();

  let state = await patchAgent(context, agent.id, { name: 'Renamed', mission: 'new mission' });
  assert.equal(state.statusCode, 200);

  let stored = await manager.getAgent(agent.id);
  assert.equal(stored.name, 'Renamed');
  assert.equal(stored.mission, 'new mission');
});

test('control: PATCH can update ordinary fields and the script together', async () => {
  let { manager, agent, context } = await setup();

  await patchAgent(context, agent.id, { name: 'Both', behaviorScript: VALID_SOURCE });

  let stored = await manager.getAgent(agent.id);
  assert.equal(stored.name, 'Both');
  assert.equal(stored.behaviorScriptIR.phases.length, 2);
});

test('control: an empty behaviorScript over PATCH clears the script', async () => {
  let { manager, agent, context } = await setup();
  await patchAgent(context, agent.id, { behaviorScript: VALID_SOURCE });

  await patchAgent(context, agent.id, { behaviorScript: '' });

  let stored = await manager.getAgent(agent.id);
  assert.equal(stored.behaviorScript, '');
  assert.equal(stored.behaviorScriptIR, null);
  assert.equal(stored.behaviorScriptPC, null);
});
