'use strict';

// P1-A: DOM-free runtime event pipeline shared by the main thread and a module
// worker. Pure functions only (no DOM, no localStorage, no timers, no module
// state except WeakMap-free queue data supplied by the caller):
//   parse    -> parseRuntimeEventResult / parseRuntimeEvent
//   route    -> classifyRuntimeEvent
//   coalesce -> coalesced entries/keys with terminal-question precedence
//   queue    -> bounded keyed queue over a plain store object
//
// The coalesced queue operates on a plain store object with:
//   _pendingCoalescedRuntimeEvents, _pendingCoalescedRuntimeEventKeys,
//   _coalescedRuntimeQuestionsRefresh/SessionsRefresh/PluginsRefresh
// which the main-thread app carries today; a worker harness can pass any plain
// object with the same field names.

import { isTerminalQuestion } from '../state/questions-state.mjs';

// Bound on the payload excerpt carried as diagnostic context. A malformed
// event must not be able to stuff an unbounded string into the error ring.
export const PARSE_PREVIEW_LIMIT = 200;

export const MAX_PENDING_FRAME_RUNTIME_EVENTS = 500;
export const MAX_PENDING_COALESCED_RUNTIME_EVENTS = 500;

export const INFORMATIONAL_RUNTIME_EVENT_TYPES = new Set([
  'commit',
  'compaction.started',
  'compaction.completed',
  'compaction.failed',
  'frame.scheduled.fired',
]);

export const FRAME_RUNTIME_EVENT_TYPES = new Set([
  'frame.added',
  'frame.updated',
  'frame.phantom',
]);

export const QUESTION_RUNTIME_EVENT_TYPES = new Set([
  'question.asked',
  'question.answered',
  'question.updated',
]);

export const RUNTIME_EVENT_ROUTE = Object.freeze({
  CONNECTION_READY: 'connection.ready',
  HEARTBEAT: 'connection.heartbeat',
  TOKENS: 'state.tokens',
  QUEUE_PLUGIN: 'queue.plugin',
  QUEUE_SESSION: 'queue.session',
  QUEUE_FRAME: 'queue.frame',
  QUEUE_QUESTION: 'queue.question',
  RECONCILE: 'reconcile.informational',
  IGNORE: 'ignore',
});

function boundedPreview(raw) {
  if (typeof raw === 'string')
    return raw.slice(0, PARSE_PREVIEW_LIMIT);

  if (raw === undefined || raw === null)
    return '';

  return String(raw).slice(0, PARSE_PREVIEW_LIMIT);
}

// Parse-result variant used by the dispatcher so a malformed payload can be
// reported (with the parse error and a bounded excerpt) instead of vanishing.
// `parseRuntimeEvent` below stays the null-on-failure helper for callers that
// only care about the data. Neither variant throws, even when reading
// `event.data` or `event.type` throws (a poisoned payload from the stream).
export function parseRuntimeEventResult(event) {
  let raw;
  try {
    raw = event?.data;
  } catch (error) {
    return { ok: false, data: null, error, preview: '<unreadable>' };
  }

  try {
    let data = JSON.parse(raw || '{}');
    if (!data.type && event.type)
      data.type = event.type;
    return { ok: true, data, error: null, preview: boundedPreview(raw) };
  } catch (error) {
    return { ok: false, data: null, error, preview: boundedPreview(raw) };
  }
}

export function parseRuntimeEvent(event) {
  return parseRuntimeEventResult(event).data;
}

export function isFrameRuntimeEventType(type) {
  return FRAME_RUNTIME_EVENT_TYPES.has(type);
}

