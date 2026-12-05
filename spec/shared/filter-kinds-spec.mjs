'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  TYPE_FACET_KEYS,
  WIDEN_KEYS,
  applyFilterDelta,
  defaultFilterBag,
  masterFacets,
  setFacet,
  soloFacets,
} from '../../src/shared/filter-kinds.mjs';

// docs/plans/filter-system.md §13, seeds 1-6 (S1 slice). The five-kinds model
// lives here: facets are category rows over the `type` set, widen instances
// are independent, scope/q are value keys, and every write is minimal.

function seededBag() {
  return { ...defaultFilterBag(), scope: 'sess-1', q: 'deploy', deleted: true, tools: false };
}

test('1. delta minimality: a preset changes only listed keys + cascade closure (deep-compare)', () => {
  const bag = seededBag();
  const next = applyFilterDelta(bag, { question: false });
  // Deep-compare the WHOLE bag: a shallow/partial check would pass shared
  // references mutated in place — this catches that class.
  assert.deepEqual(next, { ...bag, question: false });
  assert.notEqual(next, bag, 'delta returns a new bag (no in-place mutation)');

  const inboxPreset = applyFilterDelta(bag, { inbox: true, q: '' });
  assert.deepEqual(inboxPreset, { ...bag, inbox: true, question: true, q: '' });
});

test('2. cascade on: inbox off -> on forces question on', () => {
  const off = applyFilterDelta(defaultFilterBag(), { inbox: false, question: false });
  assert.equal(off.inbox, false);
  const on = applyFilterDelta(off, { inbox: true });
  assert.equal(on.inbox, true);
  assert.equal(on.question, true, 'declared on-cascade fires on the off->on transition');
});

test('3. cascade off: inbox on -> off never touches question (byte-identical otherwise)', () => {
  const bag = { ...seededBag(), inbox: true, question: false };
  const next = applyFilterDelta(bag, { inbox: false });
  assert.deepEqual(next, { ...bag, inbox: false });
  assert.equal(next.question, false, 'no off-cascade — question stays exactly where it was');
});

test('4. scan state: inbox=on / question=off is reachable via the question toggle and stays put', () => {
  const bag = defaultFilterBag();
  assert.equal(bag.inbox, true);
  const scan = setFacet(bag, 'question', false);
  assert.equal(scan.question, false);
  assert.equal(scan.inbox, true, 'turning question off never disturbs inbox');
  const again = applyFilterDelta(scan, {});
  assert.deepEqual(again, scan, 'normalize keeps the reachable state stable');
  // Served-set transport for this bag = spec 8 (S2); this seed pins the state.
});

test('5. solo order: all-off FIRST, then toggle on (cascade rides the toggle)', () => {
  const onlyInbox = soloFacets(seededBag(), 'inbox');
  const facetPart = TYPE_FACET_KEYS.reduce((acc, key) => ({ ...acc, [key]: onlyInbox[key] }), {});
  assert.deepEqual(facetPart, {
    ...Object.fromEntries(TYPE_FACET_KEYS.map((key) => [ key, key === 'inbox' || key === 'question' ])),
  }, 'solo(inbox) = {inbox, question} only — the on-cascade fires during the toggle-on');
  assert.equal(onlyInbox.scope, 'sess-1');
  assert.equal(onlyInbox.q, 'deploy');
  assert.equal(onlyInbox.deleted, true);

  const onlyQuestion = soloFacets(seededBag(), 'question');
  assert.equal(onlyQuestion.question, true);
  assert.equal(onlyQuestion.inbox, false, 'solo(question) leaves inbox off — no cascade from question');
  TYPE_FACET_KEYS.forEach((key) => {
    if (key !== 'question') assert.equal(onlyQuestion[key], false, `${key} off after solo`);
  });
});

test('6. master row governs categories only — never widen, scope, or q', () => {
  const bag = seededBag();
  const allOff = masterFacets(bag, false);
  TYPE_FACET_KEYS.forEach((key) => assert.equal(allOff[key], false, `${key} off`));
  WIDEN_KEYS.forEach((key) => assert.equal(allOff[key], bag[key], `${key} untouched`));
  assert.equal(allOff.scope, bag.scope);
  assert.equal(allOff.q, bag.q);

  const allOn = masterFacets(allOff, true);
  TYPE_FACET_KEYS.forEach((key) => assert.equal(allOn[key], true, `${key} on`));
  WIDEN_KEYS.forEach((key) => assert.equal(allOn[key], bag[key], `${key} still untouched`));
  assert.equal(allOn.scope, bag.scope);
  assert.equal(allOn.q, bag.q);
});
