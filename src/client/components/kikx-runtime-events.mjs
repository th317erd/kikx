'use strict';

import { forgetDeletedSession, getScopeSessionID, getSessions, isCollapsed, recordDeletedSession, setTokenUsage, upsertFrames, upsertSession } from '../state/kikx-state.mjs';
import { applyThinkingFrame } from '../state/thinking-state.mjs';
import { applyQuestionEvent, applyQuestionsFetch } from '../state/questions-state.mjs';
import { isDeletedSession } from '../state/session-state-utils.mjs';
import { filterScopedQuestions } from '../state/session-scope.mjs';
import { guardClientOperation, reportClientError } from '../lib/error-boundary.mjs';
import { scheduleAnimationFrame, parseRuntimeEventResult } from './kikx-app-helpers.mjs';
import { refreshPluginsData } from './kikx-settings-plugins-section.mjs';
import { addFrameToBatch, addTouchedFrameIDs, renderedFrameIDsFor } from './frame-runtime-batch.mjs';
import { syncThinkingRack } from './kikx-frame-scroll.mjs';
import { refreshSubSessionCards } from './kikx-sub-session-frame.mjs';
import { pruneMissingSessionsFromStack } from './kikx-navigation.mjs';
import { CONNECTED_STATUS, evaluateHeartbeatSeq, setConnectionStatus } from './runtime-events-connection.mjs';
import { frameMatchesWindowFilters } from '../../shared/frame-window-filters.mjs';
import { endPerfSpan, FRAME_FLUSH_BUDGET_MS, startPerfSpan } from '../lib/perf-telemetry.mjs';
import {
  hasPendingCoalescedRuntimeEvents,
  isCoalescedRuntimeEventType,
  queueCoalescedRuntimeEvent,
  takeCoalescedRuntimeRefreshFlags,
  takePendingCoalescedRuntimeEvents,
} from './runtime-events-coalesced-queue.mjs';

export { MAX_PENDING_COALESCED_RUNTIME_EVENTS } from './runtime-events-coalesced-queue.mjs';

export {
  CONNECTED_STATUS,
  DISCONNECTED_STATUS,
  RECONNECTING_STATUS,
  checkRuntimeEventsConnection,
  connectRuntimeEvents,
  disconnectRuntimeEvents,
  isRuntimeEventsOpen,
  noteRuntimeEvent,
  onRuntimeEventsError,
  onRuntimeEventsOpen,
} from './runtime-events-connection.mjs';

// Runtime events that are informational only: they carry no frame data the
// client has not ALREADY received via frame.added / frame.updated (the server
// emits per-frame events AND a `commit` event for every commit). These must
// never trigger a full application re-render -- a whole-app rebuild per commit
// is what wedged the main thread while an agent streamed many small commits.
const INFORMATIONAL_RUNTIME_EVENTS = new Set([
  'commit',
  'compaction.started',
  'compaction.completed',
  'compaction.failed',
  'frame.scheduled.fired',
]);

// W8: hard bound on queued frame runtime events. Coalescing keeps repeated
// updates for one frame from consuming slots at all, so the cap only bites when
// a session streams many DISTINCT frames faster than the drain can run (a hidden
// or frozen tab). On overflow the oldest payloads are dropped and their sessions
// are marked for a full re-fetch so nothing is silently lost.
export const MAX_PENDING_FRAME_RUNTIME_EVENTS = 500;

export function onRuntimeEvent(app, event) {
  let perfSpan = startPerfSpan('runtime.dispatch');
  try {
    guardClientOperation('kikx-runtime-events.dispatch', () => {
      dispatchRuntimeEvent(app, event);
    }, { eventType: event?.type });
  } finally {
    endPerfSpan(perfSpan);
  }
}

