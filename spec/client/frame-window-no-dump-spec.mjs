'use strict';

// Owner bug #1 (2026-12-09, root-caused): a PLAIN loadFrames (no start/after/
// before/merge flags) did setSessionFrames = a FULL WINDOW REPLACE + full
// _render — every SSE/filter/reconcile refresh therefore dumped the whole
// list before the new window painted: "Loading page…", flashes, repeat.
// The keyed merge path already existed (options.merge === true); the default
// must pick it whenever the session already HAS frames, so untouched keys —
// and therefore the user's scroll anchor — survive. A different/empty session
// still takes the replace path (a session switch is a genuine swap).

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { installDom } = await import('./support/mini-dom.mjs');
installDom();

const { loadFrames } = await import('../../src/client/components/kikx-data.mjs');

function frame(id, extra = {}) {
  return { id, type: 'AgentMessage', sessionID: extra.sessionID || 's1', order: Number(id.replace(/\D/g, '')), content: { text: id }, read_at: 0, hidden: false, deleted: false, ...extra };
}

function makeApp({ existingFrames = [], servedFrames = [], sessionID = 's1' } = {}) {
  // getJSON goes straight to fetch (no app seam): stub it at the global
  // for the duration of the test.
  globalThis.__origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ data: { frames: servedFrames, total: servedFrames.length } }), { status: 200, headers: { 'content-type': 'application/json' } });
  return {
    _state: {
      frameFilters: null,
      sessionSearch: '',
      framesBySessionID: { [sessionID]: existingFrames.slice() },
      sessionPagingByID: {},
      selectedSessionID: sessionID,
    },
    renders: [],
    syncs: [],
    _render(reason = 'default') { this.renders.push(reason); },
    _syncFrameThread(sid, opts) { this.syncs.push([sid, opts]); },
    _setFrameWindowStartFrameID(v) { this._frameWindowStartFrameID = v; },
  };
}

function restoreFetch() {
  if (globalThis.__origFetch) {
    globalThis.fetch = globalThis.__origFetch;
    globalThis.__origFetch = undefined;
  }
}

test('a plain reload of a session that already has frames MERGES (untouched keys survive — no dump)', async () => {
  const keep = frame('f1');
  const also = frame('f2');
  const app = makeApp({
    existingFrames: [keep, also],
    servedFrames: [frame('f1', { content: { text: 'updated body' } }), frame('f3')], // f2 missing from server view
  });
  try {
    await loadFrames(app, 's1');
  } finally {
    restoreFetch();
  }

  const after = app._state.framesBySessionID.s1;
  const ids = after.map((f) => f.id);
  assert.ok(ids.includes('f2'), `an untouched key must survive a refresh (dumped by the old SET path) — got [${ids}]`);
  assert.ok(ids.includes('f1'), 'the refreshed frame is present');
  assert.ok(ids.includes('f3'), 'the new frame is present');
  assert.equal(app.renders.length, 0, 'a keyed refresh goes through _syncFrameThread, not a full shell _render');
  assert.ok(app.syncs.length >= 1, 'the thread syncs the merged window');
});

test('loading a DIFFERENT session still replaces (a switch is a genuine swap)', async () => {
  const app = makeApp({ existingFrames: [frame('f1')], servedFrames: [frame('g1', { sessionID: 's2' })] });

  try {
    await loadFrames(app, 's2');
  } finally {
    restoreFetch();
  }

  assert.deepEqual((app._state.framesBySessionID.s1 || []).map((f) => f.id), ['f1'], 'the previous session window is untouched');
  assert.deepEqual((app._state.framesBySessionID.s2 || []).map((f) => f.id), ['g1'], 'the new session gets its window');
});
