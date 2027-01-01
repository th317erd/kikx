'use strict';

// Connection lifecycle for the `/api/v1/events` SSE stream.
//
// Kept free of state/utils imports so it can be unit tested in plain Node: the
// only inputs are the host element (`app`, which exposes `_state` plus the bound
// handler hooks) and the global `EventSource`.
//
// Why this is more than "set Connected on open": an `error` event is NOT proof
// that the session is over. It fires for a transient drop, for the tab being
// frozen, and (in some browsers) for an EventSource we have already replaced.
// Treating every one of those as a permanent "Disconnected" is what left the
// indicator stuck: the stream had usually already recovered by the time the
// user looked at it, and nothing ever moved the label back.

export const EVENT_SOURCE_ROUTE = '/api/v1/events';

export const RUNTIME_EVENT_TYPES = [
  'connected',
  'heartbeat',
  'session.saved',
  'plugin.changed',
  'frame.added',
  'frame.updated',
  'frame.phantom',
  'commit',
  'tokens.updated',
  'question.asked',
  'question.answered',
  'question.updated',
];

export const CONNECTED_STATUS = 'Connected';
export const RECONNECTING_STATUS = 'Reconnecting…';
export const DISCONNECTED_STATUS = 'Disconnected';

// The server emits a `heartbeat` event every 25s. A stream that has been stuck
// mid-handshake for longer than this is never going to open on its own (queued
// behind the browser's per-origin connection limit, frozen tab, ...).
const WATCHDOG_INTERVAL_MS = 15000;
const STALE_CONNECTING_MS = 45000;
// EventSource emits `error` while it is already rebuilding a dropped connection.
// Do not turn that into a visible Reconnecting flash for a normal short retry;
// only report it if the stream has still not opened after this delay.
const RECONNECTING_DISPLAY_DELAY_MS = 1000;
// A half-open socket (laptop suspended, NAT rebind, VPN drop) stays `OPEN`
// forever from the browser's point of view: without a liveness check the status
// would keep reading Connected while nothing is arriving at all.
const STALE_STREAM_MS = 90000;
// Heartbeats prove the socket is alive, not that the runtime is still
// delivering. While a frame is live (thinking/streaming) a healthy stream
// produces data constantly, so this much silence means the subscription was
// lost while heartbeats kept the plain staleness check satisfied.
const STALE_DATA_MS = 45000;
// Mirrors LIVE_FRAME_TYPES in state/thinking-state.mjs. Kept inline because
// this module stays import-free so it can be unit tested in plain Node.
const LIVE_FRAME_TYPES = new Set(['AgentThinking', 'AgentMessageDelta', 'BeginTyping', 'EndTyping']);

// A frame STRANDED at a live type (agent died mid-stream, the finalize was
// lost) is not evidence the subscription is starved — only a RECENTLY
// UPDATING frame is. Root cause of the owner's ~58s reconnect/flash cycle
// (measured 2026-12-09): nine AgentMessages stuck at content.status
// 'streaming' kept hasLiveFrames() true forever, so the STALE_DATA branch
// force-reconnected a healthy stream (heartbeats 55ms fresh) every cycle, and
// each reconnect ran onRuntimeEventsOpen's full resync — the flash.
const STALE_LIVE_FRAME_MS = 120_000;

function frameUpdatedAtMs(frame) {
  const value = Number(frame?.updatedAt || frame?.createdAt || 0);
  if (!Number.isFinite(value) || value <= 0)
    return 0;
  // aeordb stamps microsecond clocks; normalize to epoch ms.
  return value > 1e14 ? Math.floor(value / 1000) : value;
}