function dispatchRuntimeEvent(app, event) {
  let parsed = parseRuntimeEventResult(event);
  if (!parsed.ok) {
    // A malformed payload used to return here without a trace, so a systematic
    // serialization fault (a bad proxy, an encoder regression) would drop every
    // event silently. Report it through the same boundary as other failures.
    // The message is deliberately constant so the boundary's label+message
    // repeat throttle bounds the ring and the console; the event type, the
    // parse error, and a bounded payload excerpt carry the diagnostic context.
    reportClientError('kikx-runtime-events.parse', new Error('Malformed runtime event payload'), {
      eventType: safeEventType(event),
      dataPreview: parsed.preview,
      parseError: parsed.error?.message || String(parsed.error || ''),
    });
    return;
  }

  let data = parsed.data;

  // Every delivered (non-heartbeat) event widens the detector's window that
  // evaluateHeartbeatSeq compares against the server's emitted-event seq.
  if (data.type !== 'heartbeat')
    app._sseEventsBetweenHeartbeats = (app._sseEventsBetweenHeartbeats || 0) + 1;

  if (data.type === 'connected' || data.type === 'open') {
    setConnectionStatus(app, CONNECTED_STATUS, 'ready');
    return;
  }

  // Keepalive from the server (see runtime-events-connection.mjs); liveness was
  // already recorded by the dispatcher. The heartbeat now also carries the
  // server's emitted-event sequence: advancing seq with zero deliveries in the
  // window means THIS subscription died behind healthy heartbeats (owner issue
  // #3) -> resubscribe + resync immediately.
  if (data.type === 'heartbeat') {
    evaluateHeartbeatSeq(app, data);
    return;
  }

  if (data.type === 'tokens.updated') {
    setTokenUsage(data.tokenUsage || {}, data.totalTokensUsed, app._state, data.sessionTokenUsage || null);
    return;
  }

  // S5 realtime (plan 5-S5 + 9.1.3): any plugin admin action on ANY client
  // lands here. Refetch BOTH — component descriptors FIRST (the 9.3.12
  // section clamp needs a vanished plugin's section gone before its rows
  // repaint), then the inventory — via refreshPluginsData, which is the same
  // chain the view's own actions use (targeted store swap, no shell repaint).
  // UNCONDITIONAL even with the settings view closed: S2's maybeLoad skips a
  // loaded store, so a conditional refresh would open the view stale on the
  // next visit. Own actions fetch twice (self-refresh + this event) — bounded,
  // harmless, and the S2 visibility fallback stays untouched.
  if (data.type === 'plugin.changed') {
    queueCoalescedRuntimeEvent(app, data);
    scheduleFrameRuntimeFlush(app);
    return;
  }

  if (data.type === 'session.saved' && data.session?.id) {
    queueCoalescedRuntimeEvent(app, data);
    scheduleFrameRuntimeFlush(app);
    return;
  }

  if ((data.type === 'frame.added' || data.type === 'frame.updated' || data.type === 'frame.phantom') && data.sessionID && data.frame?.id) {
    queueFrameRuntimeEvent(app, data);
    return;
  }

  // Ask-user questions (plan §6.7). These arrive live when the event stream was
  // already connected; the Inbox still fetches on connect because the server
  // keeps no replay buffer (plan §6.6). Routing them through the questions model
  // keeps the badge and the list consistent with one another. P0-A: question
  // events now share the frame coalescing window so a burst updates each id
  // once instead of invoking the shell reconcile per event.
  if (data.type === 'question.asked' || data.type === 'question.answered' || data.type === 'question.updated') {
    queueCoalescedRuntimeEvent(app, data);
    scheduleFrameRuntimeFlush(app);
    return;
  }

  // Informational events (see INFORMATIONAL_RUNTIME_EVENTS) reconcile on the next
  // animation frame instead of rebuilding the app. They are coalesced so a burst
  // of commits during streaming produces at most one cheap task per frame.
  if (INFORMATIONAL_RUNTIME_EVENTS.has(data.type)) {
    scheduleRuntimeReconcile(app, data.sessionID);
    return;
  }

  // Unknown event types are intentionally ignored. Re-rendering the whole app for
  // an event we do not understand is never correct, and it is exactly the kind of
  // blanket rebuild that can freeze the UI.
}

function applyRuntimePluginChanged(app, data) {
  guardClientOperation('kikx-runtime-events.pluginChanged', () => {
    void refreshPluginsData(app);
  }, { pluginID: data?.pluginID ?? null, action: data?.action ?? null });
}

