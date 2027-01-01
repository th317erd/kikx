'use strict';

// P1-B main-thread facade for the runtime-ingest worker. Spawns through
// WorkerClient, sends config snapshots, applies batches through the same parsed
// dispatch path as main, and falls back to the existing main-thread connection
// if Worker support is absent, disabled (`?workers=off`), or the worker fails.

import { createWorkerClient } from '../lib/worker-client.mjs';
import { workersEnabledByQuery } from '../lib/worker-protocol.mjs';
import { guardClientOperation, reportClientError } from '../lib/error-boundary.mjs';
import {
  applyRuntimeWorkerRefresh,
  dispatchParsedRuntimeEvent,
} from './kikx-runtime-events.mjs';
import {
  connectRuntimeEvents,
  setConnectionStatus,
} from './runtime-events-connection.mjs';
import { getScopeSessionID } from '../state/kikx-state.mjs';

const workerClients = new WeakMap();
let testClientFactory = null;

export function setRuntimeIngestClientFactory(factory = null) {
  testClientFactory = typeof factory === 'function' ? factory : null;
}

function runtimeWorkerURL() {
  return new URL('../workers/runtime-ingest-worker.mjs', import.meta.url).href;
}

export function isRuntimeIngestWorkerEnabled(app, options = {}) {
  if (app?._runtimeEventsForceMain === true)
    return false;
  if (options.search !== undefined) {
    if (!workersEnabledByQuery(options.search))
      return false;
  } else if (!workersEnabledByQuery(globalThis.location?.search || '')) {
    return false;
  }
  return Boolean(testClientFactory) || typeof globalThis.Worker === 'function';
}

export function buildRuntimeWorkerConfig(app) {
  let state = app?._state || {};
  let visibility = globalThis.document?.visibilityState;
  return {
    visible: visibility ? visibility === 'visible' : true,
    visibilityState: visibility || 'visible',
    selectedSessionID: state.selectedSessionID || '',
    frameFilters: state.frameFilters || null,
    sessionSearch: state.sessionSearch || '',
    scopeSessionID: getScopeSessionID(state) || '',
    sessionIDs: Array.isArray(state.sessionIDs) ? state.sessionIDs.slice(0, 200) : [],
    typingUntil: Number(app?._composerTypingUntil) || 0,
  };
}

export function syncRuntimeIngestWorkerConfig(app) {
  let client = workerClients.get(app);
  if (!client)
    return false;
  try {
    void client.request('runtime.config', buildRuntimeWorkerConfig(app), {
      key: 'runtime:config',
      fallback: () => null,
    }).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

function removeVisibilityListener(app) {
  let handler = app._runtimeIngestVisibilityHandler;
  let target = app._runtimeIngestVisibilityTarget;
  app._runtimeIngestVisibilityHandler = null;
  app._runtimeIngestVisibilityTarget = null;
  if (handler && target && typeof target.removeEventListener === 'function')
    target.removeEventListener('visibilitychange', handler);
}

function handleWorkerMessage(app, message) {
  if (!workerClients.has(app))
    return;
  let payload = message.payload && typeof message.payload === 'object' ? message.payload : {};

  if (message.type === 'runtime.batch') {
    let events = Array.isArray(payload.events) ? payload.events : [];
    guardClientOperation('kikx-runtime-events.workerBatch', () => {
      for (let data of events)
        dispatchParsedRuntimeEvent(app, data);
      applyRuntimeWorkerRefresh(app, payload.refresh || {});
    }, { eventCount: events.length });
    // Main owns the resync retry flag for the worker path (just as the main
    // EventSource path retries on the next live event via noteRuntimeEvent).
    // Retrying here prevents a failed catch-up from staying stale until the
    // next manual reconnect without turning every event into a new resync.
    if (app._runtimeEventsResyncNeeded && !app._runtimeEventsResyncInFlight
      && typeof app._onRuntimeEventsReconnect === 'function') {
      guardClientOperation('kikx-runtime-events.workerResyncRetry', () => app._onRuntimeEventsReconnect(), {
        eventCount: events.length,
      });
    }
    return;
  }

  if (message.type === 'runtime.status') {
    if (typeof payload.status === 'string')
      setConnectionStatus(app, payload.status, payload.kind || 'pending');
    if (payload.action === 'resync' && typeof app._onRuntimeEventsReconnect === 'function')
      guardClientOperation('kikx-runtime-events.workerResync', () => app._onRuntimeEventsReconnect());
    return;
  }

  if (message.type === 'runtime.error') {
    reportClientError('kikx-runtime-events.parse', new Error('Malformed runtime event payload'), {
      eventType: payload.eventType ?? null,
      dataPreview: payload.dataPreview ?? '',
      parseError: payload.parseError ?? '',
    });
  }
}

function fallbackToMain(app, error) {
  let client = workerClients.get(app);
  if (!client)
    return;
  workerClients.delete(app);
  removeVisibilityListener(app);
  try {
    client.terminate();
  } catch {}
  app._runtimeIngestClient = null;
  app._runtimeEventsForceMain = true;
  if (error)
    reportClientError('kikx-runtime-events.workerFallback', new Error('Runtime worker unavailable; using main connection'), {
      code: error.code || 'worker_error',
      message: error.message || String(error),
    });
  connectRuntimeEvents(app);
}

export function connectRuntimeEventsViaWorker(app, options = {}) {
  if (!isRuntimeIngestWorkerEnabled(app, options))
    return false;

  disconnectRuntimeIngestWorker(app);
  let client = testClientFactory
    ? testClientFactory()
    : createWorkerClient({
      workerURL: runtimeWorkerURL(),
      search: options.search ?? (globalThis.location?.search || ''),
    });
  if (!client)
    return false;

  client.onEvent = (message) => handleWorkerMessage(app, message);
  client.onError = (error) => fallbackToMain(app, error);

  workerClients.set(app, client);
  app._runtimeIngestClient = client;

  let doc = globalThis.document;
  if (doc && typeof doc.addEventListener === 'function') {
    app._runtimeIngestVisibilityTarget = doc;
    app._runtimeIngestVisibilityHandler = () => syncRuntimeIngestWorkerConfig(app);
    doc.addEventListener('visibilitychange', app._runtimeIngestVisibilityHandler);
  }

  try {
    void client.request('runtime.start', buildRuntimeWorkerConfig(app), {
      key: 'runtime:start',
      timeoutMs: 5000,
      fallback: () => {
        fallbackToMain(app, null);
        return null;
      },
    }).catch(() => {});
  } catch (error) {
    fallbackToMain(app, error);
    return true;
  }
  return true;
}

export function disconnectRuntimeIngestWorker(app) {
  let client = workerClients.get(app);
  if (!client) {
    app._runtimeIngestClient = null;
    return false;
  }
  workerClients.delete(app);
  removeVisibilityListener(app);
  app._runtimeIngestClient = null;
  try {
    client.terminate();
  } catch {}
  return true;
}
