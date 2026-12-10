'use strict';

// Stranded-streaming data repair (owner mission 2026-12-10): nine
// AgentMessages were left at content.status 'streaming' forever (their agent
// died mid-turn, the finalize event never landed). The connection freshness
// fix made them harmless to the watchdog, but the DATA still lies — the UI
// shows replies that never finish. Repair on READ: a streaming frame whose
// update stamp fell outside the freshness window normalizes to 'complete'
// (the system's own terminal value, frame-content.mjs). Fresh streams and
// finished frames are untouched.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  setSessionFramesState,
  mergeSessionFrameWindowState,
} from '../../src/client/state/session-state-utils.mjs';

const NOW = Date.now();

function msg(id, status, updatedAtMs, extra = {}) {
  return {
    id, type: 'AgentMessage', sessionID: 's1', order: Number(id.replace(/\D/g, '')) || 1,
    content: { status, text: 'reply body' },
    updatedAt: updatedAtMs, createdAt: updatedAtMs,
    hidden: false, deleted: false, ...extra,
  };
}

function baseState(frames) {
  return { framesBySessionID: { s1: frames }, sessionPagingByID: {}, sessionIDs: ['s1'], sessions: [] };
}

test('setSessionFrames repairs a STRANDED streaming frame to complete (age > 120s)', () => {
  const state = setSessionFramesState(baseState([]), 's1', [msg('f1', 'streaming', NOW - 600_000)], null);
  assert.equal(state.framesBySessionID.s1[0].content.status, 'complete',
    'a strand older than the freshness window is normalized to the terminal value');
});

test('setSessionFrames leaves a FRESH streaming frame alone (a real live stream)', () => {
  const state = setSessionFramesState(baseState([]), 's1', [msg('f1', 'streaming', NOW - 5_000)], null);
  assert.equal(state.framesBySessionID.s1[0].content.status, 'streaming',
    'fresh streams keep streaming — only strands are repaired');
});

test('an already-finished frame is never rewritten', () => {
  const state = setSessionFramesState(baseState([]), 's1', [msg('f1', 'complete', NOW - 900_000)], null);
  assert.equal(state.framesBySessionID.s1[0].content.status, 'complete');
  const other = setSessionFramesState(baseState([]), 's1', [msg('f1', 'error', NOW - 900_000)], null);
  assert.equal(other.framesBySessionID.s1[0].content.status, 'error', 'non-streaming statuses pass through');
});

test('the merge path repairs too (reconnect resync lands through merge)', () => {
  const state = mergeSessionFrameWindowState(baseState([]), 's1', [msg('f1', 'streaming', NOW - 600_000)], null);
  assert.equal(state.framesBySessionID.s1[0].content.status, 'complete',
    'merge is the reconnect path — it must repair on read as well');
});

test('aeordb microsecond stamps age correctly (values > 1e14 are ms-scaled)', () => {
  const staleMicros = (NOW - 600_000) * 1000;   // aeordb clock: microseconds
  const state = setSessionFramesState(baseState([]), 's1', [msg('f1', 'streaming', staleMicros)], null);
  assert.equal(state.framesBySessionID.s1[0].content.status, 'complete',
    'a 10-minute-old microsecond stamp is a strand, not a fresh stream');
});
