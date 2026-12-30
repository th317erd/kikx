'use strict';

import {
  DEFAULT_SSE_COALESCE_DELAY_MS,
  DEFAULT_SSE_COALESCE_LIMIT,
  DEFAULT_SSE_PHANTOM_COALESCE_DELAY_MS,
} from './events.mjs';

// One gateway per server process. Frame runtimes emit a very high volume of
// thinking/message deltas; letting every SSE connection own its own buffer
// duplicates both memory and work. The gateway subscribes once, retains the
// newest update per session/frame/type, and fans out bounded batches to all
// connected clients. The `dispatchBatch` method is the seam for future jitter:
// a different dispatcher can round-robin batches across clients without changing
// event collection or transport code.
export class RuntimeEventGateway {
  constructor({
    frameRuntime,
    batchIntervalMs = DEFAULT_SSE_COALESCE_DELAY_MS,
    phantomIntervalMs = null,
    batchLimit = DEFAULT_SSE_COALESCE_LIMIT,
    logger = console,
  } = {}) {
    if (!frameRuntime || typeof frameRuntime.on !== 'function')
      throw new TypeError('RuntimeEventGateway requires a frame runtime event emitter');

    this.frameRuntime = frameRuntime;
    this.batchIntervalMs = normalizeNonNegative(batchIntervalMs, DEFAULT_SSE_COALESCE_DELAY_MS);
    // Keep the production default at 1s for phantom frames, while tests that
    // pin an explicit fast batchIntervalMs keep the old fast cadence unless
    // they opt into a slower phantom window explicitly.
    let explicitBatch = arguments[0]?.batchIntervalMs != null;
    this.phantomIntervalMs = phantomIntervalMs != null
      ? normalizeNonNegative(phantomIntervalMs, DEFAULT_SSE_PHANTOM_COALESCE_DELAY_MS)
      : (explicitBatch ? this.batchIntervalMs : DEFAULT_SSE_PHANTOM_COALESCE_DELAY_MS);
    this.batchLimit = normalizeNonNegative(batchLimit, DEFAULT_SSE_COALESCE_LIMIT);
    this.logger = logger;
    this._subscribers = new Set();
    this._seq = 0;
    this._pending = [];
    this._pendingKeys = new Map();
    this._flushTimer = null;
    this._phantomPending = [];
    this._phantomPendingKeys = new Map();
    this._phantomFlushTimer = null;
    this._onEvent = (event) => this.enqueue(event);
    this.frameRuntime.on('event', this._onEvent);
  }

  subscribe({ sessionID = '', onBatch, onDrop = null } = {}) {
    if (typeof onBatch !== 'function')
      throw new TypeError('RuntimeEventGateway.subscribe() requires onBatch');

    let subscriber = { sessionID: normalizeSessionID(sessionID), onBatch, onDrop };
    this._subscribers.add(subscriber);
    return () => this._subscribers.delete(subscriber);
  }

  // Server-global emitted-event sequence: the dead-subscription detector's
  // clock (owner issue #3). Advances once per enqueued event while anyone is
  // subscribed; rides every unfiltered connection's heartbeat.
  get currentSeq() {
    return this._seq;
  }

  enqueue(event) {
    if (this._subscribers.size === 0 || !event)
      return;

    this._seq += 1;

    // Phantom frames are transient live state; hold them in their own 1s
    // aggregation window so a burst of thinking/delta updates becomes one
    // compact burst instead of a continuous wire stream.
    if (event.type === 'frame.phantom') {
      this._enqueuePhantom(event);
      return;
    }

    let key = frameEventKey(event);
    if (key) {
      let existing = this._pendingKeys.get(key);
      if (typeof existing === 'number' && existing < this._pending.length) {
        this._pending[existing] = event;
        this._scheduleFlush();
        return;
      }
      this._pendingKeys.set(key, this._pending.length);
    }

    this._pending.push(event);
    if (this.batchLimit > 0 && this._pending.length >= this.batchLimit) {
      this._flushRegular();
      return;
    }

    this._scheduleFlush();
  }

