'use strict';

// P1-A: worker client harness. Pins the versioned envelope, lazy spawn /
// feature detection, ?workers=off A/B switch, latest-wins cancellation,
// bounded priority-aware pending queue, error/timeout fallback, and teardown
// over a deterministic fake MessagePort (no real Worker or timers leak).

import assert from 'node:assert/strict';
import test from 'node:test';

import { FakeMessagePort } from './support/fake-message-port.mjs';
import {
  DEFAULT_WORKER_MAX_PENDING,
  WORKER_PROTOCOL_VERSION,
  WorkerClientError,
  createWorkerClient,
  createWorkerEnvelope,
  isWorkerEnvelope,
  isWorkerSupported,
  workersEnabledByQuery,
} from '../../src/client/lib/worker-client.mjs';

function responseFor(request, payload = null, fields = {}) {
  return createWorkerEnvelope('response', request.type, payload, {
    id: request.id,
    key: request.key,
    revision: request.revision,
    epoch: request.epoch,
    priority: request.priority,
    ...fields,
  });
}

function makeClient(options = {}) {
  let port = options.port || new FakeMessagePort();
  let client = createWorkerClient({ port, ...options });
  return { client, port };
}

test('the worker envelope carries the versioned v1 contract and rejects malformed shapes', () => {
  let envelope = createWorkerEnvelope('request', 'runtime.batch', { a: 1 }, {
    id: 'r1',
    key: 's1',
    revision: 2,
    epoch: 3,
    priority: 1,
  });
  assert.deepEqual(envelope, {
    v: WORKER_PROTOCOL_VERSION,
    kind: 'request',
    id: 'r1',
    type: 'runtime.batch',
    key: 's1',
    revision: 2,
    epoch: 3,
    priority: 1,
    payload: { a: 1 },
  });
  assert.equal(isWorkerEnvelope(envelope), true);
  assert.equal(isWorkerEnvelope({ ...envelope, v: 2 }), false);
  assert.equal(isWorkerEnvelope({ ...envelope, kind: undefined }), false);
  assert.equal(isWorkerEnvelope({ ...envelope, type: 42 }), false);
  assert.equal(isWorkerEnvelope(null), false);
});

test('feature detection and the ?workers=off A/B switch disable worker use without spawning', async () => {
  assert.equal(isWorkerSupported({}), false);
  assert.equal(isWorkerSupported({ Worker: function Worker() {} }), true);
  assert.equal(workersEnabledByQuery(''), true);
  assert.equal(workersEnabledByQuery('?workers=on'), true);
  assert.equal(workersEnabledByQuery('?workers=off'), false);
  assert.equal(workersEnabledByQuery('?workers=0&x=1'), false);
  assert.equal(workersEnabledByQuery('?workers=false'), false);

  let spawned = 0;
  let client = createWorkerClient({
    search: '?workers=off',
    createWorker: () => {
      spawned += 1;
      return new FakeMessagePort();
    },
    fallback: (error) => ({ fallback: true, code: error.code }),
  });
  assert.equal(client.enabled, false);
  let result = await client.request('runtime.batch', { n: 1 });
  assert.deepEqual(result, { fallback: true, code: 'worker_disabled' });
  assert.equal(spawned, 0, '?workers=off must not construct a Worker');
  assert.equal(client.stats().spawned, 0);
});

test('a Worker is spawned lazily on first request and response envelopes correlate by id', async () => {
  let port = new FakeMessagePort();
  let spawned = 0;
  let client = createWorkerClient({
    createWorker: () => {
      spawned += 1;
      return port;
    },
  });

  assert.equal(spawned, 0, 'construction alone must not create a Worker');
  let pending = client.request('echo', { value: 42 }, { key: 'frame:1', epoch: 7, priority: 0 });
  assert.equal(spawned, 1, 'the first request spawns the worker');
  assert.equal(port.started, true);

  let sent = port.sentOfKind('request');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].v, 1);
  assert.equal(sent[0].id.startsWith('r'), true);
  assert.equal(sent[0].type, 'echo');
  assert.equal(sent[0].key, 'frame:1');
  assert.equal(sent[0].revision, 1, 'revision auto-increments per key');
  assert.equal(sent[0].epoch, 7);
  assert.deepEqual(sent[0].payload, { value: 42 });

  port.emitMessage(responseFor(sent[0], { echoed: 42 }));
  assert.deepEqual(await pending, { echoed: 42 });
  assert.equal(client.pendingCount, 0);
  assert.equal(client.stats().completed, 1);
  assert.equal(client.stats().spawned, 1);

  // A malformed or unknown-id message is ignored without throwing.
  port.emitMessage({ v: 99, kind: 'response', type: 'echo', id: 'missing' });
  port.emitMessage(responseFor(sent[0], { late: true }));
  assert.equal(client.stats().completed, 1, 'late/duplicate responses do not resolve anything');
  client.terminate();
});

test('latest-wins cancels an older pending request for the same key and sends a control cancel', async () => {
  let { client, port } = makeClient();
  let first = client.request('content.markdown', { text: 'old' }, { key: 'frame:m1', revision: 1 });
  let second = client.request('content.markdown', { text: 'new' }, { key: 'frame:m1', revision: 2 });

  await assert.rejects(first, (error) => error instanceof WorkerClientError && error.code === 'stale');
  let requests = port.sentOfKind('request');
  assert.equal(requests.length, 2);
  assert.deepEqual(requests.map((message) => message.revision), [ 1, 2 ]);

  let cancellations = port.sentOfKind('control').filter((message) => message.type === 'cancel');
  assert.equal(cancellations.length, 1);
  assert.equal(cancellations[0].key, 'frame:m1');
  assert.equal(cancellations[0].payload.id, requests[0].id);

  let olderRevision = client.request('content.markdown', { text: 'stale' }, { key: 'frame:m1', revision: 1 });
  await assert.rejects(olderRevision, (error) => error.code === 'stale');
  assert.equal(port.sentOfKind('request').length, 2, 'a stale explicit revision is never posted');

  port.emitMessage(responseFor(requests[1], { html: '<p>new</p>' }));
  assert.deepEqual(await second, { html: '<p>new</p>' });
  assert.ok(client.stats().stale >= 2);
  client.terminate();
});

