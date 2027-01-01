'use strict';

// P0-C (2027-01-01 WebWorker performance campaign): there were zero timing or
// long-task assertions under spec/client, so `flushFrameRuntimeEvents` could
// regress silently into long main-thread tasks. This spec pins:
//   - opt-in debug instrumentation (off by default, no clock/performance work
//     when disabled) with bounded per-phase counters for runtime dispatch, the
//     runtime flush/batch apply, page projection, markdown render, and DOM apply;
//   - deterministic flush-time accounting via an injected clock seam, including
//     the one-frame budget check (`FRAME_FLUSH_BUDGET_MS`);
//   - Debug Mode wiring (`setDebugMode` toggles instrumentation).

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

import { installDom } from './support/mini-dom.mjs';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { document } = installDom();

const perf = await import('../../src/client/lib/perf-telemetry.mjs');
const { setAnimationFrameScheduler } = await import('../../src/client/components/kikx-app-helpers.mjs');
const { flushFrameRuntimeEvents, onRuntimeEvent } = await import('../../src/client/components/kikx-runtime-events.mjs');
const { clearMarkdownFragmentCache, renderMarkdownToElement } = await import('../../src/client/lib/markdown-renderer.mjs');
const { KikxThreadPageSource } = await import('../../src/client/components/kikx-thread-page-source.mjs');
const { createSessionStateSnapshot } = await import('../../src/client/state/session-state-utils.mjs');
await import('../../src/client/components/kikx-frame-item.mjs');
await import('../../src/client/components/kikx-chat-view.mjs');

let scheduledFrames = [];
setAnimationFrameScheduler((callback) => {
  scheduledFrames.push(callback);
  return scheduledFrames.length;
});

test.after(() => {
  scheduledFrames = [];
  setAnimationFrameScheduler(null);
  perf.setPerfInstrumentationEnabled(false);
  perf.setPerfClock(null);
  perf.resetPerfMetrics();
  perf.clearPerfMarks();
  clearMarkdownFragmentCache(document);
});

function createClock(start = 100) {
  let value = start;
  let calls = 0;
  return {
    now() {
      calls += 1;
      return value;
    },
    advance(ms) {
      value += ms;
    },
    set(next) {
      value = next;
    },
    calls() {
      return calls;
    },
  };
}

function sessionEvent() {
  return {
    type: 'message',
    data: JSON.stringify({ type: 'session.saved', session: { id: 's1', title: 'Two' } }),
  };
}

function makeRuntimeApp(work = { clock: null, ms: 0 }) {
  let state = createSessionStateSnapshot({
    sessionIDs: [ 's1' ],
    sessionDetailsByID: { s1: { id: 's1', title: 'One' } },
    framesBySessionID: { s1: [] },
    sessionPagingByID: {},
  });
  return {
    _state: state,
    _syncSessionShell() {
      work.clock?.advance(work.ms);
      return true;
    },
    _requestRender() {},
    _schedulePreviewRefresh() {},
  };
}

function runDomApply() {
  let view = document.createElement('kikx-chat-view');
  view.update({
    frames: [ { id: 'm1', type: 'AgentMessageDelta', content: { text: '0' } } ],
    appState: {},
  });
  view.syncFrames(
    [ { id: 'm1', type: 'AgentMessageDelta', content: { text: '1' } } ],
    {},
  );
  return view;
}

function perfMeasureNames() {
  return (globalThis.performance?.getEntriesByType?.('measure') || [])
    .map((entry) => entry.name)
    .filter((name) => String(name).startsWith('kikx.perf.'));
}

test('instrumentation is off by default and costs no clock or mark work while disabled', async () => {
  let clock = createClock(100);
  perf.setPerfInstrumentationEnabled(false);
  perf.setPerfClock(clock.now);
  perf.resetPerfMetrics();
  perf.clearPerfMarks();

  let app = makeRuntimeApp({ clock, ms: 20 });
  onRuntimeEvent(app, sessionEvent());
  flushFrameRuntimeEvents(app);
  renderMarkdownToElement(document, '**off**');
  let source = new KikxThreadPageSource({
    pageSize: 120,
    totalRawFrames: 1,
    loadPage: async () => ({
      pageIndex: 0,
      totalPages: 1,
      totalRawFrames: 1,
      frames: [ { id: 'u1', type: 'UserMessage', order: 1, authorType: 'user', content: { text: 'hi' } } ],
      oldestOrder: 1,
      newestOrder: 1,
    }),
    getFilters: () => null,
  });
  await source.loadPage({ pageIndex: 0 });
  runDomApply();

  assert.equal(clock.calls(), 0, 'the disabled fast path must not read the clock');
  let snapshot = perf.snapshotPerfMetrics();
  assert.equal(snapshot.enabled, false);
  for (let phase of Object.values(snapshot.phases)) {
    assert.equal(phase.count, 0, 'no counters advance while instrumentation is off');
    assert.equal(phase.totalMs, 0);
    assert.equal(phase.maxMs, 0);
    assert.equal(phase.overBudget, 0);
  }
  assert.deepEqual(perfMeasureNames(), [], 'no performance marks/measures while off');
  assert.equal(globalThis.kikxPerf, undefined, 'no debug global is installed while off');
});