function applyRuntimeSessionSavedState(app, data) {
  if (!data?.session?.id)
    return false;

  let wasListed = (app._state.sessionIDs || []).includes(data.session.id);
  upsertSession(data.session, app._state);
  // A soft delete performed in another tab arrives as session.saved with a
  // deletedAt stamp. upsertSession removes the id; the navigation stack (and
  // the address bar) still point at it, so prune before rendering or this tab
  // would show a thread for a card that no longer exists.
  if (isDeletedSession(data.session)) {
    // Keep the "show deleted" bucket current so the eye reveals the card.
    recordDeletedSession(data.session, app._state);
    if (wasListed)
      pruneMissingSessionsFromStack(app);
  } else {
    // A live save proves the session is not deleted (e.g. a restore in another
    // tab); drop any stale deleted-bucket entry.
    forgetDeletedSession(data.session.id, app._state);
  }

  guardClientOperation('kikx-runtime-events.subSessionSession', () => {
    refreshSubSessionCards(app, app._state, data.session.id);
  }, { sessionID: data.session.id });

  return true;
}

// Reading `event.type` can itself throw on a poisoned payload; the diagnostic
// context must never turn a contained failure into an uncontained one.
function safeEventType(event) {
  try {
    return event?.type ?? null;
  } catch {
    return '<unreadable>';
  }
}

export function scheduleRuntimeReconcile(app, sessionID = '') {
  // A commit for a session that is not on screen changes nothing in the current
  // view, so skip it entirely.
  if (sessionID && sessionID !== app._state.selectedSessionID)
    return;

  if (app._runtimeReconcileScheduled)
    return;

  app._runtimeReconcileScheduled = true;
  scheduleAnimationFrame(() => {
    app._runtimeReconcileScheduled = false;
    guardClientOperation('kikx-runtime-events.reconcile', () => {
      if (!app.isConnected)
        return;

      // No scroll takeover here. Pinned mode owns the latest-message anchor;
      // unlocked mode belongs to the user until the 3s bottom-rest re-pin.
    });
  });
}

export function incomingFrameMatchesWindow(frame, sessionID, state = {}) {
  // The header query and popup filters describe the selected thread. Events for
  // other sessions must still update their previews/cards, so do not apply the
  // selected thread's narrowing to them.
  if (!sessionID || sessionID !== state?.selectedSessionID)
    return true;

  return frameMatchesWindowFilters(frame, state?.frameFilters, state?.sessionSearch || '');
}

function frameRuntimeEventKey(data) {
  let sessionID = typeof data?.sessionID === 'string' ? data.sessionID : '';
  if (!sessionID)
    return '';

  let frameID = '';
  try {
    frameID = data?.frame?.id ?? '';
  } catch {
    return '';
  }

  // Include the type: BeginTyping and EndTyping intentionally share the same
  // frame id (`<response>:typing`). Keying only by id would let a same-batch
  // EndTyping overwrite BeginTyping and reverse their order, leaving a brain
  // alive after the turn ends.
  let frameType = typeof data?.frame?.type === 'string' ? data.frame.type : '';
  return typeof frameID === 'string' && frameID ? `${sessionID}::${frameType}::${frameID}` : '';
}

function rebuildFrameRuntimeEventKeys(app, queue) {
  let keys = new Map();
  for (let index = 0; index < queue.length; index += 1) {
    let key = frameRuntimeEventKey(queue[index]);
    if (key)
      keys.set(key, index);
  }

  app._pendingFrameRuntimeEventKeys = keys;
  return keys;
}

function ensureFrameRuntimeEventKeys(app, queue) {
  let keys = app._pendingFrameRuntimeEventKeys;
  if (!(keys instanceof Map) || keys.size !== queue.length)
    return rebuildFrameRuntimeEventKeys(app, queue);

  return keys;
}

function scheduleFrameRuntimeFlush(app) {
  if (app._frameRuntimeFlushScheduled)
    return;

  app._frameRuntimeFlushScheduled = true;
  let flush = typeof app._flushFrameRuntimeEvents === 'function'
    ? app._flushFrameRuntimeEvents
    : () => flushFrameRuntimeEvents(app);
  scheduleAnimationFrame(flush);
}

