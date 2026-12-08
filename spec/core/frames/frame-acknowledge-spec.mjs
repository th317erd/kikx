'use strict';

// S8b-1 (filter-system §1 line 23-27, spec 21's frame half): an Update frame
// (AgentProgress / end-turn) is acknowledged by ONE action — Acknowledge or
// Respond — which stamps `acknowledged_at`. Absent otherwise; rendering never
// stamps it; never stored as hidden (the session always shows the message).
// The merge is silent: acknowledging is a record update, not a routed turn.

import test from 'node:test';
import assert from 'node:assert/strict';

const NOW = 1_700_000_000_000;

function createRuntime(framesBySession = {}) {
  const stored = new Map();
  for (const [ sessionID, frames ] of Object.entries(framesBySession)) {
    for (const frame of frames)
      stored.set(`${sessionID}:${frame.id}`, frame);
  }
  return {
    merges: [],
    async ensureSessionEntry(sessionID) {
      return {
        frameEngine: {
          get: (frameID) => stored.get(`${sessionID}:${frameID}`) || null,
          merge: (frames, options) => {
            for (const frame of frames) {
              const key = `${sessionID}:${frame.id}`;
              stored.set(key, { ...(stored.get(key) || {}), ...frame });
            }
            this.merges.push({ sessionID, frames, options });
          },
        },
      };
    },
    stored,
  };
}

const UPDATE = {
  id: 'f_update',
  type: 'AgentProgress',
  sessionID: 'ses_1',
  hidden: false,
  deleted: false,
  content: { text: 'Still working…' },
};

test('S8b: acknowledging an Update stamps read_at (absent until then) + mirror', async () => {
  const { acknowledgeFrame } =
    await import('../../../src/core/frames/frame-acknowledge.mjs');
  const runtime = createRuntime({ ses_1: [ { ...UPDATE } ] });

  const before = runtime.stored.get('ses_1:f_update');
  assert.equal(before.read_at, undefined, 'absent until an action');

  const ok = await acknowledgeFrame({ frameRuntime: runtime }, 'ses_1', 'f_update', { now: NOW });
  assert.equal(ok, true, 'the frame was patched');

  const after = runtime.stored.get('ses_1:f_update');
  assert.equal(after.read_at, NOW, 'read_at appears at the action moment (Slice B)');
  assert.equal(after.acknowledged_at, NOW, 'the deprecated mirror rides along for pre-rename readers');
  assert.equal(after.hidden, false, 'never stored as hidden — the session always shows the message');
  assert.equal(after.content.text, 'Still working…', 'untouched content survives the merge');
});

test('S8b: a later qualifying action advances the timestamp', async () => {
  const { acknowledgeFrame } =
    await import('../../../src/core/frames/frame-acknowledge.mjs');
  const runtime = createRuntime({ ses_1: [ { ...UPDATE } ] });

  await acknowledgeFrame({ frameRuntime: runtime }, 'ses_1', 'f_update', { now: NOW });
  await acknowledgeFrame({ frameRuntime: runtime }, 'ses_1', 'f_update', { now: NOW + 60_000 });

  const frame = runtime.stored.get('ses_1:f_update');
  assert.equal(frame.read_at, NOW + 60_000, 'advances on the later action');
});

test('S8b: a missing frame is a no-op, never a throw', async () => {
  const { acknowledgeFrame } =
    await import('../../../src/core/frames/frame-acknowledge.mjs');
  const runtime = createRuntime({ ses_1: [] });

  const ok = await acknowledgeFrame({ frameRuntime: runtime }, 'ses_1', 'nope', { now: NOW });
  assert.equal(ok, false, 'nothing to acknowledge');
});
