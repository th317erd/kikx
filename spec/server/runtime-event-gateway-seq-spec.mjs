'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';

import { RuntimeEventGateway } from '../../src/server/runtime-event-gateway.mjs';

// Owner issue #3 (2026-12-12): the UI reads "Connected" while NO frames arrive
// until a browser reload — a dead subscription behind live heartbeats. The
// detector: the gateway now counts every event it emits (server-global seq);
// each connection's heartbeat carries that seq, so a client that sees the seq
// advance across a full heartbeat window while receiving ZERO events itself
// knows its own subscription is dead. (Client side:
// spec/client/runtime-events-heartbeat-seq-spec.mjs.)

function fakeRuntime() {
  const handlers = {};
  return {
    on(type, fn) { handlers[type] = fn; },
    off(type) { delete handlers[type]; },
    emit(type, event) { handlers[type]?.(event); },
  };
}

test('currentSeq starts at zero and counts every enqueued event', () => {
  const gw = new RuntimeEventGateway({ frameRuntime: fakeRuntime() });
  assert.equal(gw.currentSeq, 0);

  gw.subscribe({ onBatch() {} });
  gw.enqueue({ type: 'commit', sessionID: 's1' });
  gw.enqueue({ type: 'frame.added', sessionID: 's1', frame: { id: 'f1' } });
  gw.enqueue({ type: 'tokens.updated' });

  assert.equal(gw.currentSeq, 3, 'every emitted event advances the sequence, regardless of type');
});

test('coalescing replacements still count (seq tracks emissions, not deliveries)', () => {
  const gw = new RuntimeEventGateway({ frameRuntime: fakeRuntime() });
  gw.subscribe({ onBatch() {} });
  const same = { type: 'frame.updated', sessionID: 's1', frame: { id: 'f1' } };
  gw.enqueue(same);
  gw.enqueue({ ...same });
  gw.enqueue({ ...same });
  assert.equal(gw.currentSeq, 3, 'coalesce-in-place must not shrink the sequence');
  gw.flush();
  assert.equal(gw.currentSeq, 3, 'flushing must not change the sequence');
});

test('no subscribers and empty events do not advance the sequence', () => {
  const gw = new RuntimeEventGateway({ frameRuntime: fakeRuntime() });
  gw.enqueue({ type: 'commit' });
  assert.equal(gw.currentSeq, 0, 'an event nobody can receive must not count');

  gw.subscribe({ onBatch() {} });
  gw.enqueue(null);
  gw.enqueue(undefined);
  assert.equal(gw.currentSeq, 0, 'empty events must not count');
});