test('enabled instrumentation counts runtime dispatch and flush duration via injected clock', () => {
  let clock = createClock(100);
  perf.setPerfClock(clock.now);
  perf.resetPerfMetrics();
  perf.clearPerfMarks();
  perf.setPerfInstrumentationEnabled(true);

  let work = { clock, ms: 3 };
  let app = makeRuntimeApp(work);
  onRuntimeEvent(app, sessionEvent());

  let afterDispatch = perf.snapshotPerfMetrics();
  assert.equal(afterDispatch.phases['runtime.dispatch'].count, 1);
  assert.equal(afterDispatch.phases['runtime.flush'].count, 0);

  flushFrameRuntimeEvents(app);

  let snapshot = perf.snapshotPerfMetrics();
  assert.equal(snapshot.enabled, true);
  assert.equal(snapshot.clock, 'injected');
  assert.equal(snapshot.phases['runtime.flush'].count, 1);
  assert.equal(snapshot.phases['runtime.flush'].lastMs, 3, 'flush timing uses the injected clock seam');
  assert.equal(snapshot.phases['runtime.flush'].totalMs, 3);
  assert.equal(snapshot.phases['runtime.flush'].maxMs, 3);
  assert.equal(snapshot.phases['runtime.flush'].overBudget, 0);
  assert.equal(typeof globalThis.kikxPerf?.snapshot, 'function', 'debug snapshot handle is installed while enabled');
  assert.ok(perfMeasureNames().includes('kikx.perf.runtime.dispatch'));
  assert.ok(perfMeasureNames().includes('kikx.perf.runtime.flush'));
});

test('the flush timing budget flags an over-budget runtime batch and keeps a bounded max', () => {
  let clock = createClock(1000);
  perf.setPerfClock(clock.now);
  perf.resetPerfMetrics();
  perf.setPerfInstrumentationEnabled(true);

  let work = { clock, ms: 25 };
  let app = makeRuntimeApp(work);
  onRuntimeEvent(app, sessionEvent());
  flushFrameRuntimeEvents(app);

  let phase = perf.snapshotPerfMetrics().phases['runtime.flush'];
  assert.ok(perf.FRAME_FLUSH_BUDGET_MS > 0 && perf.FRAME_FLUSH_BUDGET_MS <= 20,
    'the flush budget is one ~60fps frame');
  assert.equal(phase.lastMs, 25);
  assert.equal(phase.maxMs, 25);
  assert.ok(phase.lastMs > perf.FRAME_FLUSH_BUDGET_MS);
  assert.equal(phase.overBudget, 1, 'a flush exceeding the frame budget is flagged');

  work.ms = 2;
  onRuntimeEvent(app, sessionEvent());
  flushFrameRuntimeEvents(app);

  phase = perf.snapshotPerfMetrics().phases['runtime.flush'];
  assert.equal(phase.count, 2);
  assert.equal(phase.lastMs, 2);
  assert.equal(phase.maxMs, 25, 'max is retained across flushes');
  assert.equal(phase.totalMs, 27);
  assert.equal(phase.overBudget, 1, 'an in-budget flush does not clear or add to the counter');
});

test('page projection, markdown render, and DOM apply each record bounded phase counters', async () => {
  let clock = createClock(5000);
  perf.setPerfClock(clock.now);
  perf.resetPerfMetrics();
  perf.setPerfInstrumentationEnabled(true);

  let element = renderMarkdownToElement(document, '**hello**');
  assert.ok(element);
  let markdownPhase = perf.snapshotPerfMetrics().phases['markdown.render'];
  assert.equal(markdownPhase.count, 1);
  assert.ok(markdownPhase.maxMs >= 0);

  perf.resetPerfMetrics();
  let source = new KikxThreadPageSource({
    pageSize: 120,
    totalRawFrames: 1,
    loadPage: async () => ({
      pageIndex: 0,
      totalPages: 1,
      totalRawFrames: 1,
      frames: [ { id: 'u1', type: 'UserMessage', order: 1, authorType: 'user', content: { text: 'hello' } } ],
      oldestOrder: 1,
      newestOrder: 1,
    }),
    getFilters: () => null,
  });
  await source.loadPage({ pageIndex: 0 });
  let projectionPhase = perf.snapshotPerfMetrics().phases['page.projection'];
  assert.equal(projectionPhase.count, 1);
  assert.ok(projectionPhase.totalMs >= 0);

  let view = document.createElement('kikx-chat-view');
  view.update({
    frames: [ { id: 'm1', type: 'AgentMessageDelta', content: { text: '0' } } ],
    appState: {},
  });
  perf.resetPerfMetrics();
  view.syncFrames(
    [ { id: 'm1', type: 'AgentMessageDelta', content: { text: '1' } } ],
    {},
  );
  let domPhase = perf.snapshotPerfMetrics().phases['dom.apply'];
  assert.ok(domPhase.count >= 1, 'chat-view syncFrames is measured as DOM apply');
  assert.ok(domPhase.totalMs >= 0);
});

test('Debug Mode toggles perf instrumentation on and off', async () => {
  const { setDebugMode } = await import('../../src/client/lib/debug-mode.mjs');
  let app = { _state: {}, _getJSON: undefined };
  perf.setPerfInstrumentationEnabled(false);

  try {
    setDebugMode(app, true);
    assert.equal(perf.isPerfInstrumentationEnabled(), true);
    assert.equal(typeof globalThis.kikxPerf?.snapshot, 'function');

    setDebugMode(app, false);
    assert.equal(perf.isPerfInstrumentationEnabled(), false);
    assert.equal(globalThis.kikxPerf, undefined);
  } finally {
    setDebugMode(app, false);
  }
});
