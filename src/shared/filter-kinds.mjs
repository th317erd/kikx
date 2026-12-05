'use strict';

// Filter kinds — the five-kinds model from docs/plans/filter-system.md §3.
//
//   type   (facets)  — category rows over the set of served message types;
//                      "hide all others" is implicit in inclusion.
//   read   (widen)   — include acknowledged items in the Inbox feed; backed
//                      by `acknowledged_at`, NEVER by `hidden`.
//   hidden (widen)   — include soft-deleted items (session/grid instance).
//   scope  (value)   — `all` or one session UUID.
//   query  (text)    — `q`, cleared on jumps under the toast contract (§9).
//
// Bridge note (single taxonomy, no drift): the facet and widen key LISTS are
// imported from the shared frame-window-filters rows — the one row list in
// the codebase. `inbox` and `read` join FRAME_FILTER_ROWS with the S2 wire
// work; until then this module extends the imported lists explicitly so the
// keys exist for S1's write contract without a second taxonomy forming.
//
// Write contract (§5): systems write through applyFilterDelta (minimal,
// declared cascades only); user gestures keep select semantics via
// soloFacets / masterFacets / setFacet. Every function returns a NEW bag —
// no in-place mutation (a deep-compare spec guards shared-reference writes).

import {
  FRAME_FILTER_CATEGORY_KEYS,
  FRAME_FILTER_GATE_KEYS,
} from './frame-window-filters.mjs';

export const EXTRA_FACET_KEYS = Object.freeze([ 'inbox' ]);
export const EXTRA_WIDEN_KEYS = Object.freeze([ 'read' ]);

export const TYPE_FACET_KEYS = Object.freeze([
  ...FRAME_FILTER_CATEGORY_KEYS,
  ...EXTRA_FACET_KEYS,
]);
// `read`/`subsessions` now live in FRAME_FILTER_ROWS themselves (joined at
// S3's wire work, the bridge the EXTRA note promised) — dedupe so GATE_KEYS
// growing cannot double a key in this list.
export const WIDEN_KEYS = Object.freeze([
  ...new Set([ ...FRAME_FILTER_GATE_KEYS, ...EXTRA_WIDEN_KEYS ]),
]);

export const SCOPE_KEY = 'scope';
export const QUERY_KEY = 'q';
export const SCOPE_ALL = 'all';

// Declared on-cascades (§5.2): fired ONLY on an off->on transition of the
// source key; the on->off direction never touches the target (no off-cascade).
export const CASCADE_ON = Object.freeze({
  inbox: Object.freeze([ 'question' ]),
});

const KNOWN_KEYS = new Set([ ...TYPE_FACET_KEYS, ...WIDEN_KEYS, SCOPE_KEY, QUERY_KEY ]);

export function defaultFilterBag() {
  const bag = {};
  for (const key of TYPE_FACET_KEYS) bag[key] = true;
  for (const key of WIDEN_KEYS) bag[key] = false;
  bag[SCOPE_KEY] = SCOPE_ALL;
  bag[QUERY_KEY] = '';
  return bag;
}

// Absent keys fall back to their defaults (mirrors the wire: "no params" =
// the default view); present keys are coerced; unknown keys are dropped.
export function normalizeFilterBag(bag) {
  const source = bag && typeof bag === 'object' ? bag : {};
  const next = defaultFilterBag();
  for (const key of TYPE_FACET_KEYS) {
    if (key in source) next[key] = source[key] === true;
  }
  for (const key of WIDEN_KEYS) {
    if (key in source) next[key] = source[key] === true;
  }
  if (SCOPE_KEY in source) {
    const scope = source[SCOPE_KEY];
    next[SCOPE_KEY] = typeof scope === 'string' && scope.trim() !== '' ? scope : SCOPE_ALL;
  }
  if (QUERY_KEY in source) {
    next[QUERY_KEY] = typeof source[QUERY_KEY] === 'string' ? source[QUERY_KEY] : '';
  }
  return next;
}

