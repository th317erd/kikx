'use strict';

// P1-B main facade tests: worker spawn/config/batch application/status/resync,
// fallback to main connection on worker error or ?workers=off, and cleanup.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

import { installDom } from './support/mini-dom.mjs';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { document } = installDom();
globalThis.document = document;
let docListeners = new Map();
document.addEventListener = (type, listener) => {
  if (!docListeners.has(type))
    docListeners.set(type, []);
  docListeners.get(type).push(listener);
};
document.removeEventListener = (type, listener) => {
  let list = docListeners.get(type) || [];
  let index = list.indexOf(listener);
  if (index >= 0)
    list.splice(index, 1);
};

const {
  buildRuntimeWorkerConfig,
  connectRuntimeEventsViaWorker,
  disconnectRuntimeIngestWorker,
  setRuntimeIngestClientFactory,
  syncRuntimeIngestWorkerConfig,
} = await import('../../src/client/components/runtime-ingest-client.mjs');
const { flushFrameRuntimeEvents, onRuntimeEventsOpen } = await import('../../src/client/components/kikx-runtime-events.mjs');
const { createSessionStateSnapshot } = await import('../../src/client/state/session-state-utils.mjs');
const { setAnimationFrameScheduler } = await import('../../src/client/components/kikx-app-helpers.mjs');
const { createWorkerEnvelope } = await import('../../src/client/lib/worker-protocol.mjs');
const { defaultFrameWindowFilters } = await import('../../src/shared/frame-window-filters.mjs');
const EXPECTED_FILTERS = defaultFrameWindowFilters();

let scheduledFrames = [];
setAnimationFrameScheduler((callback) => {
  scheduledFrames.push(callback);
  return scheduledFrames.length;
});

test.after(() => {
  scheduledFrames = [];
  setAnimationFrameScheduler(null);
  setRuntimeIngestClientFactory(null);
  delete globalThis.EventSource;
});

class FakeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = FakeEventSource.CONNECTING;
    this.listeners = new Map();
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

  close() {
    this.readyState = FakeEventSource.CLOSED;
  }
}

function makeApp() {
  let state = createSessionStateSnapshot({
    sessionIDs: [ 's1' ],
    sessionDetailsByID: { s1: { id: 's1', title: 'One' } },
    framesBySessionID: { s1: [] },
    sessionPagingByID: {},
  });
  state.selectedSessionID = 's1';
  state.frameFilters = EXPECTED_FILTERS;
  state.sessionSearch = 'needle';
  state.navigationStack = [ { sessionID: 's1', collapsed: false } ];
  state.questionsState = { questions: [], counts: { open: 0 } };
  let app = {
    isConnected: true,
    _state: state,
    _eventSource: null,
    _composerTypingUntil: 0,
    _runtimeEventsDispatch: () => {},
    _onRuntimeEventsOpen: () => {},
    _onRuntimeEventsError: () => {},
    _onRuntimeEventsReconnect: () => { app.resyncCalls += 1; },
    _requestRender() {},
    _schedulePreviewRefresh() {},
    _syncFrameThread() {},
    _syncSessionShell() { return true; },
    _syncQuestionShell() { return true; },
    _loadQuestions: () => Promise.resolve(),
    _loadSessions: () => Promise.resolve(),
    _loadFrames: () => Promise.resolve(),
    resyncCalls: 0,
  };
  return app;
}

function makeFakeClient() {
  let requests = [];
  let client = {
    enabled: true,
    terminated: false,
    onEvent: null,
    onError: null,
    request(type, payload, options) {
      requests.push({ type, payload, options });
      return Promise.resolve({ ok: true });
    },
    terminate() {
      client.terminated = true;
    },
  };
  return { client, requests };
}

function flushFrames() {
  let callbacks = scheduledFrames.splice(0);
  for (let callback of callbacks)
    callback();
}

test.afterEach(() => {
  setRuntimeIngestClientFactory(null);
});

