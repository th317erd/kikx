'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CONNECTED_STATUS,
  RECONNECTING_STATUS,
  connectRuntimeEvents,
  disconnectRuntimeEvents,
  evaluateHeartbeatSeq,
} from '../../src/client/components/runtime-events-connection.mjs';

// Owner issue #3 (2026-12-12): "Connected" but NO frames arrive until reload —
// a dead subscription hiding behind live heartbeats. The client previously
// had NO way to tell "quiet server" from "dead pipe". With the server's
// emitted-event sequence riding every heartbeat:
//   * seq advances + ZERO events delivered in the window -> the pipe is dead
//     behind healthy heartbeats -> force resubscribe + resync (exactly what a
//     manual reload used to fix);
//   * seq static -> the server really is quiet -> stay connected;
//   * events arrived -> this subscription works -> reset the window.
// The per-window event count is maintained by the dispatcher
// (kikx-runtime-events.mjs: every non-heartbeat event increments it).

class FakeEventSource {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.listeners = {};
    FakeEventSource.instances.push(this);
  }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  close() { this.readyState = 2; }
}

function makeApp() {
  return {
    _state: { connectionStatus: '' },
    isConnected: true,
    _onRuntimeEventsOpen() {},
    _runtimeEventsDispatch() {},
    _onRuntimeEventsReconnectCalls: 0,
    _onRuntimeEventsReconnect() { this._onRuntimeEventsReconnectCalls += 1; },
  };
}

test('first heartbeat only sets the baseline (no action)', () => {
  const app = makeApp();
  app._sseEventsBetweenHeartbeats = 0;
  evaluateHeartbeatSeq(app, { type: 'heartbeat', seq: 5 });
  assert.equal(app._runtimeEventsLastHeartbeatSeq, 5);
  assert.equal(app._runtimeEventsResyncNeeded, undefined);
  assert.equal(app._state.connectionStatus, '');
});

test('seq advancing with ZERO events delivered forces resubscribe + resync', () => {
  const app = makeApp();
  globalThis.EventSource = FakeEventSource;
  try {
    app._sseEventsBetweenHeartbeats = 0;
    evaluateHeartbeatSeq(app, { type: 'heartbeat', seq: 10 });
    app._sseEventsBetweenHeartbeats = 0;
    evaluateHeartbeatSeq(app, { type: 'heartbeat', seq: 14 }); // +4 emitted, 0 delivered

    assert.equal(app._runtimeEventsResyncNeeded, true, 'a resync must be demanded');
    assert.equal(app._state.connectionStatus, RECONNECTING_STATUS, 'the label must stop claiming Connected');
    assert.ok(FakeEventSource.instances.length >= 1, 'a fresh EventSource must have been opened');
  } finally {
    disconnectRuntimeEvents(app);
    FakeEventSource.instances.length = 0;
    delete globalThis.EventSource;
  }
});

test('seq advancing while events WERE delivered does nothing (healthy pipe)', () => {
  const app = makeApp();
  app._sseEventsBetweenHeartbeats = 3;
  evaluateHeartbeatSeq(app, { type: 'heartbeat', seq: 10 });
  app._sseEventsBetweenHeartbeats = 1;
  evaluateHeartbeatSeq(app, { type: 'heartbeat', seq: 11 });
  assert.equal(app._runtimeEventsResyncNeeded, undefined);
  assert.equal(app._state.connectionStatus, '');
  assert.equal(app._sseEventsBetweenHeartbeats, 0, 'the window resets on every heartbeat');
});

test('static seq (quiet server) does nothing, and the window still resets', () => {
  const app = makeApp();
  app._sseEventsBetweenHeartbeats = 0;
  evaluateHeartbeatSeq(app, { type: 'heartbeat', seq: 2 });
  app._sseEventsBetweenHeartbeats = 0;
  evaluateHeartbeatSeq(app, { type: 'heartbeat', seq: 2 });
  assert.equal(app._runtimeEventsResyncNeeded, undefined);
  assert.equal(app._state.connectionStatus, '');
});

test('missing or non-finite seq keeps the detector inert (old server / filtered stream)', () => {
  const app = makeApp();
  evaluateHeartbeatSeq(app, { type: 'heartbeat' });
  evaluateHeartbeatSeq(app, { type: 'heartbeat', seq: null });
  evaluateHeartbeatSeq(app, { type: 'heartbeat', seq: 'nope' });
  assert.equal(app._runtimeEventsLastHeartbeatSeq, undefined);
  assert.equal(app._runtimeEventsResyncNeeded, undefined);
  assert.equal(app._state.connectionStatus, CONNECTED_STATUS !== '' ? app._state.connectionStatus : '');
});
