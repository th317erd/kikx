'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';

import { streamRuntimeEvents } from '../../src/server/events.mjs';

// Owner issue #3 detector, transport half: every heartbeat must carry the
// server's emitted-event sequence so the client can tell "quiet server"
// (seq static) apart from "my subscription is dead while the server emits"
// (seq advancing, nothing delivered). Only unfiltered ('') subscriptions
// carry a seq — a sessionID-filtered stream legitimately receives a subset,
// so the key is omitted there and the client logic stays inert.

function makeResponse() {
  const writes = [];
  return {
    writes,
    statusCode: 0,
    headers: {},
    destroyed: false,
    writableEnded: false,
    writableLength: 0,
    writeHead(code, headers) { this.statusCode = code; this.headers = headers; },
    write(chunk) { writes.push(String(chunk)); return true; },
    end() { this.writableEnded = true; },
    on() {},
    destroy() { this.destroyed = true; },
  };
}

function makeRequest() {
  return { on() {} };
}

function fakeRuntime() {
  const handlers = {};
  return {
    on(type, fn) { handlers[type] = fn; },
    off(type) { delete handlers[type]; },
    emit(type, event) { handlers[type]?.(event); },
  };
}

function heartbeats(response) {
  return response.writes
    .filter((chunk) => chunk.startsWith('event: heartbeat'))
    .map((chunk) => JSON.parse(chunk.replace(/^event: heartbeat\ndata: /, '')));
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('heartbeat carries the gateway sequence for an unfiltered stream', async () => {
  const response = makeResponse();
  const gw = {
    _subs: new Set(),
    _seq: 0,
    subscribe({ onBatch }) {
      const sub = { onBatch };
      this._subs.add(sub);
      return () => this._subs.delete(sub);
    },
    get currentSeq() { return this._seq; },
  };

  streamRuntimeEvents({
    request: makeRequest(),
    response,
    frameRuntime: fakeRuntime(),
    eventGateway: gw,
    sessionID: '',
    heartbeatMs: 5,
  });

  gw._seq = 7;
  await wait(20);
  const beats = heartbeats(response);
  assert.ok(beats.length >= 1, 'heartbeats must flow on a short cadence in tests');
  assert.equal(beats[0].ok, true);
  assert.equal(beats[0].seq, 7, 'the gateway sequence must ride the heartbeat');
});

test('heartbeat omits seq for a sessionID-filtered stream (subset deliveries are legitimate)', async () => {
  const response = makeResponse();
  const gw = {
    _subs: new Set(),
    subscribe({ onBatch }) {
      const sub = { onBatch };
      this._subs.add(sub);
      return () => this._subs.delete(sub);
    },
    get currentSeq() { return 99; },
  };

  streamRuntimeEvents({
    request: makeRequest(),
    response,
    frameRuntime: fakeRuntime(),
    eventGateway: gw,
    sessionID: 'session-1',
    heartbeatMs: 5,
  });

  await wait(20);
  const beats = heartbeats(response);
  assert.ok(beats.length >= 1, 'heartbeats must flow');
  assert.equal(beats[0].seq, undefined, 'no seq on filtered streams');
});

test('local (gateway-less) path counts its own emissions into the heartbeat seq', async () => {
  const response = makeResponse();
  const runtime = fakeRuntime();

  streamRuntimeEvents({
    request: makeRequest(),
    response,
    frameRuntime: runtime,
    eventGateway: null,
    sessionID: '',
    coalesce: false,
    heartbeatMs: 5,
  });

  runtime.emit('event', { type: 'commit', sessionID: 's' });
  runtime.emit('event', { type: 'commit', sessionID: 's' });
  await wait(20);
  const beats = heartbeats(response);
  assert.ok(beats.length >= 1, 'heartbeats must flow');
  assert.equal(beats[beats.length - 1].seq, 2, 'local path sequence counts emitted events');
});
