'use strict';

// P2-b: a destroyed/reconnected SSE stream can miss frames and session changes
// emitted while it was down. onRuntimeEventsOpen() routes a re-open through the
// app's `_onRuntimeEventsReconnect` hook; these specs pin what that resync does
// (reload the session/preview list and merge the selected session's frames) and
// that it neither runs on the first connect nor stacks when reopens overlap.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

import { installDom } from './support/mini-dom.mjs';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);

installDom();

const { resyncAfterRuntimeEventsReconnect } = await import('../../src/client/components/kikx-data.mjs');
const { noteRuntimeEvent: noteRuntimeEventForTest } = await import('../../src/client/components/runtime-events-connection.mjs');

function createResyncApp(overrides = {}) {
  let calls = [];
  let app = {
    isConnected: true,
    calls,
    _state: { selectedSessionID: 's1', status: '', statusKind: 'pending' },
    _thinking: { order: [ 'stale' ], byResponse: new Map([ [ 'stale', { id: 'stale' } ] ]), agentByResponse: new Map() },
    async _loadSessions() {
      calls.push([ 'sessions' ]);
    },
    async _loadFrames(sessionID, options) {
      calls.push([ 'frames', sessionID, options ]);
    },
    _requestRender() {
      calls.push([ 'render' ]);
    },
    ...overrides,
  };
  return app;
}

test('a reconnect resyncs the session list and merges the selected session frames', async () => {
  let app = createResyncApp();
  await resyncAfterRuntimeEventsReconnect(app);

  assert.deepEqual(app.calls, [
    [ 'sessions' ],
    [ 'frames', 's1', { merge: true } ],
  ]);
});

test('a reconnect drops the stale live-thinking projection', async () => {
  let app = createResyncApp();
  await resyncAfterRuntimeEventsReconnect(app);

  assert.deepEqual(app._thinking.order, []);
  assert.equal(app._thinking.byResponse.size, 0);
  assert.equal(app._thinking.agentByResponse.size, 0);
});

test('a reconnect with no selected session reloads only the session list', async () => {
  let app = createResyncApp({ _state: { selectedSessionID: '' } });
  await resyncAfterRuntimeEventsReconnect(app);

  assert.deepEqual(app.calls, [ [ 'sessions' ] ]);
});

test('a detached app is not resynced', async () => {
  let app = createResyncApp({ isConnected: false });
  await resyncAfterRuntimeEventsReconnect(app);

  assert.deepEqual(app.calls, []);
});

test('overlapping reopens coalesce into a single resync', async () => {
  let releases = [];
  let app = createResyncApp({
    async _loadSessions() {
      this.calls.push([ 'sessions' ]);
      await new Promise((resolve) => releases.push(resolve));
    },
  });

  let first = resyncAfterRuntimeEventsReconnect(app);
  let second = resyncAfterRuntimeEventsReconnect(app);
  assert.equal(releases.length, 1, 'the second reopen must reuse the in-flight resync');

  releases[0]();
  await first;
  await second;
  assert.equal(app.calls.filter((call) => call[0] === 'sessions').length, 1);
  assert.equal(app._runtimeEventsResyncInFlight, false);
});

test('a failing frame reload is surfaced and the in-flight guard is cleared', async () => {
  let app = createResyncApp({
    async _loadFrames() {
      throw new Error('frames unavailable');
    },
  });

  await resyncAfterRuntimeEventsReconnect(app);

  assert.equal(app._state.status, 'frames unavailable');
  assert.equal(app._state.statusKind, 'error');
  assert.equal(app._runtimeEventsResyncInFlight, false, 'a failure must not wedge the guard');
});

test('a failed resync marks the gap and the next live event retries it to completion', async () => {
  let shouldFail = true;
  let calls = [];
  let app = createResyncApp({
    calls,
    async _loadFrames(sessionID, options) {
      calls.push([ 'frames', sessionID, options ]);
      if (shouldFail)
        throw new Error('window fetch failed');
    },
  });
  app._onRuntimeEventsReconnect = () => resyncAfterRuntimeEventsReconnect(app);

  await resyncAfterRuntimeEventsReconnect(app);
  assert.equal(app._runtimeEventsResyncNeeded, true, 'a failed catch-up must stay flagged');

  // Liveness proves the stream is back: the next observed event retries the
  // catch-up instead of leaving the gap permanently stale (the owner bug).
  shouldFail = false;
  noteRuntimeEventForTest(app);
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(app._runtimeEventsResyncNeeded, false, 'a successful retry clears the flag');
  let frameLoads = app.calls.filter((call) => call[0] === 'frames');
  assert.equal(frameLoads.length, 2, 'first attempt failed, retry fetched the window');
  assert.deepEqual(frameLoads[1], [ 'frames', 's1', { merge: true } ]);
});

test('a successful resync clears the flag and in-flight overlaps still do not stack', async () => {
  let app = createResyncApp();
  await resyncAfterRuntimeEventsReconnect(app);
  assert.equal(app._runtimeEventsResyncNeeded, false);

  let inFlight = resyncAfterRuntimeEventsReconnect(app);
  let overlapping = resyncAfterRuntimeEventsReconnect(app);
  await overlapping;
  await inFlight;
  assert.equal(app.calls.filter((call) => call[0] === 'sessions').length, 2, 'second call no-ops while in flight');
});
