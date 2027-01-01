'use strict';

// P1-B: DOM-free runtime-ingest worker core. Reuses the existing connection
// state machine (EventSource, reconnect ladder, watchdog, heartbeat-seq) inside
// the worker, owns JSON parse + route + keyed coalescing/queue there, and posts
// at most one bounded runtime.batch per ~16ms flush window plus status/error
// events to main. Main keeps authoritative state, typing deferral, scope gate,
// and DOM apply via dispatchParsedRuntimeEvent.

import {
  MAX_PENDING_FRAME_RUNTIME_EVENTS,
  RUNTIME_EVENT_ROUTE,
  classifyRuntimeEvent,
  frameRuntimeEventKey,
  parseRuntimeEventResult,
  queueCoalescedRuntimeEvent,
  takeCoalescedRuntimeRefreshFlags,
  takePendingCoalescedRuntimeEvents,
} from './runtime-event-pipeline.mjs';
import {
  CONNECTED_STATUS,
  connectRuntimeEvents,
  disconnectRuntimeEvents,
  evaluateHeartbeatSeq,
  noteRuntimeEvent,
  onRuntimeEventsError,
  onRuntimeEventsOpen,
  setConnectionStatus,
} from '../components/runtime-events-connection.mjs';
import {
  createWorkerEnvelope,
  isWorkerEnvelope,
} from './worker-protocol.mjs';

const LIVE_FRAME_TYPES = new Set([ 'AgentThinking', 'AgentMessageDelta', 'BeginTyping', 'EndTyping' ]);

function liveFrameFor(data) {
  let frame = data?.frame;
  if (!frame || typeof frame !== 'object')
    return null;
  let live = LIVE_FRAME_TYPES.has(frame.type)
    || (frame.type === 'AgentMessage' && frame.content?.status === 'streaming');
  if (!live)
    return null;
  let updatedAt = Number(frame.updatedAt || frame.createdAt || 0);
  if (!Number.isFinite(updatedAt) || updatedAt <= 0)
    updatedAt = Date.now();
  return {
    type: frame.type,
    content: frame.content,
    hidden: frame.hidden === true,
    deleted: frame.deleted === true,
    updatedAt,
  };
}