export function classifyRuntimeEvent(data) {
  let type = typeof data?.type === 'string' ? data.type : '';

  if (type === 'connected' || type === 'open')
    return RUNTIME_EVENT_ROUTE.CONNECTION_READY;

  if (type === 'heartbeat')
    return RUNTIME_EVENT_ROUTE.HEARTBEAT;

  if (type === 'tokens.updated')
    return RUNTIME_EVENT_ROUTE.TOKENS;

  if (type === 'plugin.changed')
    return RUNTIME_EVENT_ROUTE.QUEUE_PLUGIN;

  if (type === 'session.saved')
    return data?.session?.id ? RUNTIME_EVENT_ROUTE.QUEUE_SESSION : RUNTIME_EVENT_ROUTE.IGNORE;

  if (FRAME_RUNTIME_EVENT_TYPES.has(type))
    return data?.sessionID && data?.frame?.id ? RUNTIME_EVENT_ROUTE.QUEUE_FRAME : RUNTIME_EVENT_ROUTE.IGNORE;

  if (QUESTION_RUNTIME_EVENT_TYPES.has(type))
    return RUNTIME_EVENT_ROUTE.QUEUE_QUESTION;

  if (INFORMATIONAL_RUNTIME_EVENT_TYPES.has(type))
    return RUNTIME_EVENT_ROUTE.RECONCILE;

  return RUNTIME_EVENT_ROUTE.IGNORE;
}