function isFreshLiveFrame(frame, now) {
  const at = frameUpdatedAtMs(frame);
  return at > 0 && now - at <= STALE_LIVE_FRAME_MS;
}
// The browser backs off on its own, but it never retries a CLOSED stream, so we
// do -- and we must back off too, or a permanently closed stream (a proxy
// returning 502 during a restart) becomes a 1 Hz retry loop.
//
// The ladder is "gentle": every delay is used `RECONNECT_RUNG_ATTEMPTS` times
// before doubling, and the final rung is held forever. So a server that stays
// down is retried at 1s x5, 2s x5, 4s x5, 8s x5, then every 15s -- forever. It
// never gives up, because giving up permanently is what left the indicator stuck
// in the first place.
const MANUAL_RECONNECT_DELAY_MS = 1000;
const RECONNECT_RUNG_ATTEMPTS = 5;
const MAX_RECONNECT_DELAY_MS = 15000;
// "Minimize hammering" without relying on a single timer surviving: each rung
// schedules this many timers, staggered by RECONNECT_STAGGER_MS, so one dropped
// or coalesced timer cannot stall recovery. Only the first one to land performs
// the reconnect -- the rest see the rung already claimed and do nothing -- so the
// extra timers can never open extra sockets.
const MAX_IN_FLIGHT_RECONNECTS = 3;
const RECONNECT_STAGGER_MS = 250;

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 2;

export function setConnectionStatus(app, status, kind = 'pending') {
  if (app._state.connectionStatus === status && app._state.connectionStatusKind === kind)
    return;

  app._state.connectionStatus = status;
  app._state.connectionStatusKind = kind;
}

export function connectRuntimeEvents(app) {
  disconnectRuntimeEvents(app);

  if (typeof globalThis.EventSource !== 'function') {
    setConnectionStatus(app, DISCONNECTED_STATUS, 'error');
    return;
  }

  try {
    let source = new globalThis.EventSource(EVENT_SOURCE_ROUTE);
    app._eventSource = source;
    app._runtimeEventsConnectingSince = Date.now();
    app._runtimeEventsLastEventAt = Date.now();
    app._runtimeEventsRetryCount = app._runtimeEventsRetryCount || 0;
    source.addEventListener('open', app._onRuntimeEventsOpen);
    source.addEventListener('error', app._onRuntimeEventsError);
    for (let eventType of RUNTIME_EVENT_TYPES)
      source.addEventListener(eventType, app._runtimeEventsDispatch);
    startWatchdog(app);
  } catch (error) {
    app._eventSource = null;
    setConnectionStatus(app, DISCONNECTED_STATUS, 'error');
    app._state.status = error.message;
    app._state.statusKind = 'error';
  }
}

export function disconnectRuntimeEvents(app) {
  stopWatchdog(app);
  clearReconnectingStatusTimer(app);

  let source = app._eventSource;
  app._eventSource = null;
  if (source && typeof source.close === 'function')
    source.close();
}

function clearReconnectingStatusTimer(app) {
  if (app._runtimeEventsReconnectingTimer) {
    clearTimeout(app._runtimeEventsReconnectingTimer);
    app._runtimeEventsReconnectingTimer = null;
  }
}

function scheduleReconnectingStatus(app) {
  if (app._runtimeEventsReconnectingTimer)
    return;

  app._runtimeEventsReconnectingTimer = setTimeout(() => {
    app._runtimeEventsReconnectingTimer = null;
    let source = app._eventSource;
    if (!source || !app.isConnected || source.readyState === OPEN)
      return;

    setConnectionStatus(app, RECONNECTING_STATUS, 'pending');
  }, RECONNECTING_DISPLAY_DELAY_MS);
  app._runtimeEventsReconnectingTimer.unref?.();
}

export function onRuntimeEventsOpen(app) {
  // A stream that reopens after a drop has missed every event sent while it was
  // down (the server keeps no replay buffer, and backpressure destroys a stalled
  // stream). Only a RE-open needs a resync: the first open is already followed by
  // the initial loadSessions()/loadFrames() in connectedCallback, so resyncing
  // here would double-fetch on every page load.
  let reopened = app._runtimeEventsOpenedOnce === true;
  // Release the manual-ladder rung claim: a successful open means the NEXT
  // outage must be able to start again from rung 0 (it never reset before,
  // leaving rung 0 permanently claimed after the first recovery cycle).
  app._runtimeEventsAttemptedRung = undefined;
  clearReconnectingStatusTimer(app);
  app._runtimeEventsConnectingSince = 0;
  app._runtimeEventsLastEventAt = Date.now();
  app._runtimeEventsLastDataAt = Date.now();
  app._runtimeEventsRetryCount = 0;
  setConnectionStatus(app, CONNECTED_STATUS, 'ready');
  app._runtimeEventsOpenedOnce = true;

  if (reopened)
    app._onRuntimeEventsReconnect?.();
}