function applyOnCascades(next, transitionedKeys) {
  for (const key of transitionedKeys) {
    for (const target of CASCADE_ON[key] || []) next[target] = true;
  }
}

// Single facet primitive: set one row, firing its declared on-cascade when
// (and only when) the row transitions off -> on. The execution-order rule
// (§5.3) means callers that need "solo" turn everything off first and THEN
// call this — the cascade then rides the toggle-on, no special case.
export function setFacet(bag, key, on) {
  const next = normalizeFilterBag(bag);
  if (!TYPE_FACET_KEYS.includes(key)) return next;
  const was = next[key];
  next[key] = on === true;
  if (next[key] && !was) applyOnCascades(next, [ key ]);
  return next;
}

// The systems' writer (§5.1): applies ONLY the listed keys, coerces them,
// runs declared on-cascades for off->on facet transitions, and touches
// nothing else — unknown patch keys are ignored rather than smuggled in.
export function applyFilterDelta(bag, patch) {
  const next = normalizeFilterBag(bag);
  const source = patch && typeof patch === 'object' ? patch : {};
  const transitioned = [];
  for (const [ key, value ] of Object.entries(source)) {
    if (!KNOWN_KEYS.has(key)) continue;
    if (TYPE_FACET_KEYS.includes(key)) {
      const was = next[key];
      next[key] = value === true;
      if (next[key] && !was) transitioned.push(key);
    } else if (WIDEN_KEYS.includes(key)) {
      next[key] = value === true;
    } else if (key === SCOPE_KEY) {
      next[SCOPE_KEY] = typeof value === 'string' && value.trim() !== '' ? value : SCOPE_ALL;
    } else {
      next[QUERY_KEY] = typeof value === 'string' ? value : '';
    }
  }
  applyOnCascades(next, transitioned);
  return next;
}

// Spec 22 (§13): a navigation JUMP clears `type` → the destination's default
// set and clears `q` (§9), and writes NOTHING else — every other unlisted key
// (widen gates, scope, surface flags) comes through byte-identical. The
// destination may supply its own default set (an Inbox-surface jump lands on
// the Inbox defaults, not the neutral ones).
export function jumpFilterDelta(bag, destinationDefaults = defaultFilterBag()) {
  const next = normalizeFilterBag(bag);
  const destination = normalizeFilterBag(destinationDefaults);
  for (const key of TYPE_FACET_KEYS)
    next[key] = destination[key];
  next[QUERY_KEY] = '';
  return next;
}

// Ctrl-solo (owner ruling): turn EVERY facet off first (the off direction
// never cascades), then toggle the target on — its on-cascade fires during
// that toggle, so solo(inbox) naturally lands on {inbox, question}.
export function soloFacets(bag, key) {
  const next = normalizeFilterBag(bag);
  if (!TYPE_FACET_KEYS.includes(key)) return next;
  for (const facet of TYPE_FACET_KEYS) next[facet] = false;
  setFacetInto(next, key);
  return next;
}

function setFacetInto(next, key) {
  next[key] = true;
  for (const target of CASCADE_ON[key] || []) next[target] = true;
}

// The pinned master row (§5.4): governs CATEGORIES only — widen instances,
// scope, and q are never touched, in either direction.
export function masterFacets(bag, on) {
  const next = normalizeFilterBag(bag);
  for (const facet of TYPE_FACET_KEYS) next[facet] = on === true;
  return next;
}

// Surface applicability (§5.5): which keys a given surface sends and signs.
// Wire + signature consumers use this; off-surface keys stay in the bag.
export function surfaceApplicableKeys(surface) {
  const descriptor = surface && typeof surface === 'object' ? surface : {};
  const facets = Array.isArray(descriptor.rows) && descriptor.rows.length > 0
    ? descriptor.rows.filter((key) => TYPE_FACET_KEYS.includes(key))
    : [ ...TYPE_FACET_KEYS ];
  const widen = Array.isArray(descriptor.widen) ? descriptor.widen.filter((key) => WIDEN_KEYS.includes(key)) : [];
  return { facets, widen, scope: true, query: true };
}