test('connectRuntimeEventsViaWorker sends config, applies worker batches, and syncs status/resync', () => {
  let app = makeApp();
  let fake = makeFakeClient();
  setRuntimeIngestClientFactory(() => fake.client);

  assert.equal(connectRuntimeEventsViaWorker(app), true);
  assert.equal(fake.requests.length, 1);
  assert.equal(fake.requests[0].type, 'runtime.start');
  assert.equal(fake.requests[0].payload.selectedSessionID, 's1');
  assert.equal(fake.requests[0].payload.sessionSearch, 'needle');
  assert.deepEqual(fake.requests[0].payload.frameFilters, EXPECTED_FILTERS);
  assert.equal(fake.requests[0].payload.scopeSessionID, 's1');

  let config = buildRuntimeWorkerConfig(app);
  assert.equal(config.visible, true);
  let visibilityHandler = app._runtimeIngestVisibilityHandler;
  assert.equal(typeof visibilityHandler, 'function');
  assert.equal((docListeners.get('visibilitychange') || []).length, 1);
  syncRuntimeIngestWorkerConfig(app);
  assert.equal(fake.requests.at(-1).type, 'runtime.config');

  fake.client.onEvent(createWorkerEnvelope('event', 'runtime.status', {
    status: 'Connected',
    kind: 'ready',
    action: 'status',
  }));
  assert.equal(app._state.connectionStatus, 'Connected');
  assert.equal(app._state.connectionStatusKind, 'ready');

  fake.client.onEvent(createWorkerEnvelope('event', 'runtime.status', {
    status: 'Connected',
    kind: 'ready',
    action: 'resync',
  }));
  assert.equal(app.resyncCalls, 1);

  fake.client.onEvent(createWorkerEnvelope('event', 'runtime.batch', {
    events: [
      {
        type: 'frame.updated',
        sessionID: 's1',
        frame: { id: 'f1', type: 'UserMessage', content: { text: 'worker needle frame' } },
      },
      {
        type: 'tokens.updated',
        tokenUsage: {},
        totalTokensUsed: 42,
      },
    ],
    refresh: { questions: true, sessions: false, plugins: false, sessionIDs: [ 's1' ] },
  }));
  assert.equal(app._state.totalTokensUsed, 42, 'tokens event applies immediately through parsed dispatch');
  flushFrames();
  assert.equal(app._state.framesBySessionID.s1.length, 1);
  assert.equal(app._state.framesBySessionID.s1[0].content.text, 'worker needle frame');

  // A failed worker-path resync retries on the next live batch, matching the
  // main connection's noteRuntimeEvent behavior; it must not wait for another
  // manual reconnect.
  app._runtimeEventsResyncNeeded = true;
  fake.client.onEvent(createWorkerEnvelope('event', 'runtime.batch', {
    events: [],
    refresh: { questions: false, sessions: false, plugins: false, sessionIDs: [] },
  }));
  assert.equal(app.resyncCalls, 2, 'a live worker batch retries a failed resync');
  app._runtimeEventsResyncNeeded = false;

  fake.client.onEvent(createWorkerEnvelope('event', 'runtime.error', {
    eventType: 'message',
    dataPreview: '{bad',
    parseError: 'Unexpected token',
  }));

  assert.equal(disconnectRuntimeIngestWorker(app), true);
  assert.equal(fake.client.terminated, true);
  assert.equal(app._runtimeIngestVisibilityHandler, null);
  assert.equal((docListeners.get('visibilitychange') || []).length, 0);
  assert.equal(disconnectRuntimeIngestWorker(app), false);
});

test('worker failure falls back to the main connection and ?workers=off stays on main', () => {
  FakeEventSource.instances = [];
  globalThis.EventSource = FakeEventSource;
  let app = makeApp();
  let fake = makeFakeClient();
  setRuntimeIngestClientFactory(() => fake.client);

  assert.equal(connectRuntimeEventsViaWorker(app), true);
  assert.equal(fake.client.onError && typeof fake.client.onError, 'function');
  fake.client.onError(Object.assign(new Error('worker died'), { code: 'worker_failed' }));

  assert.equal(fake.client.terminated, true);
  assert.equal(app._runtimeEventsForceMain, true);
  assert.equal(FakeEventSource.instances.length, 1, 'main EventSource connection started on fallback');
  assert.equal(FakeEventSource.instances[0].url, '/api/v1/events');

  let app2 = makeApp();
  let fake2 = makeFakeClient();
  setRuntimeIngestClientFactory(() => fake2.client);
  assert.equal(connectRuntimeEventsViaWorker(app2, { search: '?workers=off' }), false);
  assert.equal(fake2.requests.length, 0);
});

test('worker fallback also occurs when start request rejects through fallback callback', async () => {
  FakeEventSource.instances = [];
  globalThis.EventSource = FakeEventSource;
  let app = makeApp();
  let fake = makeFakeClient();
  let failRequest = true;
  fake.client.request = (type, payload, options) => {
    fake.requests.push({ type, payload, options });
    if (failRequest) {
      failRequest = false;
      return Promise.resolve(options.fallback?.({ code: 'worker_unavailable' }));
    }
    return Promise.resolve({ ok: true });
  };
  setRuntimeIngestClientFactory(() => fake.client);
  assert.equal(connectRuntimeEventsViaWorker(app), true);
  await Promise.resolve();
  assert.equal(app._runtimeEventsForceMain, true);
  assert.equal(FakeEventSource.instances.length, 1);
});