export function createRuntimeIngestService(options = {}) {
  const post = typeof options.post === 'function' ? options.post : () => {};
  const scheduler = typeof options.scheduler === 'function'
    ? options.scheduler
    : (callback) => setTimeout(callback, 16);
  const cancelScheduler = typeof options.cancelScheduler === 'function'
    ? options.cancelScheduler
    : (handle) => clearTimeout(handle);

  let adapter = null;
  let started = false;
  let config = {};
  let flushScheduled = false;
  let flushHandle = null;
  let flushRevision = 0;

  let frameQueue = [];
  let frameKeys = new Map();
  let droppedSessions = new Set();
  let coalescedStore = {};
  let pendingTokens = null;
  let pendingInformational = new Map();

  function postEvent(type, payload) {
    post(createWorkerEnvelope('event', type, payload, { revision: flushRevision }));
  }

  function queueStatus(raw) {
    if (raw.statusPostScheduled)
      return;
    raw.statusPostScheduled = true;
    Promise.resolve().then(() => {
      raw.statusPostScheduled = false;
      if (raw.status === raw.postedStatus && raw.kind === raw.postedKind)
        return;
      raw.postedStatus = raw.status;
      raw.postedKind = raw.kind;
      postEvent('runtime.status', { status: raw.status, kind: raw.kind, action: 'status' });
    });
  }

  function createAdapter() {
    let raw = { status: '', kind: '', postedStatus: null, postedKind: null, statusPostScheduled: false };
    let state = {
      status: '',
      statusKind: '',
      framesBySessionID: { live: [] },
    };
    Object.defineProperty(state, 'connectionStatus', {
      enumerable: true,
      get() { return raw.status; },
      set(value) {
        raw.status = value;
        queueStatus(raw);
      },
    });
    Object.defineProperty(state, 'connectionStatusKind', {
      enumerable: true,
      get() { return raw.kind; },
      set(value) {
        raw.kind = value;
        queueStatus(raw);
      },
    });

    let requestResync = () => {
      // The worker owns the gap flag, but main owns the resync itself. Notify
      // once per gap (and clear the worker flag) so every later event cannot
      // re-request the same resync in a loop; if main's resync fails, main's
      // own noteRuntimeEvent-equivalent retries on the next live batch.
      if (adapter)
        adapter._runtimeEventsResyncNeeded = false;
      postEvent('runtime.status', { status: raw.status, kind: raw.kind, action: 'resync' });
    };

    let next = {
      _state: state,
      isConnected: true,
      _runtimeEventsDispatch: (event) => handleRawEvent(event),
      _onRuntimeEventsOpen: () => {
        // onRuntimeEventsOpen handles the reopened callback itself; do not
        // post a second resync for the same open.
        onRuntimeEventsOpen(next);
      },
      _onRuntimeEventsError: (event) => onRuntimeEventsError(next, event),
      _onRuntimeEventsReconnect: requestResync,
    };
    return next;
  }

  function rebuildFrameKeys() {
    frameKeys = new Map();
    for (let index = 0; index < frameQueue.length; index += 1) {
      let key = frameRuntimeEventKey(frameQueue[index]);
      if (key)
        frameKeys.set(key, index);
    }
  }

  function queueFrame(data) {
    let key = frameRuntimeEventKey(data);
    if (key) {
      let index = frameKeys.get(key);
      if (typeof index === 'number' && index < frameQueue.length && frameRuntimeEventKey(frameQueue[index]) === key) {
        frameQueue[index] = data;
        return;
      }
      frameKeys.set(key, frameQueue.length);
    }
    frameQueue.push(data);
    if (frameQueue.length > MAX_PENDING_FRAME_RUNTIME_EVENTS) {
      let dropped = frameQueue.splice(0, frameQueue.length - MAX_PENDING_FRAME_RUNTIME_EVENTS);
      for (let entry of dropped) {
        let sessionID = typeof entry?.sessionID === 'string' ? entry.sessionID : '';
        if (sessionID)
          droppedSessions.add(sessionID);
      }
      rebuildFrameKeys();
    }
  }

  function scheduleFlush() {
    if (flushScheduled)
      return;
    flushScheduled = true;
    flushHandle = scheduler(() => {
      flushScheduled = false;
      flushHandle = null;
      flush();
    });
  }

  function handleRawEvent(event) {
    noteRuntimeEvent(adapter, { type: event?.type });
    let parsed = parseRuntimeEventResult(event);
    if (!parsed.ok) {
      postEvent('runtime.error', {
        eventType: typeof event?.type === 'string' ? event.type : null,
        dataPreview: parsed.preview,
        parseError: parsed.error?.message || String(parsed.error || ''),
      });
      return;
    }

    let data = parsed.data;
    if (data.type !== 'heartbeat')
      adapter._sseEventsBetweenHeartbeats = (adapter._sseEventsBetweenHeartbeats || 0) + 1;

    switch (classifyRuntimeEvent(data)) {
      case RUNTIME_EVENT_ROUTE.CONNECTION_READY:
        setConnectionStatus(adapter, CONNECTED_STATUS, 'ready');
        return;
      case RUNTIME_EVENT_ROUTE.HEARTBEAT:
        evaluateHeartbeatSeq(adapter, data);
        return;
      case RUNTIME_EVENT_ROUTE.TOKENS:
        pendingTokens = data;
        scheduleFlush();
        return;
      case RUNTIME_EVENT_ROUTE.QUEUE_PLUGIN:
      case RUNTIME_EVENT_ROUTE.QUEUE_SESSION:
      case RUNTIME_EVENT_ROUTE.QUEUE_QUESTION:
        queueCoalescedRuntimeEvent(coalescedStore, data);
        scheduleFlush();
        return;
      case RUNTIME_EVENT_ROUTE.QUEUE_FRAME: {
        let live = liveFrameFor(data);
        if (live)
          adapter._state.framesBySessionID = { live: [ live ] };
        queueFrame(data);
        scheduleFlush();
        return;
      }
      case RUNTIME_EVENT_ROUTE.RECONCILE: {
        let key = typeof data.sessionID === 'string' ? data.sessionID : '*';
        pendingInformational.set(key, data);
        scheduleFlush();
        return;
      }
      default:
        return;
    }
  }

  function flush() {
    if (flushScheduled && flushHandle != null) {
      cancelScheduler(flushHandle);
      flushHandle = null;
    }
    flushScheduled = false;

    let events = [];
    if (frameQueue.length > 0) {
      events.push(...frameQueue);
      frameQueue = [];
      frameKeys = new Map();
    }
    let coalesced = takePendingCoalescedRuntimeEvents(coalescedStore);
    if (coalesced.length > 0)
      events.push(...coalesced);
    if (pendingTokens) {
      events.push(pendingTokens);
      pendingTokens = null;
    }
    if (pendingInformational.size > 0) {
      events.push(...pendingInformational.values());
      pendingInformational.clear();
    }

    let flags = takeCoalescedRuntimeRefreshFlags(coalescedStore);
    let sessionIDs = [ ...droppedSessions ];
    droppedSessions.clear();
    if (events.length === 0 && sessionIDs.length === 0
      && !flags.questions && !flags.sessions && !flags.plugins)
      return;

    flushRevision += 1;
    postEvent('runtime.batch', {
      events,
      refresh: {
        questions: flags.questions,
        sessions: flags.sessions,
        plugins: flags.plugins,
        sessionIDs,
      },
    });
  }

  function applyConfig(next = {}) {
    config = { ...config, ...(next && typeof next === 'object' ? next : {}) };
    if (config.visible === true && flushScheduled)
      flush();
    return config;
  }

  function start(nextConfig = {}) {
    if (started)
      stop();
    adapter = createAdapter();
    coalescedStore = {};
    frameQueue = [];
    frameKeys = new Map();
    droppedSessions = new Set();
    pendingTokens = null;
    pendingInformational = new Map();
    config = {};
    applyConfig(nextConfig);
    started = true;
    connectRuntimeEvents(adapter);
    return true;
  }

  function stop() {
    started = false;
    if (flushScheduled && flushHandle != null) {
      cancelScheduler(flushHandle);
      flushHandle = null;
    }
    flushScheduled = false;
    if (adapter)
      disconnectRuntimeEvents(adapter);
    adapter = null;
    frameQueue = [];
    frameKeys = new Map();
    droppedSessions = new Set();
    coalescedStore = {};
    pendingTokens = null;
    pendingInformational = new Map();
  }

  function handleRequest(message) {
    if (!isWorkerEnvelope(message) || message.kind !== 'request')
      return null;
    let fields = {
      id: message.id,
      key: message.key,
      revision: message.revision,
      epoch: message.epoch,
      priority: message.priority,
    };
    try {
      if (message.type === 'runtime.start') {
        start(message.payload || {});
        return createWorkerEnvelope('response', message.type, { started: true }, fields);
      }
      if (message.type === 'runtime.config') {
        let next = applyConfig(message.payload || {});
        return createWorkerEnvelope('response', message.type, { configured: true, config: next }, fields);
      }
      if (message.type === 'runtime.flush') {
        flush();
        return createWorkerEnvelope('response', message.type, { flushed: true }, fields);
      }
      if (message.type === 'runtime.stop') {
        stop();
        return createWorkerEnvelope('response', message.type, { stopped: true }, fields);
      }
      return createWorkerEnvelope('error', message.type || 'unknown', {
        code: 'unsupported_type',
        message: `Unsupported runtime-ingest request: ${message.type}`,
      }, fields);
    } catch (error) {
      return createWorkerEnvelope('error', message.type || 'unknown', {
        code: 'runtime_worker_error',
        message: error?.message || String(error),
      }, fields);
    }
  }

  return {
    start,
    stop,
    applyConfig,
    flush,
    handleRawEvent,
    handleRequest,
    isStarted: () => started,
    config: () => ({ ...config }),
  };
}
