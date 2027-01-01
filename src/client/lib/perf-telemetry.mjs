'use strict';

// Opt-in client performance instrumentation (P0-C).
//
// Enabled with UI Debug Mode (`setDebugMode` / `readDebugMode`), never in a
// normal session. When disabled, startPerfSpan/endPerfSpan are a single boolean
// check and never touch the clock, `performance`, or metrics objects, so the
// hot runtime/flush/render paths pay no measurement cost in production.
//
// Phases are explicitly named so a browser probe can read
// `globalThis.kikxPerf.snapshot()` (installed only while enabled):
//   runtime.dispatch  — onRuntimeEvent parse+route entry
//   runtime.flush     — flushFrameRuntimeEvents batch apply (budget-checked)
//   page.projection   — projectFrameMessages in thread page source
//   markdown.render   — renderMarkdownToElement preparation/attach
//   dom.apply         — chat-view syncFrames DOM reconciliation

export const FRAME_FLUSH_BUDGET_MS = 16.7;
export const PERF_PHASE_NAMES = [
  'runtime.dispatch',
  'runtime.flush',
  'page.projection',
  'markdown.render',
  'dom.apply',
];

function createPhase() {
  return { count: 0, totalMs: 0, maxMs: 0, lastMs: 0, overBudget: 0 };
}

function createMetrics() {
  let phases = {};
  for (let name of PERF_PHASE_NAMES)
    phases[name] = createPhase();
  return { phases };
}

let enabled = false;
let customClock = null;
let metrics = createMetrics();
let globalHandle = null;

function defaultNow() {
  if (typeof globalThis.performance?.now === 'function')
    return globalThis.performance.now();
  return Date.now();
}

function now() {
  return customClock ? customClock() : defaultNow();
}

function markName(name, edge) {
  return `kikx.perf.${name}.${edge}`;
}

function markPerformance(name) {
  try {
    globalThis.performance?.mark?.(name);
  } catch {}
}

function measurePerformance(name, startMark, endMark) {
  try {
    globalThis.performance?.measure?.(`kikx.perf.${name}`, startMark, endMark);
  } catch {}
}

function installGlobalHandle() {
  globalHandle = {
    snapshot: snapshotPerfMetrics,
    reset: resetPerfMetrics,
    phases: PERF_PHASE_NAMES.slice(),
    get enabled() { return enabled; },
  };
  try {
    globalThis.kikxPerf = globalHandle;
  } catch {}
}

function removeGlobalHandle() {
  try {
    if (globalHandle && globalThis.kikxPerf === globalHandle)
      delete globalThis.kikxPerf;
  } catch {}
  globalHandle = null;
}

export function setPerfInstrumentationEnabled(next) {
  enabled = next === true;
  if (enabled)
    installGlobalHandle();
  else
    removeGlobalHandle();
  return enabled;
}

export function isPerfInstrumentationEnabled() {
  return enabled;
}

export function setPerfClock(clock) {
  customClock = typeof clock === 'function' ? clock : null;
}

export function resetPerfMetrics() {
  metrics = createMetrics();
}

export function clearPerfMarks() {
  try {
    for (let entry of globalThis.performance?.getEntriesByType?.('mark') || []) {
      if (String(entry?.name || '').startsWith('kikx.perf.'))
        globalThis.performance?.clearMarks?.(entry.name);
    }
    for (let entry of globalThis.performance?.getEntriesByType?.('measure') || []) {
      if (String(entry?.name || '').startsWith('kikx.perf.'))
        globalThis.performance?.clearMeasures?.(entry.name);
    }
  } catch {}
}

export function snapshotPerfMetrics() {
  let phases = {};
  for (let [ name, phase ] of Object.entries(metrics.phases))
    phases[name] = { ...phase };

  return {
    enabled,
    clock: customClock ? 'injected' : (typeof globalThis.performance?.now === 'function' ? 'performance' : 'date'),
    phases,
  };
}

export function startPerfSpan(name, options = {}) {
  if (!enabled || typeof name !== 'string' || !name)
    return null;

  let budgetMs = Number.isFinite(options.budgetMs) ? options.budgetMs : null;
  let startedAt = now();
  let startMark = markName(name, 'start');
  markPerformance(startMark);
  return { name, startedAt, budgetMs, startMark };
}

export function endPerfSpan(span) {
  if (!enabled || !span)
    return null;

  let endedAt = now();
  let durationMs = Math.max(0, endedAt - span.startedAt);
  let phase = metrics.phases[span.name] || (metrics.phases[span.name] = createPhase());
  phase.count += 1;
  phase.totalMs += durationMs;
  phase.maxMs = Math.max(phase.maxMs, durationMs);
  phase.lastMs = durationMs;
  if (span.budgetMs != null && durationMs > span.budgetMs)
    phase.overBudget += 1;

  let endMark = markName(span.name, 'end');
  markPerformance(endMark);
  measurePerformance(span.name, span.startMark, endMark);
  return durationMs;
}

export function measurePerfSpan(name, callback, options = {}) {
  let span = startPerfSpan(name, options);
  try {
    return callback();
  } finally {
    endPerfSpan(span);
  }
}