function markSessionForRefresh(app, sessionID) {
  if (!sessionID)
    return;

  if (!(app._frameRuntimeRefreshSessionIDs instanceof Set))
    app._frameRuntimeRefreshSessionIDs = new Set();

  app._frameRuntimeRefreshSessionIDs.add(sessionID);
}

function evictFrameRuntimeOverflow(app, queue) {
  let overflow = queue.length - MAX_PENDING_FRAME_RUNTIME_EVENTS;
  if (overflow <= 0)
    return;

  let dropped = queue.splice(0, overflow);
  for (let data of dropped) {
    let sessionID = typeof data?.sessionID === 'string' ? data.sessionID : '';
    markSessionForRefresh(app, sessionID);
  }

  rebuildFrameRuntimeEventKeys(app, queue);
}

export function queueFrameRuntimeEvent(app, data) {
  let queue = Array.isArray(app._pendingFrameRuntimeEvents)
    ? app._pendingFrameRuntimeEvents
    : (app._pendingFrameRuntimeEvents = []);

  let key = frameRuntimeEventKey(data);
  if (key) {
    let keys = ensureFrameRuntimeEventKeys(app, queue);
    let index = keys.get(key);
    if (typeof index === 'number' && index < queue.length && frameRuntimeEventKey(queue[index]) === key) {
      // Same session+frame: the newest payload supersedes the queued one, so a
      // streaming frame occupies one slot instead of one per commit.
      queue[index] = data;
      scheduleFrameRuntimeFlush(app);
      return;
    }

    keys.set(key, queue.length);
  }

  queue.push(data);
  if (queue.length > MAX_PENDING_FRAME_RUNTIME_EVENTS)
    evictFrameRuntimeOverflow(app, queue);

  scheduleFrameRuntimeFlush(app);
}

function drainFrameRuntimeRefresh(app) {
  let refresh = app._frameRuntimeRefreshSessionIDs;
  if (!(refresh instanceof Set) || refresh.size === 0)
    return;

  app._frameRuntimeRefreshSessionIDs = new Set();
  let refreshedSessionIDs = [];
  for (let sessionID of refresh) {
    guardClientOperation('kikx-runtime-events.refreshDroppedSession', () => {
      app._loadFrames?.(sessionID, { merge: true });
    }, { sessionID });
    refreshedSessionIDs.push(sessionID);
  }

  // The dropped window also invalidates the session card preview, and
  // syncFrameThread() early-returns for non-selected sessions, so refresh the
  // grid previews here explicitly. Only the collapsed grid shows cards.
  if (refreshedSessionIDs.length > 0 && isCollapsed(app._state)) {
    guardClientOperation('kikx-runtime-events.refreshDroppedSessionPreviews', () => {
      app._schedulePreviewRefresh?.(refreshedSessionIDs);
    }, { sessionCount: refreshedSessionIDs.length });
  }
}

export function flushFrameRuntimeEvents(app) {
  app._frameRuntimeFlushScheduled = false;
  if (app.isConnected === false)
    return;

  // Typing is the one interaction that must never wait behind a frame update.
  // Keep the queue intact and flush once the composer has been idle briefly.
  let typingUntil = Number(app._composerTypingUntil) || 0;
  if (typingUntil > Date.now()) {
    if (!app._frameRuntimeTypingTimer) {
      app._frameRuntimeTypingTimer = setTimeout(() => {
        app._frameRuntimeTypingTimer = null;
        flushFrameRuntimeEvents(app);
      }, Math.max(0, typingUntil - Date.now()) + 16);
    }
    return;
  }
  if (app._frameRuntimeTypingTimer) {
    clearTimeout(app._frameRuntimeTypingTimer);
    app._frameRuntimeTypingTimer = null;
  }

  let perfSpan = startPerfSpan('runtime.flush', { budgetMs: FRAME_FLUSH_BUDGET_MS });
  try {
    guardClientOperation('kikx-runtime-events.flush', () => {
      processFrameRuntimeEvents(app);
    });
    processCoalescedRuntimeEvents(app);
    drainFrameRuntimeRefresh(app);
    drainCoalescedRuntimeRefresh(app);
  } finally {
    endPerfSpan(perfSpan);
    let framesPending = Array.isArray(app._pendingFrameRuntimeEvents) && app._pendingFrameRuntimeEvents.length > 0;
    if ((framesPending || hasPendingCoalescedRuntimeEvents(app)) && !app._frameRuntimeFlushScheduled)
      scheduleFrameRuntimeFlush(app);
  }
}

