'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyInboxPreset,
  noteSearchCleared,
  undoInboxPreset,
} from '../../src/client/lib/filter-presets.mjs';
import { defaultFrameFilters } from '../../src/client/lib/frame-filters.mjs';

// S5 (filter-system §9/§7 + seeds 10, 26): the preset executor and its two
// toast triggers. The toast helper is INJECTED (vendor showToast, loaded
// lazily in the browser) so units prove the contract without DOM:
//   - the Inbox preset writes the exact declared end-state (§7 full-reset:
//     type members ON — question + the Inbox facet — every OTHER filter
//     disabled, include-subsessions ON, q cleared, scope untouched) and
//     raises ONE Undo toast;
//   - Undo restores the prior bag byte-identical and raises NO further
//     toast (no loop);
//   - a search clear raises a Restore toast only when a term actually died.

function spyToast() {
  const calls = [];
  return {
    calls,
    showToast(message, options) {
      calls.push({ message, options });
      return () => {};
    },
  };
}

function noisyBag() {
  return {
    ...defaultFrameFilters(),
    agent: false,
    read: true,
    deleted: true,
    subsessions: false,
    scope: 'sess-9',
    q: 'deploy',
    filterSurface: null,
  };
}

test('26. the Inbox preset lands the exact declared end-state (scope untouched)', () => {
  const { calls, showToast } = spyToast();
  const before = noisyBag();
  const { next } = applyInboxPreset(before, { showToast });

  assert.deepEqual(next, {
    ...defaultFrameFilters(),
    // ON: the type members (question + the Inbox facet ⇔ wire
    // type=[end-turn, progress, question]) and the subsessions gate the
    // preset declares (§7):
    question: true,
    inbox: true,
    subsessions: true,
    // DISABLED: every other filter (owner: "every other filter is reset"):
    user: false,
    agent: false,
    session: false,
    tools: false,
    commands: false,
    compaction: false,
    read: false,
    deleted: false,
    // declared keys the preset does NOT own stay byte-identical:
    scope: 'sess-9',
    // q cleared, surface set:
    q: '',
    filterSurface: 'inbox',
  }, 'exact §7 end-state');
  assert.equal(calls.length, 1, 'exactly one toast');
  assert.equal(calls[0].options.actionLabel, 'Undo');
  assert.notEqual(next, before, 'returns a new bag (no in-place mutation)');
});

test('Undo restores the prior bag byte-identical and never toasts again', () => {
  const { calls, showToast } = spyToast();
  const before = noisyBag();
  const applied = applyInboxPreset(before, { showToast });
  assert.equal(calls.length, 1);

  const restored = undoInboxPreset(applied.next, applied.snapshot);
  assert.deepEqual(restored, before, 'byte-identical restore incl q, scope and filterSurface');
  assert.equal(calls.length, 1, 'Undo raises no further toast (no loop)');
});

test('10. search-clear raises a Restore toast only when a term actually died', () => {
  const { calls, showToast } = spyToast();
  const reapplications = [];

  // A transition cleared a live term → Restore offered; firing it re-applies
  // the exact term through the minimal-delta writer (no toast of its own).
  noteSearchCleared(
    { ...defaultFrameFilters(), q: 'deploy' },
    defaultFrameFilters(),
    { showToast, applyDelta: (patch) => reapplications.push(patch) },
  );
  assert.equal(calls.length, 1, 'toast raised');
  assert.equal(calls[0].options.actionLabel, 'Restore');
  calls[0].options.onAction();
  assert.deepEqual(reapplications, [ { q: 'deploy' } ], 'Restore re-applies the exact term');
  assert.equal(calls.length, 1, 'Restore itself raises no toast (no loop)');

  // Nothing died → silence.
  noteSearchCleared(defaultFrameFilters(), defaultFrameFilters(), { showToast, applyDelta: () => {} });
  assert.equal(calls.length, 1, 'no toast when q was already empty');
});
