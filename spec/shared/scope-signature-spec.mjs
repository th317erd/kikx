'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  defaultFrameFilters,
  frameFilterSearchParams,
  frameFiltersSignature,
  normalizeFrameFilters,
} from '../../src/client/lib/frame-filters.mjs';

// Spec 7 (filter-system.md §13): scope is a first-class value key —
// changing it refetches exactly like a checkbox does, while identical
// state re-renders must not. Wire: `s` rides only when it differs from the
// default (`all`), keeping "no params" meaning "the default view".

test('7a. scope defaults to all and normalizes', () => {
  assert.equal(normalizeFrameFilters(defaultFrameFilters()).scope, 'all');
  assert.equal(normalizeFrameFilters({ scope: '  ' }).scope, 'all');
  assert.equal(normalizeFrameFilters({ scope: 'sess-abc' }).scope, 'sess-abc');
});

test('7b. changing scope changes the signature (refetch), same state does not', () => {
  const filters = defaultFrameFilters();
  const one = frameFiltersSignature(filters, 'q');
  const same = frameFiltersSignature({ ...defaultFrameFilters() }, 'q');
  const scoped = frameFiltersSignature({ ...defaultFrameFilters(), scope: 'sess-abc' }, 'q');
  assert.equal(one, same, 'identical state across re-renders is stable');
  assert.notEqual(one, scoped, 'a scope change must refetch');
});

test('7c. wire: s rides only when non-default', () => {
  assert.equal(frameFilterSearchParams(defaultFrameFilters(), '').get('s'), null);
  const params = frameFilterSearchParams({ ...defaultFrameFilters(), scope: 'sess-abc' }, '');
  assert.equal(params.get('s'), 'sess-abc');
  // Other defaults still emit nothing — deltas stay sparse.
  assert.equal([ ...params.keys() ].filter((key) => key.startsWith('f_')).length, 0);
});
