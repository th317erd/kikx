'use strict';

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { RuntimeEventGateway } from '../../src/server/runtime-event-gateway.mjs';

function frameEvent(id, type = 'AgentThinking', text = 'x', sessionID = 's1', eventType = 'frame.phantom') {
  return {
    type: eventType,
    sessionID,
    frame: {
      id,
      type,
      content: { thinking: { text } },
    },
  };
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('the gateway owns one runtime subscription and fans out to subscribers', async () => {
  let runtime = new EventEmitter();
  let gateway = new RuntimeEventGateway({ frameRuntime: runtime, batchIntervalMs: 5 });
  let first = [];
  let second = [];
  let unsubscribeFirst = gateway.subscribe({ onBatch: (events) => first.push(...events) });
  let unsubscribeSecond = gateway.subscribe({ onBatch: (events) => second.push(...events) });

  assert.equal(runtime.listenerCount('event'), 1);
  runtime.emit('event', frameEvent('thinking'));
  await wait(15);

  assert.equal(first.length, 1);
  assert.equal(second.length, 1);

  unsubscribeFirst();
  unsubscribeSecond();
  gateway.close();
  assert.equal(runtime.listenerCount('event'), 0);
});

test('the gateway merges repeated deltas and honors session filters', async () => {
  let runtime = new EventEmitter();
  let gateway = new RuntimeEventGateway({ frameRuntime: runtime, batchIntervalMs: 5 });
  let all = [];
  let selected = [];
  gateway.subscribe({ onBatch: (events) => all.push(...events) });
  gateway.subscribe({ sessionID: 's1', onBatch: (events) => selected.push(...events) });

  runtime.emit('event', frameEvent('thinking', 'AgentThinking', 'old'));
  runtime.emit('event', frameEvent('thinking', 'AgentThinking', 'new'));
  runtime.emit('event', frameEvent('other', 'AgentThinking', 'other', 's2'));
  await wait(15);

  assert.equal(all.length, 2, 'one latest update per session/frame, plus the other session');
  assert.equal(selected.length, 1);
  assert.equal(selected[0].frame.content.thinking.text, 'new');
  gateway.close();
});

test('the gateway flushes immediately at its capacity limit', async () => {
  let runtime = new EventEmitter();
  let gateway = new RuntimeEventGateway({ frameRuntime: runtime, batchIntervalMs: 60000, batchLimit: 3 });
  let batches = [];
  gateway.subscribe({ onBatch: (events) => batches.push(events) });

  runtime.emit('event', frameEvent('a'));
  runtime.emit('event', frameEvent('b'));
  assert.equal(batches.length, 0, 'must remain buffered below capacity');

  runtime.emit('event', frameEvent('c'));
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 3);
  gateway.close();
});

test('closing the gateway cancels a pending batch', async () => {
  let runtime = new EventEmitter();
  let gateway = new RuntimeEventGateway({ frameRuntime: runtime, batchIntervalMs: 20 });
  let batches = [];
  gateway.subscribe({ onBatch: (events) => batches.push(events) });

  runtime.emit('event', frameEvent('a'));
  gateway.close();
  await wait(30);
  assert.equal(batches.length, 0);
});

test('a subscriber that cannot be written to is dropped and told to close', async () => {
  let runtime = new EventEmitter();
  let gateway = new RuntimeEventGateway({ frameRuntime: runtime, batchIntervalMs: 5, logger: { error() {} } });
  let good = [];
  let dropped = 0;
  gateway.subscribe({ onBatch: () => { throw new Error('EPIPE'); }, onDrop: () => { dropped += 1; } });
  gateway.subscribe({ onBatch: (events) => good.push(...events) });

  runtime.emit('event', frameEvent('thinking'));
  await wait(15);

  assert.equal(dropped, 1);
  assert.equal(good.length, 1);

  runtime.emit('event', frameEvent('thinking-2'));
  await wait(15);
  assert.equal(good.length, 2, 'a dropped subscriber does not stop the others');
  gateway.close();
});

test('phantom frames use the slower aggregation window while regular events flush on the fast cadence', async () => {
  let runtime = new EventEmitter();
  let gateway = new RuntimeEventGateway({
    frameRuntime: runtime,
    batchIntervalMs: 5,
    phantomIntervalMs: 60,
  });
  let batches = [];
  gateway.subscribe({ onBatch: (events) => batches.push(...events) });

  runtime.emit('event', frameEvent('thinking', 'AgentThinking', 'old'));
  runtime.emit('event', frameEvent('thinking', 'AgentThinking', 'new'));
  runtime.emit('event', { type: 'frame.added', sessionID: 's1', frame: { id: 'msg', type: 'AgentMessage' } });
  await wait(20);

  assert.equal(batches.length, 1, 'regular event flushes immediately; phantom update waits');
  assert.equal(batches[0].type, 'frame.added');

  await wait(60);
  assert.equal(batches.length, 2, 'phantom window flushes once as a burst');
  assert.equal(batches[1].type, 'frame.phantom');
  assert.equal(batches[1].frame.content.thinking.text, 'new', 'only the latest phantom update is sent');
  gateway.close();
});

test('production default holds phantom frames for a full second', () => {
  let runtime = new EventEmitter();
  let gateway = new RuntimeEventGateway({ frameRuntime: runtime });
  assert.equal(gateway.batchIntervalMs, 500);
  assert.equal(gateway.phantomIntervalMs, 1000);
  gateway.close();
});
