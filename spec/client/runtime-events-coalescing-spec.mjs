'use strict';

// P0-A (2027-01-01 WebWorker performance campaign): question/session/plugin
// runtime events used to flush the main thread once per event while only frame
// events used the keyed coalescing queue. A question-dense, high-rate session
// therefore paid the full model+shell-reconcile path for every event.
//
// These specs pin the keyed coalescing contract:
//   - bursts of the same question id / session id / plugin-action signature
//     collapse to one queued payload (latest wins) flushed in the frame window;
//   - a terminal question event is never superseded by a stale open event in the
//     same window (no lost terminal);
//   - scope filtering still applies at flush time;
//   - the coalesced queue is bounded and overflow requests an authoritative
//     refetch instead of silently dropping rows.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

import { installDom } from './support/mini-dom.mjs';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
installDom();

const {
  MAX_PENDING_COALESCED_RUNTIME_EVENTS,
  flushFrameRuntimeEvents,
  onRuntimeEvent,
} = await import('../../src/client/components/kikx-runtime-events.mjs');
const { setAnimationFrameScheduler } = await import('../../src/client/components/kikx-app-helpers.mjs');
const { createQuestionsState } = await import('../../src/client/state/questions-state.mjs');
const { createSessionStateSnapshot } = await import('../../src/client/state/session-state-utils.mjs');
const { createNavigationStack, pushThread, pushView } = await import('../../src/client/state/navigation-stack.mjs');

// Deterministic animation-frame seam: coalescing schedules its flush through
// `scheduleAnimationFrame`, so the spec drives the window by hand and never
// races a real timer.
let scheduledFrames = [];
setAnimationFrameScheduler((callback) => {
  scheduledFrames.push(callback);
  return scheduledFrames.length;
});

test.after(() => {
  scheduledFrames = [];
  setAnimationFrameScheduler(null);
});

function drainFrames() {
  let guard = 0;
  while (scheduledFrames.length > 0) {
    let callbacks = scheduledFrames;
    scheduledFrames = [];
    for (let callback of callbacks)
      callback();
    if (++guard > 50)
      throw new Error('frame drain did not settle');
  }
}

function runtimeEvent(payload) {
  return { type: 'message', data: JSON.stringify(payload) };
}

function question(id, overrides = {}) {
  return {
    id,
    text: `Question ${id}`,
    status: 'open',
    mode: 'wait',
    priority: 'normal',
    askedAt: 1000,
    sessionID: 'alpha',
    agentID: 'a1',
    ...overrides,
  };
}

function makeQuestionApp(overrides = {}) {
  let state = {
    questionsState: createQuestionsState(),
    navigationStack: createNavigationStack(),
    selectedSessionID: '',
    sessionIDs: [ 'alpha' ],
    sessionDetailsByID: { alpha: { id: 'alpha', title: 'Alpha' } },
    deletedSessionDetailsByID: {},
    ...overrides,
  };
  let shellSyncs = 0;
  let renders = 0;
  let loadQuestions = 0;
  let app = {
    _state: state,
    _syncQuestionShell() {
      shellSyncs += 1;
      return true;
    },
    _requestRender() {
      renders += 1;
    },
    _loadQuestions() {
      loadQuestions += 1;
      return Promise.resolve();
    },
    shellSyncs: () => shellSyncs,
    renders: () => renders,
    loadQuestions: () => loadQuestions,
  };
  return { app, state };
}

function makeSessionApp() {
  let state = createSessionStateSnapshot({
    sessionIDs: [ 's1', 's2' ],
    sessionDetailsByID: {
      s1: { id: 's1', title: 'One' },
      s2: { id: 's2', title: 'Two' },
    },
    framesBySessionID: { s1: [], s2: [] },
    sessionPagingByID: {},
  });
  let shellSyncs = 0;
  let renders = 0;
  let loadSessions = 0;
  let app = {
    _state: state,
    _syncSessionShell() {
      shellSyncs += 1;
      return true;
    },
    _requestRender() {
      renders += 1;
    },
    _schedulePreviewRefresh() {},
    _loadSessions() {
      loadSessions += 1;
      return Promise.resolve();
    },
    shellSyncs: () => shellSyncs,
    renders: () => renders,
    loadSessions: () => loadSessions,
  };
  return { app, state };
}