function processCoalescedRuntimeEvents(app) {
  let events = takePendingCoalescedRuntimeEvents(app);
  if (events.length === 0)
    return;

  let sessionChanged = false;
  let questionChanged = false;
  let shellSyncOrder = [];
  for (let data of events) {
    guardClientOperation('kikx-runtime-events.dispatch', () => {
      if (isCoalescedRuntimeEventType(data?.type)) {
        if (data.type === 'plugin.changed') {
          applyRuntimePluginChanged(app, data);
        } else if (data.type === 'session.saved') {
          if (applyRuntimeSessionSavedState(app, data)) {
            if (!sessionChanged)
              shellSyncOrder.push('session');
            sessionChanged = true;
          }
        } else if (applyRuntimeQuestionEventState(app, data)) {
          if (!questionChanged)
            shellSyncOrder.push('question');
          questionChanged = true;
        }
      }
    }, { eventType: data?.type ?? null });
  }

  for (let kind of shellSyncOrder) {
    guardClientOperation('kikx-runtime-events.dispatch', () => {
      if (kind === 'session') {
        if (!app._syncSessionShell())
          app._requestRender();
      } else if (!app._syncQuestionShell()) {
        app._requestRender();
      }
    }, { eventType: kind === 'session' ? 'session.saved' : 'question' });
  }
}

// Overflow fallbacks: if the bounded queue ever had to drop events, re-fetch the
// authoritative data for that class so nothing silently disappears.
function drainCoalescedRuntimeRefresh(app) {
  let flags = takeCoalescedRuntimeRefreshFlags(app);

  if (flags.questions) {
    guardClientOperation('kikx-runtime-events.questionsRefresh', () => {
      if (typeof app._loadQuestions === 'function')
        void app._loadQuestions();
      else
        void fetchQuestions(app);
    });
  }

  if (flags.sessions) {
    guardClientOperation('kikx-runtime-events.sessionsRefresh', () => {
      if (typeof app._loadSessions === 'function')
        void app._loadSessions();
    });
  }

  if (flags.plugins)
    applyRuntimePluginChanged(app, { pluginID: null, action: null });
}

// W8: when the tab comes back to the foreground, flush whatever is still queued
// instead of waiting for the (previously paused) rAF. The connection module
// already re-checks the SSE stream on visibilitychange; this only drains the
// data queue and leaves that behavior alone.
export function installFrameRuntimeVisibilityDrain(app, target = globalThis.document) {
  if (!target || typeof target.addEventListener !== 'function')
    return false;

  uninstallFrameRuntimeVisibilityDrain(app);

  app._frameRuntimeVisibilityTarget = target;
  app._frameRuntimeVisibilityHandler = () => {
    app._onRuntimeVisibilityChange?.(target.visibilityState || 'visible');
    if (target.visibilityState && target.visibilityState !== 'visible')
      return;

    guardClientOperation('kikx-runtime-events.visibilityDrain', () => {
      flushFrameRuntimeEvents(app);
    });
  };
  target.addEventListener('visibilitychange', app._frameRuntimeVisibilityHandler);
  return true;
}

export function uninstallFrameRuntimeVisibilityDrain(app) {
  let target = app._frameRuntimeVisibilityTarget;
  let handler = app._frameRuntimeVisibilityHandler;
  app._frameRuntimeVisibilityTarget = null;
  app._frameRuntimeVisibilityHandler = null;

  if (target && handler && typeof target.removeEventListener === 'function')
    target.removeEventListener('visibilitychange', handler);
}