test('the pending queue is bounded and priority-aware; overflow cancels or falls back', async () => {
  let { client, port } = makeClient({ maxPending: 2 });
  assert.equal(client.maxPending, 2);
  assert.ok(DEFAULT_WORKER_MAX_PENDING >= 16);

  let lowA = client.request('op', { n: 'a' }, { key: 'a', priority: 0 });
  let lowB = client.request('op', { n: 'b' }, { key: 'b', priority: 0 });
  assert.equal(client.pendingCount, 2);

  let worseNew = client.request('op', { n: 'c' }, { key: 'c', priority: 2, fallback: () => 'fallback-c' });
  assert.equal(await worseNew, 'fallback-c', 'a worse-priority request falls back instead of evicting visible work');
  assert.equal(client.pendingCount, 2);

  let third = client.request('op', { n: 'd' }, { key: 'd', priority: 0 });
  await assert.rejects(lowA, (error) => error.code === 'queue_full');
  assert.equal(client.pendingCount, 2);
  let requests = port.sentOfKind('request');
  assert.equal(requests.length, 3, 'a + b posted; c never posted; d posted after evicting a');
  assert.deepEqual(requests.map((message) => message.payload.n), [ 'a', 'b', 'd' ]);

  port.emitMessage(responseFor(requests[1], { done: 'b' }));
  port.emitMessage(responseFor(requests[2], { done: 'd' }));
  assert.deepEqual(await lowB, { done: 'b' });
  assert.deepEqual(await third, { done: 'd' });
  client.terminate();
});

test('worker error events, error responses, and timeouts all resolve through main fallback', async () => {
  let { client, port } = makeClient({
    fallback: (error, request) => ({ fallback: true, code: error.code, type: request.type }),
  });

  let inFlight = client.request('op', { n: 1 }, { key: 'k1' });
  port.emitError(new Error('worker exploded'));
  assert.deepEqual(await inFlight, { fallback: true, code: 'worker_failed', type: 'op' });
  assert.equal(client.enabled, false, 'a worker error marks the worker unavailable');
  assert.equal(port.closed, true, 'the client terminates/closes its failed worker');

  // A request after failure uses the main fallback without spawning again.
  let after = await client.request('op', { n: 2 }, { key: 'k2' });
  assert.deepEqual(after, { fallback: true, code: 'worker_unavailable', type: 'op' });

  // Error response envelope with a per-request fallback.
  let { client: c2, port: p2 } = makeClient();
  let errored = c2.request('op', { n: 3 }, { fallback: (error) => ({ fallback: error.code }) });
  let sent = p2.sentOfKind('request')[0];
  p2.emitMessage(createWorkerEnvelope('error', sent.type, { code: 'bad_input', message: 'nope' }, {
    id: sent.id,
    key: sent.key,
    revision: sent.revision,
  }));
  assert.deepEqual(await errored, { fallback: 'bad_input' });

  let { client: c3, port: p3 } = makeClient({ timeoutMs: 15 });
  let timedOut = c3.request('op', {}, { fallback: (error) => ({ fallback: error.code }) });
  assert.deepEqual(await timedOut, { fallback: 'timeout' });
  assert.equal(p3.sentOfKind('control').some((message) => message.type === 'cancel'), true);
  c2.terminate();
  c3.terminate();
});

test('requests without a fallback reject with structured errors, and terminate cleans up', async () => {
  let { client, port } = makeClient();
  let noFallback = client.request('op', {}, {});
  let send = port.sentOfKind('request')[0];
  port.emitMessage(createWorkerEnvelope('error', send.type, { code: 'boom', message: 'bad' }, {
    id: send.id,
    key: send.key,
    revision: send.revision,
  }));
  await assert.rejects(noFallback, (error) => error.code === 'boom' && /bad/.test(error.message));

  let pending = client.request('op', {}, {});
  client.terminate();
  await assert.rejects(pending, (error) => error.code === 'closed');
  assert.equal(port.closed, true);
  assert.equal(client.pendingCount, 0);
  assert.equal(port.listenerCount('message'), 0, 'listeners are removed on teardown');
  assert.equal(port.listenerCount('error'), 0);

  let unavailableClient = createWorkerClient({ scope: {}, search: '' });
  await assert.rejects(unavailableClient.request('op', {}), (error) => error.code === 'worker_unavailable');
  assert.equal((await unavailableClient.request('op', {}, { fallback: () => 'main' })), 'main');
  unavailableClient.terminate();
});

test('a throwing fallback rejects instead of wedging the request', async () => {
  let { client } = makeClient();
  let pending = client.request('op', {}, {
    fallback: () => {
      throw new Error('fallback exploded');
    },
  });
  client.terminate();
  await assert.rejects(pending, /Worker client terminated/);

  let { client: c2, port: p2 } = makeClient();
  let failing = c2.request('op', {}, {
    fallback: () => {
      throw new Error('fallback exploded');
    },
  });
  p2.emitError(new Error('worker died'));
  await assert.rejects(failing, /fallback exploded/);
});