function makePluginApp() {
  let components = 0;
  let inventory = 0;
  let app = {
    _state: {
      systemSettingsPlugins: {
        loaded: true,
        loading: false,
        inventory: [],
        failures: [],
        restartRequired: [],
        disabledPlugins: [],
        updates: [],
        error: null,
      },
    },
    _loadClientComponents: async () => {
      components += 1;
    },
    _getJSON: async () => {
      inventory += 1;
      return {
        data: {
          plugins: [],
          failures: [],
          restartRequired: [],
          signatureMode: 'required',
          disabledPlugins: [],
        },
      };
    },
    _render() {},
    _requestRender() {},
    components: () => components,
    inventory: () => inventory,
  };
  return { app };
}

test('a burst of question updates for one id collapses to one queued latest payload', () => {
  let { app, state } = makeQuestionApp();
  for (let index = 0; index < 40; index += 1) {
    onRuntimeEvent(app, runtimeEvent({
      type: 'question.updated',
      question: question('q1', { text: `latest ${index}` }),
    }));
  }

  assert.equal(app.shellSyncs(), 0, 'the burst must wait for the frame window');
  assert.equal(state.questionsState.questions.length, 0, 'state is applied at flush, not per event');
  assert.equal(app._pendingCoalescedRuntimeEvents.length, 1, '40 updates collapse to one queued event');
  assert.equal(app._pendingCoalescedRuntimeEvents[0].question.text, 'latest 39', 'latest payload wins');

  drainFrames();

  assert.equal(state.questionsState.questions.length, 1);
  assert.equal(state.questionsState.questions[0].text, 'latest 39');
  assert.equal(app.shellSyncs(), 1, 'one question-shell reconcile for the whole burst');
});

test('a question.asked batch coalesces per id without losing sibling rows or ordering', () => {
  let { app, state } = makeQuestionApp();
  onRuntimeEvent(app, runtimeEvent({
    type: 'question.asked',
    sessionID: 'alpha',
    questions: [ question('q1', { text: 'q1 first' }), question('q2', { text: 'q2 first' }) ],
  }));
  onRuntimeEvent(app, runtimeEvent({
    type: 'question.asked',
    sessionID: 'alpha',
    questions: [ question('q1', { text: 'q1 newest' }), question('q3', { text: 'q3 first' }) ],
  }));

  assert.equal(app._pendingCoalescedRuntimeEvents.length, 3, 'one slot per question id');
  drainFrames();

  let rows = state.questionsState.questions;
  assert.deepEqual(rows.map((row) => row.id), [ 'q1', 'q2', 'q3' ]);
  assert.equal(rows.find((row) => row.id === 'q1').text, 'q1 newest');
  assert.equal(app.shellSyncs(), 1, 'sibling rows in the batch still get one shell reconcile');
});

test('a terminal question event is never lost to a stale open event in the same window', () => {
  let { app, state } = makeQuestionApp();
  onRuntimeEvent(app, runtimeEvent({
    type: 'question.asked',
    sessionID: 'alpha',
    questions: [ question('q1', { text: 'open' }) ],
  }));
  onRuntimeEvent(app, runtimeEvent({
    type: 'question.answered',
    sessionID: 'alpha',
    question: question('q1', {
      text: 'open',
      status: 'answered',
      answer: 'yes',
      answerSource: 'user',
      answeredAt: 2000,
    }),
  }));
  onRuntimeEvent(app, runtimeEvent({
    type: 'question.asked',
    sessionID: 'alpha',
    questions: [ question('q1', { text: 'stale reopen' }) ],
  }));

  drainFrames();

  let rows = state.questionsState.questions;
  assert.equal(rows.length, 1, 'the terminal row keeps its grace-window receipt');
  assert.equal(rows[0].status, 'answered', 'a stale open event must not reopen a terminal row');
  assert.equal(rows[0].answer, 'yes');
  assert.ok(rows[0].settleAfter > 0, 'the live-close grace window is stamped at flush');
});

