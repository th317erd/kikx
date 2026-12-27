'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

import { installDom } from './support/mini-dom.mjs';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { document, window } = installDom();
globalThis.document = document;
globalThis.window = window;

const { DEFAULT_REQUEST_TIMEOUT_MS, requestJSON } = await import('../../src/client/components/kikx-json-api.mjs');
const {
  setBootClientComponents,
  takeBootClientComponents,
} = await import('../../src/client/components/frame-component-registry.mjs');

test('requestJSON attaches a default abort timeout to every fetch', async () => {
  let originalFetch = globalThis.fetch;
  let seen = null;
  globalThis.fetch = async (url, options) => {
    seen = options;
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    await requestJSON({ _state: { authToken: 't' } }, '/api/v1/example');
    assert.ok(seen?.signal instanceof AbortSignal, 'a default AbortSignal timeout is attached');
    assert.equal(DEFAULT_REQUEST_TIMEOUT_MS > 0, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('requestJSON aborts a stalled request after the configured timeout', async () => {
  let originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => await new Promise((resolve, reject) => {
    options?.signal?.addEventListener('abort', () => reject(options.signal.reason || new Error('aborted')), { once: true });
  });
  try {
    await assert.rejects(
      () => requestJSON({ _state: { authToken: 't' } }, '/api/v1/stalled', { timeoutMs: 25 }),
      /abort|timeout/i,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('boot component descriptors are handed to the shell once and consumed', () => {
  setBootClientComponents([ { kind: 'view', tagName: 'x-view', moduleURL: '/x.mjs' } ]);
  let components = takeBootClientComponents();
  assert.equal(components.length, 1);
  assert.equal(takeBootClientComponents(), null, 'a second load falls back to a fresh fetch, not a stale cache');
});
