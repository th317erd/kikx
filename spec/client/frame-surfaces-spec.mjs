'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SURFACE_DESCRIPTORS,
  activeSurfaceDescriptor,
} from '../../src/client/lib/frame-surfaces.mjs';
import {
  defaultFrameFilters,
  frameFilterSearchParams,
  frameFiltersSignature,
} from '../../src/client/lib/frame-filters.mjs';

// Spec 9 (filter-system §13): popup rows per surface, from ONE descriptor
// table — the generalization of the proven grid precedent (no session =
// Hidden only). Spec 20: off-surface keys are neither wire-sent nor
// signature-included, and the bag RETAINS them.

test('9. per-surface rows and gates (session 8+Hidden; inbox 2 rows + both widen rows; grid Hidden only)', () => {
  const session = activeSurfaceDescriptor({ sessionID: 'sess-1' });
  assert.equal(session.id, 'session');
  assert.equal(session.rows.length, 8, 'all eight facet rows');
  assert.deepEqual(session.widen, [ 'deleted' ], 'session offers only Hidden');

  const inbox = activeSurfaceDescriptor({ sessionID: 'sess-1', filterSurface: 'inbox' });
  assert.equal(inbox.id, 'inbox');
  assert.deepEqual(inbox.rows, [ 'question', 'inbox' ]);
  assert.deepEqual(inbox.widen, [ 'read', 'subsessions' ], 'Hidden/Read + Include sub-sessions');

  const grid = activeSurfaceDescriptor({ sessionID: null });
  assert.equal(grid.id, 'grid');
  assert.equal(grid.rows.length, 0, 'grid has no frame categories');
  assert.deepEqual(grid.widen, [ 'deleted' ], 'the existing grid precedent, now asserted');

  assert.deepEqual(SURFACE_DESCRIPTORS.grid.rows, [], 'the descriptor table itself is the single source');
});

test('20. off-surface keys: not wire-sent, not signature-included, retained in the bag', () => {
  const bag = {
    ...defaultFrameFilters(),
    read: true,
    subsessions: true,
    scope: 'sess-1',
  };

  // Session surface offers neither widen row beyond Hidden…
  const session = activeSurfaceDescriptor({ sessionID: 'sess-1' });
  const sessionParams = frameFilterSearchParams(bag, '', session);
  assert.equal(sessionParams.get('f_read'), null, 'f_read never rides a session request');
  assert.equal(sessionParams.get('f_subsessions'), null, 'f_subsessions never rides a session request');
  assert.equal(sessionParams.get('s'), 'sess-1', 'scope still rides');

  const sessionSig = frameFiltersSignature(bag, '', session);
  assert.equal(sessionSig.includes('read:'), false, 'off-surface keys never enter the signature');
  assert.equal(sessionSig.includes('subsessions:'), false);
  assert.equal(sessionSig.includes('s:sess-1'), true, 'scope and q stay in every signature');

  // …but the bag keeps them byte-identical (retained, §5.5).
  assert.deepEqual(bag, {
    ...defaultFrameFilters(),
    read: true,
    subsessions: true,
    scope: 'sess-1',
  }, 'nothing is stripped from the bag');

  // Inbox surface DOES send its own widen rows.
  const inbox = activeSurfaceDescriptor({ sessionID: 'sess-1', filterSurface: 'inbox' });
  const inboxParams = frameFilterSearchParams(bag, '', inbox);
  assert.equal(inboxParams.get('f_read'), '1');
  assert.equal(inboxParams.get('f_subsessions'), '1');

  // Default call shape (no surface) keeps the legacy all-keys behavior.
  const legacy = frameFilterSearchParams(bag, '');
  assert.equal(legacy.get('f_read'), '1');
});