test('question scope filtering still applies when the event is coalesced and flushed later', () => {
  let state = {
    questionsState: createQuestionsState(),
    navigationStack: pushView(pushThread(createNavigationStack(), 'alpha'), 'inbox'),
    selectedSessionID: '',
    sessionIDs: [ 'alpha', 'delta' ],
    sessionDetailsByID: {
      alpha: { id: 'alpha', title: 'Alpha', parentSessionID: null },
      delta: { id: 'delta', title: 'Delta', parentSessionID: null },
    },
    deletedSessionDetailsByID: {},
  };
  let shellSyncs = 0;
  let app = {
    _state: state,
    _syncQuestionShell() {
      shellSyncs += 1;
      return true;
    },
    _requestRender() {},
  };

  onRuntimeEvent(app, runtimeEvent({
    type: 'question.asked',
    sessionID: 'delta',
    questions: [ question('q-out', { sessionID: 'delta' }) ],
  }));
  onRuntimeEvent(app, runtimeEvent({
    type: 'question.asked',
    sessionID: 'alpha',
    questions: [ question('q-in', { sessionID: 'alpha' }) ],
  }));

  drainFrames();

  assert.deepEqual(state.questionsState.questions.map((row) => row.id), [ 'q-in' ],
    'out-of-scope question dropped at flush; in-scope question kept');
  assert.equal(shellSyncs, 1);
});

test('a burst of session.saved events collapses per session and applies the latest payload', () => {
  let { app, state } = makeSessionApp();
  for (let index = 0; index < 50; index += 1) {
    onRuntimeEvent(app, runtimeEvent({
      type: 'session.saved',
      session: { id: 's1', title: `Streaming ${index}`, updatedAt: index },
    }));
  }

  assert.equal(state.sessionDetailsByID.s1.title, 'One', 'state waits for the frame window');
  assert.equal(app._pendingCoalescedRuntimeEvents.length, 1);
  assert.equal(app.shellSyncs(), 0);

  drainFrames();

  assert.equal(state.sessionDetailsByID.s1.title, 'Streaming 49', 'latest payload wins');
  assert.equal(app.shellSyncs(), 1, 'one session-shell reconcile for the burst');
});

test('a burst of plugin.changed events for one plugin/action signature refreshes once', async () => {
  let { app } = makePluginApp();
  for (let index = 0; index < 30; index += 1) {
    onRuntimeEvent(app, runtimeEvent({
      type: 'plugin.changed',
      pluginID: 'fresh-one',
      action: 'install',
      actor: `op${index}@host`,
    }));
  }

  assert.equal(app.components(), 0, 'refresh waits for the frame window');
  assert.equal(app._pendingCoalescedRuntimeEvents.length, 1);

  drainFrames();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(app.components(), 1, 'one component-descriptor refresh for the burst');
  assert.equal(app.inventory(), 1, 'one inventory refresh for the burst');
});

test('distinct plugin/action signatures are not collapsed together', async () => {
  let { app } = makePluginApp();
  onRuntimeEvent(app, runtimeEvent({ type: 'plugin.changed', pluginID: 'p1', action: 'install' }));
  onRuntimeEvent(app, runtimeEvent({ type: 'plugin.changed', pluginID: 'p1', action: 'uninstall' }));
  onRuntimeEvent(app, runtimeEvent({ type: 'plugin.changed', pluginID: 'p2', action: 'install' }));

  assert.equal(app._pendingCoalescedRuntimeEvents.length, 3);
  drainFrames();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(app.components(), 3, 'each distinct plugin/action signature refreshes independently');
});

