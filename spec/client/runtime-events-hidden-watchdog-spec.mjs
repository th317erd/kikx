'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  connectRuntimeEvents,
  disconnectRuntimeEvents,
  checkRuntimeEventsConnection,
} from '../../src/client/components/runtime-events-connection.mjs';

// Owner issue #1/#3, background-tab half (pre-reboot evidence, 190-line log):
// the :3002 tab sat `status: 'Connected'` with `readyState` 0/2 for MINUTES
// because `checkRuntimeEventsConnection` returned immediately whenever
// `document.visibilityState !== 'visible'` — the ENTIRE watchdog was blind in
// background tabs, so dead sources were never reaped, stuck handshakes never
// restarted, the manual ladder never engaged (retry stayed 0 for ~10 min),
// and the label never moved. The owner had to reload by hand.
//
// New contract:
//   * CLOSED / stale-CONNECTING / heartbeat-silent (STALE_STREAM) sources are
//     reaped REGARDLESS of visibility — a dead pipe is a dead pipe;
//   * the data-starvation branch (STALE_DATA) stays visible-only: a throttled
//     hidden tab legitimately starves on data and must not churn reconnects;
//   * focusing a tab runs the full check, so the old reload workaround
//     becomes automatic.

class FakeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static instances = [];
  constructor(url) {
    this.url = url;
    this.readyState = FakeEventSource.CONNECTING;
    this.listeners = {};
    FakeEventSource.instances.push(this);
  }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  close() { this.readyState = FakeEventSource.CLOSED; }
}

function makeDocument({ visibilityState = 'visible' } = {}) {
  const listeners = {};
  return {
    visibilityState,
    listeners,
    addEventListener(type, fn) { listeners[type] = fn; },
    removeEventListener(type) { delete listeners[type]; },
  };
}

async function withEnv(doc, fn) {
  const prevDoc = globalThis.document;
  const prevES = globalThis.EventSource;
  globalThis.document = doc;
  globalThis.EventSource = FakeEventSource;
  FakeEventSource.instances.length = 0;
  try {
    await fn();
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevES === undefined) delete globalThis.EventSource;
    else globalThis.EventSource = prevES;
    FakeEventSource.instances.length = 0;
  }
}

function makeApp() {
  return {
    _state: { connectionStatus: '' },
    isConnected: true,
    _onRuntimeEventsOpen() {},
    _runtimeEventsDispatch() {},
    _onRuntimeEventsReconnect() {},
  };
}

const SECOND = 1000;

test('hidden tab: a CLOSED source is still reaped (was: whole watchdog blind)', async () => {
  await withEnv(makeDocument({ visibilityState: 'hidden' }), async () => {
    const app = makeApp();
    connectRuntimeEvents(app);
    // Simulate having opened earlier, then the server going away.
    app._eventSource.readyState = FakeEventSource.OPEN;
    app._runtimeEventsLastEventAt = Date.now();
    app._eventSource.readyState = FakeEventSource.CLOSED;

    assert.equal(checkRuntimeEventsConnection(app), true, 'hidden must not protect a dead source');
    assert.equal(FakeEventSource.instances.length, 2, 'a replacement source must have been opened');
    disconnectRuntimeEvents(app);
  });
});

test('hidden tab: a handshake stuck past STALE_CONNECTING is still restarted', async () => {
  await withEnv(makeDocument({ visibilityState: 'hidden' }), async () => {
    const app = makeApp();
    connectRuntimeEvents(app);
    const started = app._runtimeEventsConnectingSince;

    assert.equal(checkRuntimeEventsConnection(app, started + 46 * SECOND), true, 'stuck CONNECTING must be restarted while hidden');
    assert.equal(FakeEventSource.instances.length, 2);
    disconnectRuntimeEvents(app);
  });
});

test('hidden tab: a stream silent past STALE_STREAM (no heartbeats at all) is still reaped', async () => {
  await withEnv(makeDocument({ visibilityState: 'hidden' }), async () => {
    const app = makeApp();
    connectRuntimeEvents(app);
    app._eventSource.readyState = FakeEventSource.OPEN;
    const now = Date.now();
    app._runtimeEventsLastEventAt = now - 91 * SECOND;
    app._runtimeEventsLastDataAt = now - 91 * SECOND;

    assert.equal(checkRuntimeEventsConnection(app, now), true, 'a heartbeat-silent stream is dead, hidden or not');
    assert.equal(FakeEventSource.instances.length, 2);
    disconnectRuntimeEvents(app);
  });
});

test('hidden tab: data starvation alone still does NOT force a reconnect (no hidden churn)', async () => {
  await withEnv(makeDocument({ visibilityState: 'hidden' }), async () => {
    const app = makeApp();
    app._state.framesBySessionID = {
      s1: [{ id: 'f1', type: 'AgentThinking', updatedAt: Date.now() }],
    };
    connectRuntimeEvents(app);
    app._eventSource.readyState = FakeEventSource.OPEN;
    const now = Date.now();
    // Heartbeats fresh (46s < 90s), data starved (46s > 45s), live frame fresh.
    app._runtimeEventsLastEventAt = now - 46 * SECOND;
    app._runtimeEventsLastDataAt = now - 46 * SECOND;

    assert.equal(checkRuntimeEventsConnection(app, now), false, 'STALE_DATA churn must stay visible-only');
    assert.equal(FakeEventSource.instances.length, 1);
    disconnectRuntimeEvents(app);
  });
});

test('focusing the tab runs the full check (the reload workaround becomes automatic)', async () => {
  const doc = makeDocument({ visibilityState: 'hidden' });
  await withEnv(doc, async () => {
    const app = makeApp();
    connectRuntimeEvents(app);
    app._eventSource.readyState = FakeEventSource.OPEN;
    app._eventSource.readyState = FakeEventSource.CLOSED;
    const handler = doc.listeners.visibilitychange;
    assert.equal(typeof handler, 'function', 'connectRuntimeEvents must have attached the visibility handler');

    // Tab becomes visible again with a dead source behind a "Connected" label.
    doc.visibilityState = 'visible';
    handler();

    assert.equal(FakeEventSource.instances.length, 2, 'visibility restore must repair the source immediately');
    disconnectRuntimeEvents(app);
  });
});