// Every runtime event means bytes arrived on this stream, which is the only
// liveness signal the client has.
export function noteRuntimeEvent(app, runtimeEvent = null) {
  app._runtimeEventsLastEventAt = Date.now();
  // Heartbeats are liveness, not data: letting them refresh the data clock is
  // what made a live-but-silent stream look healthy forever.
  if (runtimeEvent?.type !== 'heartbeat')
    app._runtimeEventsLastDataAt = Date.now();
  clearReconnectingStatusTimer(app);
  // A flagged-but-unfinished catch-up retries on the first proof of life:
  // liveness is exactly when a backfill can succeed, and the in-flight guard
  // keeps a burst of events to a single retry.
  if (app._runtimeEventsResyncNeeded && !app._runtimeEventsResyncInFlight
    && typeof app._onRuntimeEventsReconnect === 'function') {
    app._onRuntimeEventsReconnect();
  }
  // Receiving anything at all proves this stream is live. In particular, an
  // EventSource `error` can fire while its readyState is still OPEN; once that
  // happens, waiting for another `open` event leaves the label stuck on
  // Reconnecting even though frames are arriving. Liveness is authoritative.
  setConnectionStatus(app, CONNECTED_STATUS, 'ready');
}

export function onRuntimeEventsError(app, event = null) {
  // A late error from a source we have already replaced says nothing about the
  // stream we are actually on. Ignoring it is what keeps a stale failure from
  // poisoning the indicator for good.
  //
  // Read the target defensively: on Gecko a late event's target wrapper can be
  // garbage-collected, and ANY property access on it throws
  // "can't access dead object" straight into window.onerror (owner's 20-error
  // panel, 2026-12-12). A dead target is definitionally not our current source,
  // so the throw is treated as "foreign/stale" and the event ignored.
  let target = null;
  try {
    target = event?.target;
  } catch {
    return;
  }
  if (target && app._eventSource && target !== app._eventSource)
    return;

  let source = app._eventSource;
  if (!source)
    return;

  if (source.readyState === CLOSED) {
    // The browser never retries a closed stream, so we have to.
    app._runtimeEventsResyncNeeded = true;
    clearReconnectingStatusTimer(app);
    setConnectionStatus(app, DISCONNECTED_STATUS, 'error');
    scheduleManualReconnect(app);
    return;
  }

  // An `error` while the stream is still OPEN is not a disconnect: EventSource
  // can report a transport hiccup without leaving the OPEN state. Keep showing
  // Connected; a genuinely dead stream is caught by the stale-stream watchdog,
  // and any later event will confirm liveness.
  if (source.readyState === OPEN)
    return;

  // A drop *after* the first open must re-arm the stale-handshake clock, or the
  // watchdog's CONNECTING branch could never fire again.
  if (source.readyState === CONNECTING) {
    app._runtimeEventsConnectingSince = Date.now();
    app._runtimeEventsResyncNeeded = true;
  }

  // The browser normally reopens on its own. Wait through the short retry before
  // showing Reconnecting so a normal reconnect does not strobe the status bar.
  scheduleReconnectingStatus(app);
}

