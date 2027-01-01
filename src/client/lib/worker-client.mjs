'use strict';

// P1-A: bounded, latest-wins worker client facade.
//
// All worker traffic uses the versioned envelope from the WebWorker plan §5.2:
//   { v: 1, kind, id, type, key, revision, epoch, priority, payload }
//
// The client owns feature detection, lazy worker spawn (no Worker constructed
// until a request needs it), request/reply correlation, per-key latest-wins
// cancellation, a bounded pending queue with priority-aware overflow, and
// main-thread fallback when the worker is unavailable, disabled (?workers=off),
// errors, or times out. It never moves app state; callers keep authoritative
// state on main and pass a fallback for every interactive path.

import {
  DEFAULT_WORKER_MAX_PENDING,
  WorkerClientError,
  createWorkerEnvelope,
  isWorkerEnvelope,
  isWorkerSupported,
  workersEnabledByQuery,
} from './worker-protocol.mjs';

export {
  DEFAULT_WORKER_MAX_PENDING,
  WORKER_PROTOCOL_VERSION,
  WorkerClientError,
  createWorkerEnvelope,
  isWorkerEnvelope,
  isWorkerSupported,
  workersEnabledByQuery,
} from './worker-protocol.mjs';

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function nonNegativeNumber(value, fallback) {
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function normalizeError(reason) {
  if (reason instanceof WorkerClientError)
    return reason;
  if (reason instanceof Error)
    return new WorkerClientError(reason.message || 'Worker error', 'worker_error', reason);
  return new WorkerClientError('Worker error', 'worker_error', reason ?? null);
}

export class WorkerClient {
  constructor(options = {}) {
    let scope = options.scope || globalThis;
    let search = options.search !== undefined ? options.search : (scope.location?.search || '');
    this.maxPending = positiveInteger(options.maxPending, DEFAULT_WORKER_MAX_PENDING);
    this.defaultTimeoutMs = nonNegativeNumber(options.timeoutMs, 0);
    this.defaultFallback = typeof options.fallback === 'function' ? options.fallback : null;
    this.onError = typeof options.onError === 'function' ? options.onError : null;
    this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : null;
    this._scope = scope;
    this._enabled = options.enabled !== false && workersEnabledByQuery(search);
    this._createWorker = typeof options.createWorker === 'function' ? options.createWorker : null;
    this._workerURL = options.workerURL ?? null;
    this._workerOptions = options.workerOptions || { type: 'module' };
    this._ownsPort = options.ownsPort !== false;
    this._port = null;
    this._owned = null;
    this._listenerPort = null;
    this._listeners = null;
    this._closed = false;
    this._failed = false;
    this._nextID = 1;
    this._pending = new Map();
    this._latestRevisionByKey = new Map();
    this._stats = {
      spawned: 0,
      completed: 0,
      failed: 0,
      stale: 0,
      cancelled: 0,
      fallback: 0,
      queueOverflow: 0,
    };

    if (options.port && this._enabled)
      this._attach(options.port, false);
  }

  get enabled() {
    return this._enabled && !this._closed && !this._failed;
  }

  get pendingCount() {
    return this._pending.size;
  }

  stats() {
    return {
      enabled: this.enabled,
      pending: this._pending.size,
      maxPending: this.maxPending,
      ...this._stats,
    };
  }

  request(type, payload = {}, options = {}) {
    if (typeof type !== 'string' || !type)
      return Promise.reject(new WorkerClientError('Worker request type is required', 'invalid_request'));

    let key = typeof options.key === 'string' ? options.key : '';
    let priority = Number.isFinite(options.priority) ? options.priority : 0;
    let revision = Number.isFinite(options.revision) ? options.revision : 0;
    let requestInfo = {
      type,
      payload,
      key,
      revision,
      epoch: Number.isFinite(options.epoch) ? options.epoch : 0,
      priority,
      envelope: null,
    };

    if (key) {
      let latest = this._latestRevisionByKey.get(key);
      if (Number.isFinite(options.revision)) {
        if (latest != null && revision < latest) {
          this._stats.stale += 1;
          return Promise.reject(new WorkerClientError('Stale worker request revision', 'stale'));
        }
      } else {
        revision = (latest ?? 0) + 1;
      }
      this._latestRevisionByKey.set(key, latest == null ? revision : Math.max(latest, revision));
      requestInfo.revision = revision;
      this._cancelKeyPending(key, new WorkerClientError('Worker request superseded', 'stale'));
    }

    let envelope = createWorkerEnvelope('request', type, payload, {
      id: options.id !== undefined ? String(options.id) : `r${this._nextID++}`,
      key,
      revision,
      epoch: requestInfo.epoch,
      priority,
    });
    requestInfo.envelope = envelope;

    if (this._pending.has(envelope.id))
      return Promise.reject(new WorkerClientError('Duplicate worker request id', 'invalid_request'));

    if (this._closed)
      return this._fallbackOrReject(requestInfo, new WorkerClientError('Worker client closed', 'closed'), options);

    if (this._pending.size >= this.maxPending) {
      let victim = this._pickOverflowVictim();
      if (!victim || victim.priority < priority) {
        this._stats.queueOverflow += 1;
        return this._fallbackOrReject(requestInfo, new WorkerClientError('Worker queue full', 'queue_full'), options);
      }

      this._stats.queueOverflow += 1;
      this._removePending(victim);
      this._sendCancel(victim.envelope);
      this._resolveFailure(victim, new WorkerClientError('Worker queue full', 'queue_full'), true);
    }

    let port = this._ensurePort();
    if (!port) {
      let error = this._enabled
        ? new WorkerClientError('Worker unavailable', 'worker_unavailable')
        : new WorkerClientError('Worker disabled', 'worker_disabled');
      return this._fallbackOrReject(requestInfo, error, options);
    }

    let timeoutMs = nonNegativeNumber(options.timeoutMs, this.defaultTimeoutMs);
    return new Promise((resolve, reject) => {
      let pending = {
        envelope,
        priority,
        fallback: typeof options.fallback === 'function' ? options.fallback : null,
        resolve,
        reject,
        timer: null,
      };
      this._pending.set(envelope.id, pending);

      if (timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          if (!this._pending.has(envelope.id))
            return;
          this._stats.failed += 1;
          this._removePending(pending);
          this._resolveFailure(pending, new WorkerClientError('Worker request timed out', 'timeout'), true);
          this._sendCancel(envelope);
        }, timeoutMs);
      }

      try {
        port.postMessage(envelope);
      } catch (error) {
        this._failWorker(error);
      }
    });
  }

  cancel(key) {
    if (typeof key !== 'string' || !key)
      return 0;
    return this._cancelKeyPending(key, new WorkerClientError('Worker request cancelled', 'cancelled'));
  }

  terminate() {
    if (this._closed)
      return;

    this._closed = true;
    let pending = [ ...this._pending.values() ];
    this._pending.clear();
    for (let entry of pending) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      entry.reject(new WorkerClientError('Worker client terminated', 'closed'));
    }

    let port = this._port;
    let owned = this._owned;
    this._detach();
    this._port = null;
    this._owned = null;

    try {
      if (owned && typeof owned.terminate === 'function')
        owned.terminate();
      else if (port && this._ownsPort && typeof port.close === 'function')
        port.close();
    } catch {}
  }

  _ensurePort() {
    if (this._port)
      return this._port;
    if (this._closed || !this._enabled || this._failed)
      return null;

    let worker = null;
    try {
      if (this._createWorker) {
        worker = this._createWorker();
      } else if (this._workerURL && isWorkerSupported(this._scope)) {
        let WorkerCtor = this._scope.Worker;
        worker = new WorkerCtor(this._workerURL, this._workerOptions);
      }
    } catch (error) {
      this._failed = true;
      this._notifyError(normalizeError(error));
      return null;
    }

    if (!worker) {
      this._failed = true;
      return null;
    }

    this._stats.spawned += 1;
    this._attach(worker, true);
    return worker;
  }

  _attach(port, owned) {
    this._detach();
    this._port = port;
    this._listenerPort = port;
    this._owned = owned ? port : null;

    let onMessage = (event) => {
      let data = event && typeof event === 'object' && 'data' in event ? event.data : event;
      this._handleMessage(data);
    };
    let onError = (event) => {
      let reason = event?.error || event?.reason || event?.message || event;
      this._failWorker(reason);
    };

    if (typeof port.addEventListener === 'function') {
      port.addEventListener('message', onMessage);
      port.addEventListener('messageerror', onError);
      if (owned || typeof port.onerror === 'function' || 'onerror' in port)
        port.addEventListener('error', onError);
      this._listeners = { mode: 'events', onMessage, onError, port };
      try {
        port.start?.();
      } catch {}
      return;
    }

    port.onmessage = onMessage;
    port.onerror = onError;
    this._listeners = { mode: 'properties', onMessage, onError, port };
  }

  _detach() {
    let listeners = this._listeners;
    let port = this._listenerPort;
    this._listeners = null;
    this._listenerPort = null;
    if (!listeners || !port)
      return;

    if (listeners.mode === 'events') {
      try {
        port.removeEventListener?.('message', listeners.onMessage);
        port.removeEventListener?.('messageerror', listeners.onError);
        port.removeEventListener?.('error', listeners.onError);
      } catch {}
    } else {
      if (port.onmessage === listeners.onMessage)
        port.onmessage = null;
      if (port.onerror === listeners.onError)
        port.onerror = null;
    }
  }

  _handleMessage(message) {
    if (!isWorkerEnvelope(message))
      return false;

    if (message.kind === 'event') {
      try {
        this.onEvent?.(message);
      } catch {}
      return true;
    }

    if (message.kind !== 'response' && message.kind !== 'error')
      return false;

    let pending = this._pending.get(message.id);
    if (!pending)
      return false;

    let latest = pending.envelope.key
      ? this._latestRevisionByKey.get(pending.envelope.key)
      : null;
    if (latest != null && latest > pending.envelope.revision) {
      this._stats.stale += 1;
      this._removePending(pending);
      pending.reject(new WorkerClientError('Stale worker response', 'stale'));
      return true;
    }

    this._removePending(pending);
    if (message.kind === 'error') {
      let payload = message.payload && typeof message.payload === 'object' ? message.payload : {};
      this._stats.failed += 1;
      let error = new WorkerClientError(payload.message || 'Worker request failed', payload.code || 'worker_error');
      this._resolveFailure(pending, error, true);
      return true;
    }

    this._stats.completed += 1;
    pending.resolve(message.payload);
    return true;
  }

  _cancelKeyPending(key, error) {
    let count = 0;
    for (let pending of [ ...this._pending.values() ]) {
      if (pending.envelope.key !== key)
        continue;
      this._removePending(pending);
      count += 1;
      if (error.code === 'stale')
        this._stats.stale += 1;
      else
        this._stats.cancelled += 1;
      pending.reject(error);
      this._sendCancel(pending.envelope);
    }
    return count;
  }

  _pickOverflowVictim() {
    let victim = null;
    for (let pending of this._pending.values()) {
      if (!victim || pending.priority > victim.priority)
        victim = pending;
    }
    return victim;
  }

  _removePending(pending) {
    this._pending.delete(pending.envelope.id);
    if (pending.timer) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
  }

  _resolveFailure(pending, error, allowFallback) {
    let fallback = allowFallback ? (pending.fallback || this.defaultFallback) : null;
    if (!fallback) {
      pending.reject(error);
      return;
    }

    this._stats.fallback += 1;
    let requestInfo = {
      type: pending.envelope.type,
      payload: pending.envelope.payload,
      key: pending.envelope.key,
      revision: pending.envelope.revision,
      epoch: pending.envelope.epoch,
      priority: pending.priority,
      envelope: pending.envelope,
    };
    try {
      Promise.resolve(fallback(error, requestInfo)).then(pending.resolve, pending.reject);
    } catch (fallbackError) {
      pending.reject(fallbackError);
    }
  }

  _fallbackOrReject(requestInfo, error, options) {
    let fallback = typeof options.fallback === 'function' ? options.fallback : this.defaultFallback;
    this._stats.failed += 1;
    if (!fallback)
      return Promise.reject(error);

    this._stats.fallback += 1;
    try {
      return Promise.resolve(fallback(error, requestInfo));
    } catch (fallbackError) {
      return Promise.reject(fallbackError);
    }
  }

  _sendCancel(envelope) {
    let port = this._port;
    if (!port)
      return;

    let cancelEnvelope = createWorkerEnvelope('control', 'cancel', {
      id: envelope.id,
      type: envelope.type,
    }, {
      id: `c${envelope.id}`,
      key: envelope.key,
      revision: envelope.revision,
      epoch: envelope.epoch,
      priority: envelope.priority,
    });
    try {
      port.postMessage(cancelEnvelope);
    } catch {}
  }

  _failWorker(reason) {
    let normalized = normalizeError(reason);
    let error = new WorkerClientError(normalized.message || 'Worker failed', 'worker_failed', normalized);
    this._failed = true;
    this._stats.failed += this._pending.size;
    this._notifyError(error);

    let port = this._port;
    let owned = this._owned;
    this._detach();
    this._port = null;
    this._owned = null;
    try {
      if (owned && typeof owned.terminate === 'function')
        owned.terminate();
      else if (port && typeof port.close === 'function' && this._ownsPort)
        port.close();
    } catch {}

    let pending = [ ...this._pending.values() ];
    this._pending.clear();
    for (let entry of pending) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      let message = error;
      this._resolveFailure(entry, message, true);
    }
  }

  _notifyError(error) {
    if (!this.onError)
      return;
    try {
      this.onError(error);
    } catch {}
  }
}

export function createWorkerClient(options = {}) {
  return new WorkerClient(options);
}
