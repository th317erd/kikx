'use strict';

// P1-A: pure runtime pipeline parity. This module is DOM-free and worker-safe:
// it must be importable in bare Node (no installDom, no window/document) and
// return identical parse/route/coalesce decisions wherever it runs.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_PENDING_COALESCED_RUNTIME_EVENTS,
  RUNTIME_EVENT_ROUTE,
  classifyRuntimeEvent,
  coalescedRuntimeEventKey,
  frameRuntimeEventKey,
  hasPendingCoalescedRuntimeEvents,
  isCoalescedRuntimeEventType,
  isFrameRuntimeEventType,
  parseRuntimeEvent,
  parseRuntimeEventResult,
  queueCoalescedRuntimeEvent,
  takeCoalescedRuntimeRefreshFlags,
  takePendingCoalescedRuntimeEvents,
} from '../../src/client/lib/runtime-event-pipeline.mjs';

test('the pipeline module imports without DOM globals and parses with bounded diagnostics', () => {
  assert.equal(typeof globalThis.document, 'undefined');
  assert.deepEqual(parseRuntimeEvent({ type: 'tokens.updated', data: '{"totalTokensUsed":3}' }), {
    type: 'tokens.updated',
    totalTokensUsed: 3,
  });
  assert.deepEqual(parseRuntimeEvent({ type: 'heartbeat', data: '{}' }), { type: 'heartbeat' });

  let malformed = parseRuntimeEventResult({ type: 'message', data: `{bad ${'x'.repeat(500)}` });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.preview.length, 200);
  assert.match(malformed.preview, /^\{bad/);

  let poison = { type: 'message' };
  Object.defineProperty(poison, 'data', {
    get() {
      throw new Error('poison getter');
    },
  });
  let poisonResult = parseRuntimeEventResult(poison);
  assert.equal(poisonResult.ok, false);
  assert.equal(poisonResult.preview, '<unreadable>');
  assert.equal(parseRuntimeEvent(poison), null);
});

test('route classification is the single pure decision used by main and worker', () => {
  assert.equal(classifyRuntimeEvent({ type: 'connected' }), RUNTIME_EVENT_ROUTE.CONNECTION_READY);
  assert.equal(classifyRuntimeEvent({ type: 'open' }), RUNTIME_EVENT_ROUTE.CONNECTION_READY);
  assert.equal(classifyRuntimeEvent({ type: 'heartbeat' }), RUNTIME_EVENT_ROUTE.HEARTBEAT);
  assert.equal(classifyRuntimeEvent({ type: 'tokens.updated' }), RUNTIME_EVENT_ROUTE.TOKENS);
  assert.equal(classifyRuntimeEvent({ type: 'plugin.changed' }), RUNTIME_EVENT_ROUTE.QUEUE_PLUGIN);
  assert.equal(classifyRuntimeEvent({ type: 'session.saved', session: { id: 's1' } }), RUNTIME_EVENT_ROUTE.QUEUE_SESSION);
  assert.equal(classifyRuntimeEvent({ type: 'session.saved' }), RUNTIME_EVENT_ROUTE.IGNORE);
  assert.equal(classifyRuntimeEvent({
    type: 'frame.added',
    sessionID: 's1',
    frame: { id: 'f1', type: 'UserMessage' },
  }), RUNTIME_EVENT_ROUTE.QUEUE_FRAME);
  assert.equal(classifyRuntimeEvent({ type: 'frame.updated', sessionID: 's1' }), RUNTIME_EVENT_ROUTE.IGNORE);
  for (let type of [ 'question.asked', 'question.answered', 'question.updated' ])
    assert.equal(classifyRuntimeEvent({ type }), RUNTIME_EVENT_ROUTE.QUEUE_QUESTION);
  assert.equal(classifyRuntimeEvent({ type: 'commit' }), RUNTIME_EVENT_ROUTE.RECONCILE);
  assert.equal(classifyRuntimeEvent({ type: 'other' }), RUNTIME_EVENT_ROUTE.IGNORE);
  assert.equal(classifyRuntimeEvent(null), RUNTIME_EVENT_ROUTE.IGNORE);

  assert.equal(isFrameRuntimeEventType('frame.added'), true);
  assert.equal(isFrameRuntimeEventType('question.asked'), false);
  assert.equal(isCoalescedRuntimeEventType('question.asked'), true);
  assert.equal(isCoalescedRuntimeEventType('session.saved'), true);
  assert.equal(isCoalescedRuntimeEventType('plugin.changed'), true);
  assert.equal(isCoalescedRuntimeEventType('heartbeat'), false);
});