// Exported for its own tests: the interval below is the only production caller.
export function checkRuntimeEventsConnection(app, now = Date.now()) {
  let source = app._eventSource;
  if (!source || !app.isConnected)
    return false;

  // Visibility no longer disables the watchdog wholesale (owner evidence:
  // background tabs sat 'Connected' with readyState 0/2 for MINUTES — every
  // reap branch was gated behind 'visible', so dead sources were never
  // reaped, stuck handshakes never restarted, and the manual ladder never
  // engaged; the owner had to reload by hand). Dead sources, stuck
  // handshakes and heartbeat-silent streams are now reaped regardless of
  // visibility; only the data-starvation branch stays visible-only, because
  // a throttled hidden tab legitimately starves on data and must not churn
  // reconnects while nobody is looking.
  const doc = typeof globalThis.document !== 'undefined' && globalThis.document ? globalThis.document : null;
  const hidden = !!(doc && doc.visibilityState && doc.visibilityState !== 'visible');

  if (source.readyState === CLOSED) {
    connectRuntimeEvents(app);
    return true;
  }

  if (source.readyState === CONNECTING && now - (app._runtimeEventsConnectingSince || now) >= STALE_CONNECTING_MS) {
    connectRuntimeEvents(app);
    return true;
  }

  if (!hidden
    && source.readyState === OPEN
    && hasLiveFrames(app, now)
    && now - (app._runtimeEventsLastDataAt || app._runtimeEventsLastEventAt || now) >= STALE_DATA_MS) {
    // Alive (heartbeats) but starved of data while a frame is streaming: the
    // subscription is dead. Reconnecting re-runs the resync in
    // onRuntimeEventsOpen — exactly what a manual page reload fixes.
    setConnectionStatus(app, RECONNECTING_STATUS, 'pending');
    connectRuntimeEvents(app);
    return true;
  }

  if (source.readyState === OPEN && now - (app._runtimeEventsLastEventAt || now) >= STALE_STREAM_MS) {
    // Nothing (not even a heartbeat) has arrived for far too long: treat the
    // stream as dead instead of reporting a healthy connection forever.
    setConnectionStatus(app, RECONNECTING_STATUS, 'pending');
    connectRuntimeEvents(app);
    return true;
  }

  return false;
}

/// True while any session holds a frame that is actively streaming, i.e. the
/// only time the client can expect a steady flow of runtime events.
function hasLiveFrames(app, now = Date.now()) {
  let bySession = app?._state?.framesBySessionID;
  if (!bySession || typeof bySession !== 'object')
    return false;
  let collections = bySession instanceof Map ? [ ...bySession.values() ] : Object.values(bySession);
  for (let frames of collections) {
    if (!Array.isArray(frames))
      continue;
    for (let frame of frames) {
      if (!frame || frame.hidden === true || frame.deleted === true)
        continue;
      if (LIVE_FRAME_TYPES.has(frame.type))
        return isFreshLiveFrame(frame, now);
      if (frame.type === 'AgentMessage' && frame.content?.status === 'streaming')
        return isFreshLiveFrame(frame, now);
    }
  }
  return false;
}

export function isRuntimeEventsOpen(app) {
  return app._eventSource?.readyState === OPEN;
}

// Owner issue #3 detector, client half: the server's heartbeat carries its
// emitted-event sequence. Compared across a full heartbeat window:
//   * seq advanced + ZERO events delivered -> this subscription is dead
//     behind healthy heartbeats (the "Connected but no frames until reload"
//     wedge) -> demand a resync and resubscribe now;
//   * seq advanced but events arrived -> the pipe works, just quiet elsewhere
//     -> reset the window and stay;
//   * seq static -> the server emitted nothing -> no signal.
// The per-window delivered count is maintained by dispatchRuntimeEvent
// (kikx-runtime-events.mjs: every non-heartbeat event increments it).
export function evaluateHeartbeatSeq(app, data = null) {
  const raw = data?.seq;
  const between = Number.isFinite(app._sseEventsBetweenHeartbeats)
    ? app._sseEventsBetweenHeartbeats
    : 0;
  app._sseEventsBetweenHeartbeats = 0;

  // typeof check first: Number(null) === 0 would otherwise look like a real
  // sequence and fire the detector against an old/filtered server.
  if (typeof raw !== 'number' || !Number.isFinite(raw))
    return;

  const seq = raw;
  const prev = app._runtimeEventsLastHeartbeatSeq;
  app._runtimeEventsLastHeartbeatSeq = seq;

  if (typeof prev !== 'number' || seq <= prev || between > 0)
    return;

  app._runtimeEventsResyncNeeded = true;
  setConnectionStatus(app, RECONNECTING_STATUS, 'pending');
  connectRuntimeEvents(app);
}