function processFrameRuntimeEvents(app) {
  let events = Array.isArray(app._pendingFrameRuntimeEvents)
    ? app._pendingFrameRuntimeEvents.splice(0)
    : [];
  app._pendingFrameRuntimeEventKeys = new Map();
  if (events.length === 0)
    return;

  let framesBySessionID = new Map();
  let touchedFrameIDsBySessionID = new Map();
  // Sessions whose thinking buffer changed on a frame that never entered the
  // visible thread. Thinking frames are deliberately excluded from the thread --
  // the rack renders them instead -- so the visible-window guard below returns
  // for exactly the frames the rack exists to show. Tracking them separately is
  // what keeps the rack in step; without it the buffer advanced while the rack
  // kept showing the old state.
  let thinkingSessions = new Set();
  for (let data of events) {
    // Guard each entry: a poison payload (e.g. a throwing frame getter) must not
    // abort the whole spliced batch and leave the queue silently empty. The bad
    // entry is reported and skipped; the rest of the batch still builds. Meta is
    // built lazily inside the boundary -- touching `data.frame` out here would
    // re-introduce the very throw we are containing.
    let frameID = null;
    try {
      frameID = data.frame?.id ?? null;
    } catch {
      frameID = null;
    }

    guardClientOperation('kikx-runtime-events.batchEntry', () => {
      // Thinking is driven by the raw event stream, not by the visible filter
      // set: an agent must still look busy even when its output does not match
      // the current query.
      if (applyThinkingFrame(app._thinking, data.frame, data.sessionID) && data.sessionID)
        thinkingSessions.add(data.sessionID);

      // A live frame enters the selected thread only if it matches the same
      // shared predicate the server used for the window. Otherwise a query
      // would be silently bypassed the moment the next message arrived.
      if (!incomingFrameMatchesWindow(data.frame, data.sessionID, app._state))
        return;

      addFrameToBatch(framesBySessionID, data.sessionID, data.frame);
      addTouchedFrameIDs(touchedFrameIDsBySessionID, data.sessionID, renderedFrameIDsFor(data.frame));
    }, { sessionID: data.sessionID, frameID });
  }

  // Repaint the rack for every session whose thinking buffer changed, including
  // batches whose frames never reached the thread. Deliberately independent of the
  // visible thread sync below: they answer different questions.
  for (let sessionID of thinkingSessions) {
    guardClientOperation('kikx-runtime-events.thinkingRack', () => {
      syncThinkingRack(app);
    }, { sessionID });
  }

  // Each step is its own boundary: a bad session state or a throwing thread sync
  // must not skip the preview refresh for the other sessions in the same batch.
  guardClientOperation('kikx-runtime-events.upsertFrames', () => {
    upsertFrames(framesBySessionID, app._state);
  }, { sessionCount: framesBySessionID.size });

  // Embedded child-session cards in the parent transcript are not part of the
  // session grid. Feed them the same live child frames so their count, activity
  // time, and mini preview update while the child session is running.
  for (let sessionID of framesBySessionID.keys()) {
    guardClientOperation('kikx-runtime-events.subSessionCards', () => {
      refreshSubSessionCards(app, app._state, sessionID);
    }, { sessionID });
  }

  let selectedSessionID = app._state.selectedSessionID;
  let touchedFrameIDs = touchedFrameIDsBySessionID.get(selectedSessionID);
  if (touchedFrameIDs) {
    guardClientOperation('kikx-runtime-events.syncThread', () => {
      app._syncFrameThread(selectedSessionID, { touchedFrameIDs });
    }, { sessionID: selectedSessionID });
  }

  let affectedSessionIDs = [ ...framesBySessionID.keys() ].filter((sessionID) => sessionID !== selectedSessionID);
  if (affectedSessionIDs.length > 0 && isCollapsed(app._state)) {
    guardClientOperation('kikx-runtime-events.previewRefresh', () => {
      app._schedulePreviewRefresh(affectedSessionIDs);
    }, { sessionCount: affectedSessionIDs.length });
  }
}

// --- Ask-user questions ---------------------------------------------------

// Applied to the client model, then rendered. `question.answered`/`updated` for
// a question this tab never fetched are harmless: the model upserts by id —
// UNLESS the row is out of scope: the SSE channel is global, and owner
// (2026-12-19) requires the Inbox to show only the current session's subtree.
// GATE here, at ingest: a row already held is always applied (an answer to a
// row this tab shows must land); an unknown owner drops, like a scoped fetch
// would never have returned it (see session-scope.mjs for both rules).
export function applyRuntimeQuestionEvent(app, data) {
  if (applyRuntimeQuestionEventState(app, data)) {
    // A terminal event used to clear the answer draft right here — which threw
    // away text the user was still typing the moment an agent revoked or another
    // user answered (owner rule 3, rework #3). Drafts now die with RETIREMENT:
    // `retireExpiredQuestionRows` clears them once the grace window runs out.
    if (!app._syncQuestionShell())
      app._requestRender();
  }
}