  _enqueuePhantom(event) {
    let key = frameEventKey(event);
    if (key) {
      let existing = this._phantomPendingKeys.get(key);
      if (typeof existing === 'number' && existing < this._phantomPending.length) {
        this._phantomPending[existing] = event;
        this._schedulePhantomFlush();
        return;
      }
      this._phantomPendingKeys.set(key, this._phantomPending.length);
    }

    this._phantomPending.push(event);
    if (this.batchLimit > 0 && this._phantomPending.length >= this.batchLimit) {
      this._flushPhantom();
      return;
    }

    this._schedulePhantomFlush();
  }

  flush() {
    this._flushRegular();
    this._flushPhantom();
  }

  _flushRegular() {
    this._clearFlushTimer();
    let batch = this._pending;
    this._pending = [];
    this._pendingKeys.clear();
    if (batch.length > 0)
      this._dispatchToSubscribers(batch);
  }

  _flushPhantom() {
    this._clearPhantomFlushTimer();
    let batch = this._phantomPending;
    this._phantomPending = [];
    this._phantomPendingKeys.clear();
    if (batch.length > 0)
      this._dispatchToSubscribers(batch);
  }

  _dispatchToSubscribers(batch) {
    for (let subscriber of [ ...this._subscribers ]) {
      let events = filterForSubscriber(batch, subscriber);
      if (events.length === 0)
        continue;

      try {
        this.dispatchBatch(subscriber, events);
      } catch (error) {
        this.logger?.error?.('RuntimeEventGateway failed to dispatch a batch', error);
        this._subscribers.delete(subscriber);
        // A subscriber that cannot be written to must not keep a live socket
        // behind it: ending the transport makes the client reconnect and resync
        // instead of heartbeating into the void forever.
        try { subscriber.onDrop?.(); } catch { /* the transport is already gone */ }
      }
    }
  }

  dispatchBatch(subscriber, events) {
    subscriber.onBatch(events);
  }

  close() {
    this.frameRuntime.off?.('event', this._onEvent);
    this._clearFlushTimer();
    this._clearPhantomFlushTimer();
    this._pending = [];
    this._pendingKeys.clear();
    this._phantomPending = [];
    this._phantomPendingKeys.clear();
    this._subscribers.clear();
  }

  _scheduleFlush() {
    if (this._flushTimer != null)
      return;

    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      this._flushRegular();
    }, this.batchIntervalMs);
    this._flushTimer.unref?.();
  }

  _clearFlushTimer() {
    if (this._flushTimer == null)
      return;
    clearTimeout(this._flushTimer);
    this._flushTimer = null;
  }

  _schedulePhantomFlush() {
    if (this._phantomFlushTimer != null)
      return;

    this._phantomFlushTimer = setTimeout(() => {
      this._phantomFlushTimer = null;
      this._flushPhantom();
    }, this.phantomIntervalMs);
    this._phantomFlushTimer.unref?.();
  }

  _clearPhantomFlushTimer() {
    if (this._phantomFlushTimer == null)
      return;
    clearTimeout(this._phantomFlushTimer);
    this._phantomFlushTimer = null;
  }
}

function frameEventKey(event) {
  let type = event?.type;
  if (type !== 'frame.added' && type !== 'frame.updated' && type !== 'frame.phantom')
    return '';

  let sessionID = event?.sessionID;
  let frame = event?.frame;
  if (typeof sessionID !== 'string' || !sessionID || typeof frame?.id !== 'string' || !frame.id)
    return '';

  // Keep frame type in the key: BeginTyping and EndTyping share an id but are
  // distinct transitions, while successive thinking deltas share both and should
  // collapse to the newest payload.
  return `${sessionID}\u0000${frame.type || ''}\u0000${frame.id}`;
}

function filterForSubscriber(events, subscriber) {
  if (!subscriber.sessionID)
    return events;

  return events.filter((event) => !event?.sessionID || event.sessionID === subscriber.sessionID);
}

function normalizeSessionID(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : '';
}

function normalizeNonNegative(value, fallback) {
  let number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}
