'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { AeorDBAgentStore } from '../../src/core/aeordb/aeordb-agent-store.mjs';

// P6 live-store gate, CREATE side. c16fd5b7 fixed the UPDATE merge list and the
// normalize/sanitize pairs, but createAgent still builds its record from a
// hardcoded field list that carries `character` and drops the whole P5/P6 set.
// Effect at the real HTTP boundary: POST /api/v1/agents returns 201 and reads
// back vision: "", mission: "", behaviorScriptIR: null — the feature's record
// fields cannot be populated at creation time.

function createClient() {
  return {
    files: new Map(),
    async putFile(path, body) { this.files.set(path, body); return { path }; },
    async getFile(path) { return this.files.get(path) || null; },
    async fetchFiles(paths) {
      const output = {};
      for (const path of paths) {
        if (!this.files.has(path)) {
          const error = new Error(`missing: ${path}`);
          error.status = 404;
          throw error;
        }
        output[path] = { path, content: JSON.stringify(this.files.get(path)) };
      }
      return output;
    },
    async deleteFile(path) { this.files.delete(path); return { path }; },
    async listDirectory() { return { items: [] }; },
  };
}

const IR = {
  version: 1,
  phases: [ { id: 'p1', branch: [ { when: 'go', then: [ { goto: 'p1' } ] } ] } ],
};

test('createAgent persists the script feature set instead of dropping it', async () => {
  const store = new AeorDBAgentStore({ aeordb: createClient() });
  const created = await store.createAgent({
    name: 'Scripted',
    pluginID: 'test-agent',
    vision: 'the whole project',
    mission: 'the current slice',
    behaviorScript: 'SCRIPT s\nphase p1 {\n  branch {\n    "go" -> goto p1\n  }\n}\n',
    behaviorScriptIR: IR,
    behaviorScriptCompiledAt: '2026-12-01T00:00:00.000Z',
    behaviorScriptPC: { phase: 'p1', lap: 1, updatedAt: '2026-12-01T00:00:00.000Z' },
    scriptStallGuard: { lap: 1, acceptCount: 0, zeroAcceptStreak: 0, stalled: false },
    chainDepthReset: true,
  });

  assert.equal(created.vision, 'the whole project');
  assert.equal(created.mission, 'the current slice');
  assert.match(created.behaviorScript, /^SCRIPT s/);
  assert.deepEqual(created.behaviorScriptIR, IR);
  assert.equal(created.behaviorScriptCompiledAt, '2026-12-01T00:00:00.000Z');
  assert.deepEqual(created.behaviorScriptPC, { phase: 'p1', lap: 1, updatedAt: '2026-12-01T00:00:00.000Z' });
  assert.deepEqual(created.scriptStallGuard, { lap: 1, acceptCount: 0, zeroAcceptStreak: 0, stalled: false });
  assert.equal(created.chainDepthReset, true);
});

test('createAgent still defaults the script feature set to empty when absent', async () => {
  const store = new AeorDBAgentStore({ aeordb: createClient() });
  const created = await store.createAgent({ name: 'Plain', pluginID: 'test-agent' });
  assert.equal(created.vision, '');
  assert.equal(created.mission, '');
  assert.equal(created.behaviorScript, '');
  assert.equal(created.behaviorScriptIR, null);
  assert.equal(created.behaviorScriptCompiledAt, null);
  assert.equal(created.behaviorScriptPC, null);
  assert.equal(created.scriptStallGuard, null);
  assert.equal(created.chainDepthReset, false);
});

test('a created scripted agent round trips through the store unchanged', async () => {
  const client = createClient();
  const store = new AeorDBAgentStore({ aeordb: client });
  const created = await store.createAgent({
    name: 'RoundTrip',
    pluginID: 'test-agent',
    vision: 'v',
    mission: 'm',
    behaviorScriptIR: IR,
  });

  const reread = await store.getAgent(created.id);
  assert.equal(reread.vision, 'v');
  assert.equal(reread.mission, 'm');
  assert.deepEqual(reread.behaviorScriptIR, IR);
});