export function frameRuntimeEventKey(data) {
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

export function isCoalescedRuntimeEventType(type) {
  return QUESTION_RUNTIME_EVENT_TYPES.has(type)
    || type === 'session.saved'
    || type === 'plugin.changed';
}

function nonEmptyString(value) {
  return typeof value === 'string' && value ? value : '';
}

function questionRowsFor(data) {
  if (Array.isArray(data?.questions))
    return data.questions;

  if (data?.question)
    return [ data.question ];

  return [];
}

function questionRowID(row) {
  return nonEmptyString(row?.id) || nonEmptyString(row?.questionID);
}

function questionEntryData(data, row) {
  if (data?.question === row && !Array.isArray(data.questions))
    return data;

  // applyQuestionEvent/applyRuntimeQuestionEvent understand both the batch
  // (`questions: [...]`) and single (`question`) shapes. Splitting a batch into
  // per-id entries keeps each row coalescable by id without changing semantics.
  let { questions: _questions, ...rest } = data;
  return { ...rest, question: row };
}

function questionEventEntries(data) {
  let rows = questionRowsFor(data);
  if (rows.length === 0) {
    let id = questionRowID(data);
    return [ { data, key: id ? `question::${id}` : '' } ];
  }

  if (rows.length === 1 && data.question && !Array.isArray(data.questions)) {
    let id = questionRowID(rows[0]);
    return [ { data, key: id ? `question::${id}` : '' } ];
  }

  return rows.map((row) => {
    let normalized = questionEntryData(data, row);
    let id = questionRowID(row);
    return { data: normalized, key: id ? `question::${id}` : '' };
  });
}

function coalescedEntries(data) {
  if (!data || typeof data !== 'object')
    return [ { data, key: '' } ];

  if (QUESTION_RUNTIME_EVENT_TYPES.has(data.type))
    return questionEventEntries(data);

  if (data.type === 'session.saved') {
    let id = nonEmptyString(data.session?.id) || nonEmptyString(data.sessionID);
    return [ { data, key: id ? `session::${id}` : '' } ];
  }

  if (data.type === 'plugin.changed') {
    let pluginID = nonEmptyString(data.pluginID);
    let action = nonEmptyString(data.action);
    return [ { data, key: `plugin::${pluginID}::${action}` } ];
  }

  return [ { data, key: '' } ];
}

export function coalescedRuntimeEventKey(data) {
  if (QUESTION_RUNTIME_EVENT_TYPES.has(data?.type)) {
    let rows = questionRowsFor(data);
    let id = rows.length > 0 ? questionRowID(rows[0]) : questionRowID(data);
    return id ? `question::${id}` : '';
  }

  if (data?.type === 'session.saved') {
    let id = nonEmptyString(data.session?.id) || nonEmptyString(data.sessionID);
    return id ? `session::${id}` : '';
  }

  if (data?.type === 'plugin.changed') {
    let pluginID = nonEmptyString(data.pluginID);
    let action = nonEmptyString(data.action);
    return `plugin::${pluginID}::${action}`;
  }

  return '';
}

function questionEventIsTerminal(data) {
  if (data?.type === 'question.answered')
    return true;

  let rows = questionRowsFor(data);
  if (rows.length === 0)
    return isTerminalQuestion(data);

  return rows.some((row) => isTerminalQuestion(row));
}

// A terminal close is permanent state on the client; a late open/update event
// for the same id inside the same window must never overwrite it. Latest-wins
// still applies between two terminal payloads and between two open payloads.
function shouldReplaceCoalescedEntry(existing, incoming) {
  if (QUESTION_RUNTIME_EVENT_TYPES.has(existing?.type) && QUESTION_RUNTIME_EVENT_TYPES.has(incoming?.type)) {
    if (questionEventIsTerminal(existing) && !questionEventIsTerminal(incoming))
      return false;
  }

  return true;
}

function rebuildCoalescedRuntimeEventKeys(app, queue) {
  let keys = new Map();
  for (let index = 0; index < queue.length; index += 1) {
    let key = coalescedRuntimeEventKey(queue[index]);
    if (key)
      keys.set(key, index);
  }

  app._pendingCoalescedRuntimeEventKeys = keys;
  return keys;
}

function ensureCoalescedRuntimeEventKeys(app, queue) {
  let keys = app._pendingCoalescedRuntimeEventKeys;
  if (!(keys instanceof Map))
    return rebuildCoalescedRuntimeEventKeys(app, queue);

  return keys;
}

function markOverflowRefresh(app, dropped) {
  for (let data of dropped) {
    if (QUESTION_RUNTIME_EVENT_TYPES.has(data?.type))
      app._coalescedRuntimeQuestionsRefresh = true;
    else if (data?.type === 'session.saved')
      app._coalescedRuntimeSessionsRefresh = true;
    else if (data?.type === 'plugin.changed')
      app._coalescedRuntimePluginsRefresh = true;
  }
}

function evictCoalescedRuntimeOverflow(app, queue) {
  let overflow = queue.length - MAX_PENDING_COALESCED_RUNTIME_EVENTS;
  if (overflow <= 0)
    return;

  let dropped = queue.splice(0, overflow);
  markOverflowRefresh(app, dropped);
  rebuildCoalescedRuntimeEventKeys(app, queue);
}

function enqueueCoalescedRuntimeEvent(app, queue, data, key) {
  let keys = ensureCoalescedRuntimeEventKeys(app, queue);
  if (key) {
    let index = keys.get(key);
    if (typeof index === 'number' && index >= 0 && index < queue.length && coalescedRuntimeEventKey(queue[index]) === key) {
      if (!shouldReplaceCoalescedEntry(queue[index], data))
        return;

      // Latest wins, and the entry moves to the back so the final flush order
      // matches the order of each key's last event.
      queue.splice(index, 1);
      queue.push(data);
      rebuildCoalescedRuntimeEventKeys(app, queue);
      return;
    }
  }

  queue.push(data);
  if (key)
    keys.set(key, queue.length - 1);

  if (queue.length > MAX_PENDING_COALESCED_RUNTIME_EVENTS)
    evictCoalescedRuntimeOverflow(app, queue);
}

export function queueCoalescedRuntimeEvent(app, data) {
  let queue = Array.isArray(app._pendingCoalescedRuntimeEvents)
    ? app._pendingCoalescedRuntimeEvents
    : (app._pendingCoalescedRuntimeEvents = []);

  for (let entry of coalescedEntries(data))
    enqueueCoalescedRuntimeEvent(app, queue, entry.data, entry.key);
}

export function takePendingCoalescedRuntimeEvents(app) {
  let queue = Array.isArray(app._pendingCoalescedRuntimeEvents)
    ? app._pendingCoalescedRuntimeEvents.splice(0)
    : [];
  app._pendingCoalescedRuntimeEventKeys = new Map();
  return queue;
}

export function takeCoalescedRuntimeRefreshFlags(app) {
  let flags = {
    questions: app._coalescedRuntimeQuestionsRefresh === true,
    sessions: app._coalescedRuntimeSessionsRefresh === true,
    plugins: app._coalescedRuntimePluginsRefresh === true,
  };

  if (flags.questions)
    app._coalescedRuntimeQuestionsRefresh = false;
  if (flags.sessions)
    app._coalescedRuntimeSessionsRefresh = false;
  if (flags.plugins)
    app._coalescedRuntimePluginsRefresh = false;

  return flags;
}

export function hasPendingCoalescedRuntimeEvents(app) {
  return Array.isArray(app._pendingCoalescedRuntimeEvents)
    && app._pendingCoalescedRuntimeEvents.length > 0;
}