test('frame keys include session and frame type; poison/missing fields fail closed', () => {
  assert.equal(frameRuntimeEventKey({
    sessionID: 's1',
    frame: { id: 'f1', type: 'BeginTyping' },
  }), 's1::BeginTyping::f1');
  assert.equal(frameRuntimeEventKey({
    sessionID: 's1',
    frame: { id: 'f1', type: 'EndTyping' },
  }), 's1::EndTyping::f1');
  assert.equal(frameRuntimeEventKey({ frame: { id: 'f1' } }), '');
  assert.equal(frameRuntimeEventKey({ sessionID: 's1', frame: {} }), '');

  let poison = { sessionID: 's1' };
  Object.defineProperty(poison, 'frame', {
    get() {
      throw new Error('poison frame');
    },
  });
  assert.equal(frameRuntimeEventKey(poison), '');
});

test('coalesced key generation and pure queue honor latest-wins, terminal precedence, and bounds', () => {
  assert.equal(coalescedRuntimeEventKey({ type: 'question.asked', questions: [ { id: 'q1' } ] }), 'question::q1');
  assert.equal(coalescedRuntimeEventKey({ type: 'session.saved', session: { id: 's1' } }), 'session::s1');
  assert.equal(coalescedRuntimeEventKey({ type: 'plugin.changed', pluginID: 'p', action: 'install' }), 'plugin::p::install');

  let store = {};
  queueCoalescedRuntimeEvent(store, {
    type: 'question.asked',
    questions: [
      { id: 'q1', status: 'open', text: 'first' },
      { id: 'q2', status: 'open', text: 'second' },
    ],
  });
  queueCoalescedRuntimeEvent(store, {
    type: 'question.answered',
    question: { id: 'q1', status: 'answered', answer: 'yes' },
  });
  queueCoalescedRuntimeEvent(store, {
    type: 'question.asked',
    questions: [ { id: 'q1', status: 'open', text: 'stale reopen' } ],
  });
  queueCoalescedRuntimeEvent(store, { type: 'session.saved', session: { id: 's1', title: 'a' } });
  queueCoalescedRuntimeEvent(store, { type: 'session.saved', session: { id: 's1', title: 'b' } });
  queueCoalescedRuntimeEvent(store, { type: 'plugin.changed', pluginID: 'p', action: 'install' });
  queueCoalescedRuntimeEvent(store, { type: 'plugin.changed', pluginID: 'p', action: 'uninstall' });

  assert.equal(store._pendingCoalescedRuntimeEvents.length, 5);
  let drained = takePendingCoalescedRuntimeEvents(store);
  assert.deepEqual(drained.map((event) => coalescedRuntimeEventKey(event)), [
    'question::q2',
    'question::q1',
    'session::s1',
    'plugin::p::install',
    'plugin::p::uninstall',
  ]);
  assert.equal(drained[0].question.text, 'second');
  assert.equal(drained[1].type, 'question.answered', 'a terminal event is not overwritten by a stale open');
  assert.equal(drained[2].session.title, 'b', 'latest session payload wins');
  assert.equal(drained[3].action, 'install', 'plugin signature key keeps distinct actions');
  assert.equal(drained[4].action, 'uninstall', 'plugin signature key keeps distinct actions');
  assert.equal(hasPendingCoalescedRuntimeEvents(store), false);

  for (let index = 0; index < MAX_PENDING_COALESCED_RUNTIME_EVENTS + 3; index += 1) {
    queueCoalescedRuntimeEvent(store, {
      type: 'question.asked',
      questions: [ { id: `overflow-${index}`, status: 'open' } ],
    });
  }
  assert.equal(store._pendingCoalescedRuntimeEvents.length, MAX_PENDING_COALESCED_RUNTIME_EVENTS);
  assert.deepEqual(takeCoalescedRuntimeRefreshFlags(store), { questions: true, sessions: false, plugins: false });
  assert.deepEqual(takeCoalescedRuntimeRefreshFlags(store), { questions: false, sessions: false, plugins: false });
  takePendingCoalescedRuntimeEvents(store);
});
