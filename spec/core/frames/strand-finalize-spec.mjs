'use strict';

// Stranded-streaming finalize-on-load (server half of the data repair,
// mission 2026-12-10): an agent that dies mid-turn leaves its AgentMessage at
// content.status 'streaming' forever — the finalize event never lands. The
// client already normalizes on read (session-state-utils repairStrandedStreams,
// pushed 07c4afcc); the STORED truth must stop lying too, because
// agent-route/targeting.mjs:93 treats the streaming->non-streaming transition
// as THE finalize detector and :78 routes around streaming frames.
//
// Repair = the acknowledge-frame seam exactly: a silent, system-authored
// engine merge, once per entry hydration, never allowed to fail entry load.

import test from 'node:test';
import assert from 'node:assert/strict';

const NOW = 1_800_000_000_000;

function strandedFrame(id, status, updatedAt, extra = {}) {
  return {
    id, type: 'AgentMessage', sessionID: 's1',
    content: { status, text: 'reply body' },
    updatedAt, createdAt: updatedAt,
    hidden: false, deleted: false, ...extra,
  };
}

function createEntry(frames) {
  const stored = new Map(frames.map((frame) => [ frame.id, { ...frame } ]));
  const merges = [];
  return {
    merges,
    stored,
    frameEngine: {
      toArray: () => [ ...stored.values() ],
      merge: (frames, options) => {
        for (const frame of frames)
          stored.set(frame.id, { ...(stored.get(frame.id) || {}), ...frame });
        merges.push({ frames, options });
      },
    },
  };
}

test('a STALE streaming AgentMessage finalizes to complete (silent, system, whole content)', async () => {
  const { finalizeStrandedStreamingFrames } =
    await import('../../../src/core/frames/strand-finalize.mjs');
  const entry = createEntry([ strandedFrame('f1', 'streaming', NOW - 600_000) ]);

  const count = await finalizeStrandedStreamingFrames(entry, { now: NOW });

  assert.equal(count, 1, 'one strand healed');
  assert.equal(entry.stored.get('f1').content.status, 'complete',
    'the stored truth stops lying');
  assert.equal(entry.stored.get('f1').content.text, 'reply body',
    'content travels whole (the partial-content trap question-frame-patch documents)');
  const call = entry.merges[0];
  assert.equal(call.options.silent, true, 'a repair is never a routed turn');
  assert.equal(call.options.authorType, 'system');
  assert.equal(typeof call.options.authorID, 'string');
  assert.ok(call.options.authorID.length > 0);
});

test('a FRESH streaming frame is a live turn and is never touched', async () => {
  const { finalizeStrandedStreamingFrames } =
    await import('../../../src/core/frames/strand-finalize.mjs');
  const entry = createEntry([ strandedFrame('f1', 'streaming', NOW - 5_000) ]);

  assert.equal(await finalizeStrandedStreamingFrames(entry, { now: NOW }), 0);
  assert.equal(entry.stored.get('f1').content.status, 'streaming');
  assert.equal(entry.merges.length, 0, 'no merge for a live stream');
});

test('HIDDEN streaming frames belong to boot recovery, never this repair', async () => {
  const { finalizeStrandedStreamingFrames } =
    await import('../../../src/core/frames/strand-finalize.mjs');
  const entry = createEntry([
    strandedFrame('f1', 'streaming', NOW - 600_000, { hidden: true }),
  ]);

  assert.equal(await finalizeStrandedStreamingFrames(entry, { now: NOW }), 0,
    'recoverStaleRuntimeFrames owns hidden strands (its detector requires hidden===true) — grabbing them steals its ceremony and turn re-drive');
  assert.equal(entry.merges.length, 0);
});

test('finished frames and other types pass through untouched', async () => {
  const { finalizeStrandedStreamingFrames } =
    await import('../../../src/core/frames/strand-finalize.mjs');
  const entry = createEntry([
    strandedFrame('f1', 'complete', NOW - 900_000),
    strandedFrame('f2', 'error', NOW - 900_000),
    strandedFrame('f3', 'streaming', NOW - 900_000, { type: 'UserMessage' }),
  ]);

  assert.equal(await finalizeStrandedStreamingFrames(entry, { now: NOW }), 0);
  assert.equal(entry.merges.length, 0);
});

test('aeordb microsecond stamps age correctly (values > 1e14 are ms-scaled)', async () => {
  const { finalizeStrandedStreamingFrames } =
    await import('../../../src/core/frames/strand-finalize.mjs');
  const entry = createEntry([ strandedFrame('f1', 'streaming', (NOW - 600_000) * 1000) ]);

  assert.equal(await finalizeStrandedStreamingFrames(entry, { now: NOW }), 1);
  assert.equal(entry.stored.get('f1').content.status, 'complete');
});

test('unstamped frames are never guessed at', async () => {
  const { finalizeStrandedStreamingFrames } =
    await import('../../../src/core/frames/strand-finalize.mjs');
  const entry = createEntry([ strandedFrame('f1', 'streaming', 0) ]);

  assert.equal(await finalizeStrandedStreamingFrames(entry, { now: NOW }), 0);
  assert.equal(entry.merges.length, 0);
});

test('scans once per entry hydration — repeat calls do not rescan or re-merge', async () => {
  const { finalizeStrandedStreamingFrames } =
    await import('../../../src/core/frames/strand-finalize.mjs');
  const entry = createEntry([ strandedFrame('f1', 'streaming', NOW - 600_000) ]);

  assert.equal(await finalizeStrandedStreamingFrames(entry, { now: NOW }), 1);
  assert.equal(await finalizeStrandedStreamingFrames(entry, { now: NOW }), 0,
    'second call is gated by the per-entry flag');
  assert.equal(entry.merges.length, 1, 'exactly one merge across both calls');
});

test('a missing engine or a throwing engine never fails the caller (cosmetic doctrine)', async () => {
  const { finalizeStrandedStreamingFrames } =
    await import('../../../src/core/frames/strand-finalize.mjs');
  assert.equal(await finalizeStrandedStreamingFrames(null, { now: NOW }), 0);
  assert.equal(await finalizeStrandedStreamingFrames({}, { now: NOW }), 0);

  const entry = {
    frameEngine: {
      toArray() { throw new Error('engine exploded'); },
      merge() { throw new Error('merge exploded'); },
    },
  };
  assert.equal(await finalizeStrandedStreamingFrames(entry, { now: NOW }), 0,
    'never throws — an entry load must not die over a data repair');
});
