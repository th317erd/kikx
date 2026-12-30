'use strict';

import '../support/test-env.mjs';

// S2: bounded admin body reader must preserve WHY a body was rejected, so each
// admin route answers malformed / oversized / empty bodies correctly instead of
// collapsing all of them into "missing field". Covers the module's four
// failure reasons, the exact-limit boundary, and every plugin admin call site.

import assert from 'node:assert/strict';
import test from 'node:test';

import { readBoundedJsonBody } from '../../src/server/routes/bounded-json-body.mjs';
import { handlePluginRoutes } from '../../src/server/routes/plugin-routes.mjs';
import { fakeContext, fakeRequest, fakeResponse, noMounts, operator } from '../support/fake-http.mjs';

function streamRequest(chunks, { failAfter = null } = {}) {
  return {
    async *[Symbol.asyncIterator]() {
      for (let index = 0; index < chunks.length; index++) {
        if (failAfter !== null && index === failAfter)
          throw new Error('socket reset');
        yield Buffer.from(chunks[index]);
      }
    },
  };
}

test('readBoundedJsonBody returns the parsed value for a valid body', async () => {
  let result = await readBoundedJsonBody(streamRequest([ '{"path":"/tmp/x"}' ]));
  assert.deepEqual(result, { ok: true, value: { path: '/tmp/x' } });
});

test('readBoundedJsonBody reports empty, malformed, oversized and stream-error distinctly', async () => {
  assert.deepEqual(await readBoundedJsonBody(streamRequest([])),
    { ok: false, reason: 'empty' });
  assert.deepEqual(await readBoundedJsonBody(streamRequest([ '{not json' ])),
    { ok: false, reason: 'malformed' });
  let oversized = JSON.stringify({ pad: 'a'.repeat(64) });
  assert.deepEqual(await readBoundedJsonBody(streamRequest([ oversized ]), 32),
    { ok: false, reason: 'too-large' });
  assert.deepEqual(await readBoundedJsonBody(streamRequest([ '{"a":', '1}' ], { failAfter: 1 })),
    { ok: false, reason: 'stream-error' });
});

test('readBoundedJsonBody accepts a body exactly at the byte limit and rejects one byte over', async () => {
  let exact = '12345678901234567890'; // 20 bytes, valid JSON number
  assert.deepEqual(await readBoundedJsonBody(streamRequest([ exact ]), 20),
    { ok: true, value: 12345678901234567890 });
  assert.deepEqual(await readBoundedJsonBody(streamRequest([ exact + ' ' ]), 20),
    { ok: false, reason: 'too-large' });
});

const ADMIN_ENDPOINTS = [
  '/api/v1/plugins/install',
  '/api/v1/plugins/uninstall',
  '/api/v1/plugins/set-enabled',
  '/api/v1/plugins/updates',
  '/api/v1/plugins/unload',
];

function adminServices() {
  return {
    pluginRouter: noMounts,
    pluginRegistry: { _pluginRegistrations: new Map() },
    accountStore: operator,
    config: {
      get: async (key) => {
        let k = String(key || '');
        if (k.includes('install') && k.includes('enabled')) return true;
        return undefined;
      },
    },
  };
}

async function postAdmin(pathname, rawBody) {
  let response = fakeResponse();
  let handled = await handlePluginRoutes({
    request: fakeRequest({ method: 'POST', url: pathname, body: rawBody }),
    response,
    url: new URL(pathname, 'http://localhost'),
    context: fakeContext(adminServices()),
  });
  return { handled, response, json: response.body ? JSON.parse(response.body) : null };
}

for (let pathname of ADMIN_ENDPOINTS) {
  test(`${pathname} answers malformed and oversized bodies with the real reason`, async () => {
    let malformed = await postAdmin(pathname, '{"name":');
    assert.equal(malformed.handled, true);
    assert.equal(malformed.response.statusCode, 400, 'malformed JSON is a 400');
    assert.match(malformed.json.error.message, /valid JSON/i);
    assert.doesNotMatch(malformed.json.error.message, /requires a (?:path|plugin name|plugin name and a boolean|packages)/i);

    let oversized = await postAdmin(pathname, JSON.stringify({ name: 'x', pad: 'a'.repeat(5000) }));
    assert.equal(oversized.handled, true);
    assert.equal(oversized.response.statusCode, 413, 'over-limit body is a 413');
    assert.match(oversized.json.error.message, /too large/i);
    assert.doesNotMatch(oversized.json.error.message, /requires a/i);

    let empty = await postAdmin(pathname, '');
    assert.equal(empty.handled, true);
    assert.equal(empty.response.statusCode, 400, 'empty body is a 400');
    assert.match(empty.json.error.message, /required/i);
    assert.doesNotMatch(empty.json.error.message, /requires a/i);
  });
}
