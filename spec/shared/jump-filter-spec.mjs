'use strict';

// Spec 22 (filter-system §13): a jump clears `type` → the destination's
// default set, clears `q` (§9 toast contract lives beside it), and leaves
// every other unlisted key byte-identical — deep-compared, not member-wise.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  TYPE_FACET_KEYS,
  WIDEN_KEYS,
  defaultFilterBag,
  jumpFilterDelta,
} from '../../src/shared/filter-kinds.mjs';

test('22. a jump clears type → destination defaults and q; everything else byte-identical', () => {
  const seeded = {
    ...defaultFilterBag(),
    // Non-default facets the user narrowed before jumping.
    question: false,
    tools: false,
    inbox: false,
    // Widen/gates a jump must never touch.
    deleted: true,
    read: true,
    subsessions: true,
    // Navigation owns scope on its own transition — the jump leaves it alone.
    scope: 'ses_origin',
    q: 'deploy',
  };

  const jumped = jumpFilterDelta(seeded);

  const destination = defaultFilterBag();
  for (const key of TYPE_FACET_KEYS)
    assert.equal(jumped[key], destination[key], `${key} returns to the destination default`);
  assert.equal(jumped.q, '', 'jumps clear q (§9)');

  const stripType = (bag) => Object.fromEntries(
    Object.entries(bag).filter(([ key ]) => !TYPE_FACET_KEYS.includes(key) && key !== 'q'),
  );
  assert.deepEqual(stripType(jumped), stripType(seeded),
    'every other unlisted key is byte-identical (deep-compare)');
  for (const key of WIDEN_KEYS)
    assert.equal(jumped[key], seeded[key], `${key} (widen) untouched`);
  assert.equal(jumped.scope, seeded.scope, 'scope untouched by the jump write itself');
});

test('22. an explicit destination supplies its own default set', () => {
  const destination = { ...defaultFilterBag(), question: true, tools: false };
  const jumped = jumpFilterDelta({ ...defaultFilterBag(), tools: true, q: 'x' }, destination);
  assert.equal(jumped.tools, false, "the destination's default wins");
  assert.equal(jumped.question, true);
});