// Exported for its own tests: the delay for the Nth reconnect attempt, e.g.
// 1000 x5, 2000 x5, 4000 x5, 8000 x5, then 15000 forever.
export function reconnectDelayFor(attempt, options = {}) {
  let rungAttempts = options.rungAttempts ?? RECONNECT_RUNG_ATTEMPTS;
  let base = options.baseDelay ?? MANUAL_RECONNECT_DELAY_MS;
  let max = options.maxDelay ?? MAX_RECONNECT_DELAY_MS;
  let rung = Math.floor(Math.max(attempt, 0) / rungAttempts);
  return Math.min(base * 2 ** rung, max);
}

function scheduleManualReconnect(app) {
  // One rung is pending at a time, so repeated errors cannot stack timers.
  if (app._runtimeEventsReconnectTimers)
    return;

  let attempt = app._runtimeEventsRetryCount || 0;
  app._runtimeEventsRetryCount = attempt + 1;

  let delay = reconnectDelayFor(attempt);
  let pending = { attempt, timers: [] };
  app._runtimeEventsReconnectTimers = pending;

  for (let index = 0; index < MAX_IN_FLIGHT_RECONNECTS; index++) {
    let timer = setTimeout(() => {
      // Clear only this rung's timers: a late timer from an older rung must not
      // cancel the rung that was scheduled in the meantime.
      clearReconnectTimers(app, pending);

      // The first timer to land owns the rung; its staggered siblings are just
      // insurance against a dropped timer.
      if (app._runtimeEventsAttemptedRung === attempt)
        return;

      app._runtimeEventsAttemptedRung = attempt;
      if (!app.isConnected)
        return;

      connectRuntimeEvents(app);
    }, delay + index * RECONNECT_STAGGER_MS);
    timer.unref?.();
    pending.timers.push(timer);
  }
}

function clearReconnectTimers(app, pending = null) {
  let current = app._runtimeEventsReconnectTimers;
  if (!current || (pending && current !== pending))
    return;

  app._runtimeEventsReconnectTimers = null;
  for (let timer of current.timers)
    clearTimeout(timer);
}

function startWatchdog(app) {
  stopWatchdog(app);

  if (!app._runtimeEventsVisibilityHandler && typeof globalThis.document?.addEventListener === 'function') {
    app._runtimeEventsVisibilityHandler = () => {
      // Coming back to a tab that was frozen or throttled is exactly when a dead
      // stream becomes visible to the user, so re-check immediately.
      if (!app.isConnected || globalThis.document.visibilityState !== 'visible')
        return;

      // Run the FULL check, not just the !open shortcut: focusing a tab must
      // repair every wedge the hidden gate could have masked (dead source
      // behind a 'Connected' label, stuck handshake) — the owner's manual
      // reload workaround for issue #3 becomes automatic.
      checkRuntimeEventsConnection(app);
    };
    globalThis.document.addEventListener('visibilitychange', app._runtimeEventsVisibilityHandler);
  }

  app._runtimeEventsWatchdog = setInterval(() => checkRuntimeEventsConnection(app), WATCHDOG_INTERVAL_MS);
  app._runtimeEventsWatchdog.unref?.();
}

function stopWatchdog(app) {
  if (app._runtimeEventsWatchdog) {
    clearInterval(app._runtimeEventsWatchdog);
    app._runtimeEventsWatchdog = null;
  }

  clearReconnectTimers(app);

  if (app._runtimeEventsVisibilityHandler && typeof globalThis.document?.removeEventListener === 'function') {
    globalThis.document.removeEventListener('visibilitychange', app._runtimeEventsVisibilityHandler);
    app._runtimeEventsVisibilityHandler = null;
  }
}
