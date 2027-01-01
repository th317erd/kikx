'use strict';

// P0-A: bounded keyed coalescing for the non-frame runtime event classes that
// used to apply once per SSE event on the main thread (question.* by question
// id, session.saved by session id, plugin.changed by plugin/action signature).
//
// Frame events already live in the keyed queue in kikx-runtime-events.mjs. This
// module owns the analogous queue for the other three classes so the window
// flush can apply each key once with its latest payload, in the same animation
// frame as frame events. Queue state lives on the app instance; the module has
// no DOM access and no timers.

import { isTerminalQuestion } from '../state/questions-state.mjs';

export const MAX_PENDING_COALESCED_RUNTIME_EVENTS = 500;

const QUESTION_EVENT_TYPES = new Set([
  'question.asked',
  'question.answered',
  'question.updated',
]);

export function isCoalescedRuntimeEventType(type) {
  return QUESTION_EVENT_TYPES.has(type)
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

  if (QUESTION_EVENT_TYPES.has(data.type))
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

function coalescedEventKey(data) {
  if (QUESTION_EVENT_TYPES.has(data?.type)) {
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
  if (QUESTION_EVENT_TYPES.has(existing?.type) && QUESTION_EVENT_TYPES.has(incoming?.type)) {
    if (questionEventIsTerminal(existing) && !questionEventIsTerminal(incoming))
      return false;
  }

  return true;
}

function rebuildCoalescedRuntimeEventKeys(app, queue) {
  let keys = new Map();
  for (let index = 0; index < queue.length; index += 1) {
    let key = coalescedEventKey(queue[index]);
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
    if (QUESTION_EVENT_TYPES.has(data?.type))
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
    if (typeof index === 'number' && index >= 0 && index < queue.length && coalescedEventKey(queue[index]) === key) {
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