function applyRuntimeQuestionEventState(app, data) {
  let state = app._state;
  if (!state?.questionsState)
    return false;

  let payload = data;
  let scope = getScopeSessionID(state);
  if (scope) {
    let sessions = getSessions(state);
    // Only rows of the CURRENT session may enter or update this Inbox. An old
    // row from another session that happened to be held in the model (e.g.
    // from a previous view or a child session) must not be updated back in.
    let held = new Set(
      filterScopedQuestions(
        Array.isArray(state.questionsState.questions) ? state.questionsState.questions : [],
        scope,
        sessions,
      ).map((question) => question?.id).filter(Boolean),
    );
    let rows = Array.isArray(data.questions)
      ? data.questions
      : (data.question ? [ data.question ] : []);
    let allowed = rows.filter((row) => (
      (row?.id && held.has(row.id))
      || filterScopedQuestions([ row ], scope, sessions, { failClosedForUnknown: true }).length === 1
    ));

    if (allowed.length === 0)
      return false;

    payload = Array.isArray(data.questions)
      ? { ...data, questions: allowed }
      : { ...data, question: allowed[0] };
  }

  applyQuestionEvent(state.questionsState, { type: data.type, payload });
  return true;
}

/**
 * Fetch the open set and reconcile (plan §6.6).
 *
 * Required on load/connect: `RUNTIME_EVENT_TYPES` has no replay buffer, so any
 * question asked while the tab was disconnected would otherwise be invisible
 * until the next page load. The default page is authoritative only when the
 * response is not truncated; otherwise a paginated fetch must not drop rows it
 * did not see, or questions would vanish once more than one page is open.
 */
export function fetchQuestions(app, options = {}) {
  let state = app._state;
  if (!state?.questionsState)
    return Promise.resolve();

  // Owner (2026-12-19): scope by the session UNDER the stack top — a VIEW
  // entry (the Inbox itself) carries sessionID null by construction, so
  // selectedSessionID (which navigation clears to '' on any view) silently
  // widened this fetch to the whole workspace the moment the Inbox opened.
  let scopeSessionID = getScopeSessionID(state) || '';
  let key = scopeSessionID || '*';
  if (app._questionsFetch?.key === key)
    return app._questionsFetch.promise;

  let token = Symbol('questions-fetch');
  let promise = fetchQuestionsNow(app, { ...options, scopeSessionID, token });
  app._questionsFetch = { key, token, promise };
  return promise.finally(() => {
    if (app._questionsFetch?.token === token)
      app._questionsFetch = null;
  });
}

async function fetchQuestionsNow(app, options = {}) {
  let state = app._state;
  let scopeSessionID = options.scopeSessionID || '';
  let limit = options.limit || 50;
  state.questionsState.loading = true;

  try {
    let params = new URLSearchParams({
      limit: String(limit),
      includeSettling: '1',
      settleWindowSeconds: '60',
    });
    // Exact session scope (owner correction 2026-12-23): a child session is its
    // own Inbox; rootSessionID would include descendants and leak the child's
    // questions into the parent's Inbox/badge.
    if (scopeSessionID)
      params.set('sessionID', scopeSessionID);
    let result = await app._getJSON(`/api/v1/questions?${params}`);
    if (app._questionsFetch?.token !== options.token)
      return;

    let payload = result?.data || result || {};
    let questions = Array.isArray(payload.questions) ? payload.questions : [];
    let complete = questions.length < limit;
    applyQuestionsFetch(state.questionsState, payload, { complete });
  } catch (error) {
    if (app._questionsFetch?.token !== options.token)
      return;
    state.questionsState.error = error?.message || String(error);
  } finally {
    if (app._questionsFetch?.token === options.token)
      state.questionsState.loading = false;
  }

  if (!app._syncQuestionShell())
    app._requestRender();
}
