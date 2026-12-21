'use strict';

// Owner Vision 2026-12-21 (§3.1.1): GET /api/v1/agent-scripts feeds the Agentic
// Script Select Box — built-ins injected from code (Coordinator, Worker) plus
// copy-from-agent entries aggregated from agents' current behaviorScript.

import assert from 'node:assert/strict';
import test from 'node:test';

import { handleAgentScriptRoutes } from '../../src/server/routes/agent-scripts-routes.mjs';

function fakeResponse() {
  return {
    statusCode: 0,
    headersSent: false,
    body: null,
    writeHead(code) { this.statusCode = code; this.headersSent = true; return this; },
    end(payload) { if (payload !== undefined) this.body = String(payload); },
  };
}

function fakeContext(agentManager) {
  return {
    has: (name) => name === 'agentManager',
    require: (name) => {
      if (name === 'agentManager') return agentManager;
      throw new Error(`Unknown service: ${name}`);
    },
  };
}

test('GET /api/v1/agent-scripts returns built-ins from code plus copy-from-agent entries', async () => {
  let response = fakeResponse();
  let agentManager = {
    async listAgents() {
      return [
        { id: 'a2', name: 'Zeta', behaviorScript: 'SCRIPT zeta\nphase 1 { >>>z<<< branch { "go" -> goto 1 } }\nEND\n' },
        { id: 'a1', name: 'Alpha', behaviorScript: 'SCRIPT alpha\nphase 1 { >>>a<<< branch { "go" -> goto 1 } }\nEND\n' },
        { id: 'a3', name: 'Scriptless', behaviorScript: '' },
        { id: 'a4', name: 'Coord', behaviorScript: 'SCRIPT c\nphase 1 { >>>c<<< branch { "go" -> goto 1 } }\nEND\n', isCoordinator: true },
      ];
    },
  };

  let handled = await handleAgentScriptRoutes({
    request: { method: 'GET' },
    response,
    url: new URL('http://localhost/api/v1/agent-scripts'),
    context: fakeContext(agentManager),
  });

  assert.equal(handled, true);
  assert.equal(response.statusCode, 200);
  let body = JSON.parse(response.body);

  assert.deepEqual(body.data.builtIns.map((entry) => entry.label), [
    'Kikx Built-in: Coordinator',
    'Kikx Built-in: Worker',
  ]);
  assert.deepEqual(body.data.builtIns.map((entry) => entry.templateID), [
    'coordinator-default',
    'worker-default',
  ]);
  assert.ok(body.data.builtIns.every((entry) => entry.source.includes('SCRIPT ')));

  assert.deepEqual(body.data.fromAgents.map((entry) => entry.name), [ 'Alpha', 'Coord', 'Zeta' ]);
  assert.deepEqual(body.data.fromAgents.map((entry) => entry.label), [
    'Copy from Agent: Alpha',
    'Copy from Agent: Coord',
    'Copy from Agent: Zeta',
  ]);
  assert.equal(body.data.fromAgents.find((entry) => entry.name === 'Coord').isCoordinator, true);
  assert.ok(body.data.fromAgents.every((entry) => entry.source.includes('SCRIPT ')));
  assert.equal(body.data.fromAgents.some((entry) => entry.name === 'Scriptless'), false);
});

test('a failing agent manager still returns the built-ins', async () => {
  let response = fakeResponse();
  let agentManager = {
    async listAgents() { throw new Error('store offline'); },
  };

  let handled = await handleAgentScriptRoutes({
    request: { method: 'GET' },
    response,
    url: new URL('http://localhost/api/v1/agent-scripts'),
    context: fakeContext(agentManager),
  });

  assert.equal(handled, true);
  let body = JSON.parse(response.body);
  assert.equal(body.data.builtIns.length, 2);
  assert.deepEqual(body.data.fromAgents, []);
});

test('non-matching method/path is not handled', async () => {
  let response = fakeResponse();
  let context = fakeContext({});
  assert.equal(await handleAgentScriptRoutes({
    request: { method: 'POST' },
    response,
    url: new URL('http://localhost/api/v1/agent-scripts'),
    context,
  }), false);
  assert.equal(await handleAgentScriptRoutes({
    request: { method: 'GET' },
    response,
    url: new URL('http://localhost/api/v1/agents'),
    context,
  }), false);
});