test('the coalesced queue is bounded and overflow requests an authoritative question refetch', () => {
  let { app, state } = makeQuestionApp();
  let overflow = MAX_PENDING_COALESCED_RUNTIME_EVENTS + 7;
  let batch = [];
  for (let index = 0; index < overflow; index += 1)
    batch.push(question(`q${index}`));

  onRuntimeEvent(app, runtimeEvent({
    type: 'question.asked',
    sessionID: 'alpha',
    questions: batch,
  }));

  assert.equal(app._pendingCoalescedRuntimeEvents.length, MAX_PENDING_COALESCED_RUNTIME_EVENTS,
    'the pending coalesced queue is hard-bounded');

  drainFrames();

  assert.equal(app.loadQuestions(), 1, 'dropped question events trigger a scoped refetch');
  let retainedIDs = state.questionsState.questions
    .map((row) => Number(String(row.id).slice(1)))
    .sort((left, right) => left - right);
  assert.deepEqual(retainedIDs,
    Array.from({ length: MAX_PENDING_COALESCED_RUNTIME_EVENTS }, (_, index) => index + 7),
    'the retained window keeps the newest question ids');
});

test('coalesced events from different classes keep their relative reconcile order', () => {
  let order = [];
  let state = createSessionStateSnapshot({
    sessionIDs: [ 's1' ],
    sessionDetailsByID: { s1: { id: 's1', title: 'One' } },
    framesBySessionID: { s1: [] },
    sessionPagingByID: {},
  });
  state.questionsState = createQuestionsState();
  state.navigationStack = createNavigationStack();
  let app = {
    _state: state,
    _syncSessionShell() {
      order.push('session');
      return true;
    },
    _syncQuestionShell() {
      order.push('question');
      return true;
    },
    _requestRender() {},
  };

  onRuntimeEvent(app, runtimeEvent({ type: 'session.saved', session: { id: 's1', title: 'One A' } }));
  onRuntimeEvent(app, runtimeEvent({ type: 'question.updated', question: question('q1') }));
  drainFrames();
  assert.deepEqual(order, [ 'session', 'question' ]);

  order = [];
  onRuntimeEvent(app, runtimeEvent({ type: 'question.updated', question: question('q1', { text: 'newer' }) }));
  onRuntimeEvent(app, runtimeEvent({ type: 'session.saved', session: { id: 's1', title: 'One B' } }));
  drainFrames();
  assert.deepEqual(order, [ 'question', 'session' ]);
});

test('overflowing session and plugin buckets also request authoritative refreshes', async () => {
  let { app: sessionApp } = makeSessionApp();
  for (let index = 0; index < MAX_PENDING_COALESCED_RUNTIME_EVENTS + 5; index += 1) {
    onRuntimeEvent(sessionApp, runtimeEvent({
      type: 'session.saved',
      session: { id: `overflow-${index}`, title: `Session ${index}` },
    }));
  }

  assert.equal(sessionApp._pendingCoalescedRuntimeEvents.length, MAX_PENDING_COALESCED_RUNTIME_EVENTS);
  drainFrames();
  assert.equal(sessionApp.loadSessions(), 1, 'dropped session.saved events trigger a session reload');

  let { app: pluginApp } = makePluginApp();
  for (let index = 0; index < MAX_PENDING_COALESCED_RUNTIME_EVENTS + 5; index += 1) {
    onRuntimeEvent(pluginApp, runtimeEvent({
      type: 'plugin.changed',
      pluginID: `overflow-plugin-${index}`,
      action: 'install',
    }));
  }

  assert.equal(pluginApp._pendingCoalescedRuntimeEvents.length, MAX_PENDING_COALESCED_RUNTIME_EVENTS);
  drainFrames();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(pluginApp.components() >= MAX_PENDING_COALESCED_RUNTIME_EVENTS,
    'retained plugins refresh, and the overflow fallback adds its own authoritative refresh');
});
