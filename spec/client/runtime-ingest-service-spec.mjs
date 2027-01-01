'use strict';

// P1-B runtime-ingest worker core protocol tests (no real Worker needed):
// transport owns EventSource, parses/routes/coalesces, bounds batches, and posts
// status/error/batch envelopes. Main fallback path stays the existing module.

import assert from 'node:assert/strict';
import test from 'node:test';

import { createRuntimeIngestService } from '../../src/client/lib/runtime-ingest-service.mjs';
import { createWorkerEnvelope } from '../../src/client/lib/worker-protocol.mjs';

class FakeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = FakeEventSource.CONNECTING;
    this.listeners = new Map();
    this.closed = false;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type))
      this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }

  emit(type, event = {}) {
    if (type === 'open')
      this.readyState = FakeEventSource.OPEN;
    for (let listener of this.listeners.get(type) || [])
      listener({ type, target: this, ...event });
  }

  emitEvent(type, payload) {
    this.emit(type, { data: typeof payload === 'string' ? payload : JSON.stringify(payload) });
  }

  close() {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }
}

function makeService() {
  let posted = [];
  let scheduled = [];
  let service = createRuntimeIngestService({
    post: (envelope) => posted.push(envelope),
    scheduler: (callback) => {
      let handle = { callback, cancelled: false };
      scheduled.push(handle);
      return handle;
    },
    cancelScheduler: (handle) => {
      if (handle)
        handle.cancelled = true;
    },
  });
  function flushScheduled() {
    let handles = scheduled.splice(0);
    for (let handle of handles) {
      if (!handle.cancelled)
        handle.callback();
    }
  }
  return { service, posted, flushScheduled, scheduled };
}

function source() {
  return FakeEventSource.instances.at(-1);
}

async function settle() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function batches(posted) {
  return posted.filter((message) => message.kind === 'event' && message.type === 'runtime.batch');
}

function statuses(posted) {
  return posted.filter((message) => message.kind === 'event' && message.type === 'runtime.status');
}

test.after(() => {
  delete globalThis.EventSource;
  FakeEventSource.instances = [];
});

test('runtime-ingest service starts EventSource in-worker, posts status, and coalesces frame bursts', async () => {
  FakeEventSource.instances = [];
  globalThis.EventSource = FakeEventSource;
  let { service, posted, flushScheduled } = makeService();

  try {
    service.start({ visible: false, selectedSessionID: 's1' });
    assert.equal(FakeEventSource.instances.length, 1);
    assert.equal(source().url, '/api/v1/events');

    source().emit('open');
    await settle();
    assert.ok(statuses(posted).some((entry) =>
      entry.payload.status === 'Connected' && entry.payload.kind === 'ready'));

    source().emitEvent('connected', { type: 'connected' });
    for (let index = 0; index < 80; index += 1) {
      source().emitEvent('frame.updated', {
        type: 'frame.updated',
        sessionID: 's1',
        frame: { id: 'f1', type: 'AgentMessage', content: { text: `latest ${index}` } },
      });
    }
    assert.equal(batches(posted).length, 0, 'frames wait for the flush window');
    flushScheduled();

    let batch = batches(posted).at(-1);
    assert.equal(batch.payload.events.length, 1, '80 updates for one frame collapse to one event');
    assert.equal(batch.payload.events[0].frame.content.text, 'latest 79');
    assert.equal(batch.payload.refresh.questions, false);
  } finally {
    service.stop();
  }
});

test('runtime-ingest service coalesces question/session/plugin classes with terminal precedence', async () => {
  FakeEventSource.instances = [];
  globalThis.EventSource = FakeEventSource;
  let { service, posted, flushScheduled } = makeService();
  try {
    service.start({ visible: false });
    source().emit('open');
    source().emitEvent('question.asked', {
      type: 'question.asked',
      questions: [ { id: 'q1', status: 'open', text: 'open' } ],
    });
    source().emitEvent('question.answered', {
      type: 'question.answered',
      question: { id: 'q1', status: 'answered', answer: 'yes' },
    });
    source().emitEvent('question.asked', {
      type: 'question.asked',
      questions: [ { id: 'q1', status: 'open', text: 'stale' } ],
    });
    for (let index = 0; index < 10; index += 1) {
      source().emitEvent('session.saved', { type: 'session.saved', session: { id: 's1', title: `t${index}` } });
      source().emitEvent('plugin.changed', { type: 'plugin.changed', pluginID: 'p', action: 'install' });
    }
    flushScheduled();
    let events = batches(posted).at(-1).payload.events;
    assert.equal(events.length, 3, 'one question id, one session id, one plugin signature');
    let question = events.find((entry) => entry.type === 'question.answered');
    assert.ok(question, 'terminal question event is preserved');
    assert.equal(events.find((entry) => entry.type === 'session.saved').session.title, 't9');
    assert.equal(events.filter((entry) => entry.type === 'plugin.changed').length, 1);
  } finally {
    service.stop();
  }
});

test('runtime-ingest service bounds frame queue and reports dropped sessions for refresh', async () => {
  FakeEventSource.instances = [];
  globalThis.EventSource = FakeEventSource;
  let { service, posted, flushScheduled } = makeService();
  try {
    service.start({ visible: false });
    source().emit('open');
    for (let index = 0; index < 520; index += 1) {
      source().emitEvent('frame.added', {
        type: 'frame.added',
        sessionID: 's1',
        frame: { id: `f${index}`, type: 'UserMessage', content: { text: `row ${index}` } },
      });
    }
    flushScheduled();
    let batch = batches(posted).at(-1);
    assert.equal(batch.payload.events.length, 500);
    assert.equal(batch.payload.events[0].frame.id, 'f20');
    assert.deepEqual(batch.payload.refresh.sessionIDs, [ 's1' ]);
  } finally {
    service.stop();
  }
});

test('runtime-ingest service posts parse errors and handles request control envelopes', async () => {
  FakeEventSource.instances = [];
  globalThis.EventSource = FakeEventSource;
  let { service, posted } = makeService();
  try {
    let startResponse = service.handleRequest(createWorkerEnvelope('request', 'runtime.start', {
      visible: false,
    }, { id: 's1' }));
    assert.equal(startResponse.kind, 'response');
    assert.equal(startResponse.payload.started, true);
    source().emit('open');
    source().emit('frame.added', { data: '{bad json' });
    await settle();
    let parseError = posted.find((entry) => entry.type === 'runtime.error');
    assert.ok(parseError);
    assert.equal(parseError.payload.eventType, 'frame.added');
    assert.match(parseError.payload.dataPreview, /^\{bad json/);

    let configResponse = service.handleRequest(createWorkerEnvelope('request', 'runtime.config', {
      visible: true,
      selectedSessionID: 's9',
      frameFilters: { deleted: true },
    }, { id: 'c1' }));
    assert.equal(configResponse.kind, 'response');
    assert.equal(configResponse.payload.config.selectedSessionID, 's9');

    let unsupported = service.handleRequest(createWorkerEnvelope('request', 'runtime.unknown', {}, { id: 'u1' }));
    assert.equal(unsupported.kind, 'error');
    assert.equal(unsupported.payload.code, 'unsupported_type');

    let flushResponse = service.handleRequest(createWorkerEnvelope('request', 'runtime.flush', {}, { id: 'f1' }));
    assert.equal(flushResponse.kind, 'response');

    let stopResponse = service.handleRequest(createWorkerEnvelope('request', 'runtime.stop', {}, { id: 'st1' }));
    assert.equal(stopResponse.kind, 'response');
    assert.equal(service.isStarted(), false);
  } finally {
    service.stop();
  }
});

test('runtime-ingest service posts one resync per gap, not one per event after the gap', async () => {
  FakeEventSource.instances = [];
  globalThis.EventSource = FakeEventSource;
  let { service, posted, flushScheduled } = makeService();
  let resyncRequests = () => statuses(posted).filter((entry) => entry.payload.action === 'resync').length;
  try {
    service.start({ visible: false });
    source().emit('open');
    await settle();
    assert.equal(resyncRequests(), 0, 'first open is covered by initial loads');

    // A closed stream marks a gap. Every later event must not re-request the
    // same resync until another reconnect actually happens.
    source().readyState = FakeEventSource.CLOSED;
    source().emit('error');
    for (let index = 0; index < 5; index += 1) {
      source().emitEvent('frame.updated', {
        type: 'frame.updated',
        sessionID: 's1',
        frame: { id: `gap-${index}`, type: 'AgentMessage', content: { text: `event ${index}` } },
      });
    }
    await settle();
    assert.equal(resyncRequests(), 1, 'post-gap events share one resync request');

    // Re-opening is one new gap notification, not two (onRuntimeEventsOpen calls
    // the reconnect hook itself) and subsequent events stay quiet again.
    source().emit('open');
    for (let index = 0; index < 5; index += 1) {
      source().emitEvent('frame.updated', {
        type: 'frame.updated',
        sessionID: 's1',
        frame: { id: `reopen-${index}`, type: 'AgentMessage', content: { text: `reopen ${index}` } },
      });
    }
    await settle();
    flushScheduled();
    assert.equal(resyncRequests(), 2, 'one resync on the error gap, one on re-open');
  } finally {
    service.stop();
  }
});

test('runtime-ingest heartbeat seq window detects a dead subscription behind healthy heartbeats', async () => {
  FakeEventSource.instances = [];
  globalThis.EventSource = FakeEventSource;
  let { service } = makeService();
  try {
    service.start({ visible: false });
    source().emit('open');
    source().emitEvent('heartbeat', { type: 'heartbeat', seq: 1 });
    source().emitEvent('heartbeat', { type: 'heartbeat', seq: 2 });
    assert.equal(FakeEventSource.instances.length, 2, 'seq advance with zero events reconnects');
    let second = source();
    assert.notEqual(second, FakeEventSource.instances[0]);
    second.emit('open');
    await settle();
  } finally {
    service.stop();
  }
});
