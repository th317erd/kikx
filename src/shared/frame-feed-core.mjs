'use strict';

// Global frame-feed core (filter-system.md §10.1 wire table + §13 specs
// 8 and 23). Pure semantics over plain rows {path, body, updated_at}:
// drivers may push filtering/ordering down as an optimization, never as a
// different answer. "Chunks slice AFTER filtering" is the contract: limit
// and cursors count MATCHES, not raw rows.
//
// Status vocabulary lands with S8 (§6 status seam): the param parses and
// plumbs now; matching an item's status needs the update state machine
// that does not exist yet. Question open-semantics plug in at the same
// seam. Until then a present `statuses` list admits everything — deliberately
// documented as plumbing, not behavior.

import {
  countFilterMatches,
  frameMatchesWindowFilters,
  normalizeWindowFilters,
} from './frame-window-filters.mjs';

const FEED_DEFAULT_LIMIT = 100;

// `/kikx/sessions/<uuid>/interactions/...` -> <uuid>
export function sessionIDFromPath(path) {
  const parts = String(path || '').split('/');
  return parts[3] || '';
}

// `<order>-<Type>-<id>.json` -> <Type> (path-level classification, before
// any body hydration — the same rejection the session window does).
export function frameTypeFromPath(path) {
  const name = String(path || '').split('/').pop() || '';
  const match = /^\d+-([A-Za-z][A-Za-z0-9]*)-/.exec(name);
  return match ? match[1] : '';
}

function csvParam(params, key) {
  const raw = params.get(key);
  if (typeof raw !== 'string' || raw.trim() === '')
    return null;
  const list = raw.split(',').map((part) => part.trim()).filter((part) => part !== '');
  return list.length > 0 ? list : null;
}

function optionalOrder(params, key) {
  const raw = params.get(key);
  if (typeof raw !== 'string' || raw.trim() === '')
    return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

// The wire table from §10.1. Absent `type` = ALL types (owner rule); absent
// `status` = no status constraint; `before`/`after` are updated_at keyset
// cursors on THIS route (route-scoped value space, documented in §10.1);
// `start` plumbs through as an anchor resolved upstream (S4 owns frame-ID
// resolution). Facets ride the session doorway's `f_*` encoding into the
// same bag — one query core, two encodings.
export function parseFeedParams(params) {
  const search = params instanceof URLSearchParams ? params : new URLSearchParams(String(params || ''));
  const deltas = {};
  for (const [ key, value ] of search.entries()) {
    if (!key.startsWith('f_'))
      continue;
    const facet = key.slice(2);
    deltas[facet] = value === '1';
  }

  return {
    scope: search.get('s')?.trim() || 'all',
    types: csvParam(search, 'type'),
    statuses: csvParam(search, 'status'),
    query: search.get('q')?.trim() || '',
    filters: normalizeWindowFilters(deltas),
    before: optionalOrder(search, 'before'),
    after: optionalOrder(search, 'after'),
    startAt: optionalOrder(search, 'startAt'),
    limit: (() => {
      const value = Number(search.get('limit'));
      return Number.isFinite(value) && value > 0 ? Math.min(Math.floor(value), 1000) : FEED_DEFAULT_LIMIT;
    })(),
  };
}

function admitsSession(row, options) {
  const sessionID = sessionIDFromPath(row.path);
  if (options.allowedSessionIDs instanceof Set && !options.allowedSessionIDs.has(sessionID))
    return false;
  if (typeof options.scope === 'string' && options.scope !== 'all' && sessionID !== options.scope)
    return false;
  return true;
}

function admitsType(row, options) {
  if (options.types == null)
    return true;
  const type = frameTypeFromPath(row.path) || row.body?.type || '';
  return options.types.includes(type);
}

// The `read` widen gate (filter-system §3): read items leave the
// DEFAULT Inbox feed and return only when f_read=1 is on. This lives in the
// FEED's own admission — never in frameMatchesWindowFilters, because that
// predicate also gates the session transcript, where messages always show
// (read state governs Inbox-feed inclusion only). Updates stamp top-level
// `read_at` (Slice B rename; the deprecated `acknowledged_at` mirror keeps
// pre-rename frames admitting identically — checked as a fallback);
// Question frames carry the question's timestamp inside
// content (copied there by question-frame-patch on answer).
// Owner rule 7 (Slice C, 2026-12-08): a read item LINGERS in the default
// Inbox feed for the viewing deadline, then drops from the FILTERED view only
// (session transcripts always show; f_read=1 always widens). Delayed by
// clock, never by an immediate refetch on click.
export const READ_VIEW_DEADLINE_MS = 60_000;

function rowReadStamp(row) {
  const body = row?.body;
  if (!body || typeof body !== 'object')
    return 0;
  const stamp = body.read_at ?? body.acknowledged_at;
  if (stamp != null && stamp !== 0)
    return Number(stamp) || 0;
  const question = body.content?.question;
  return Number(question?.acknowledgedAt) || 0;
}

function rowAcknowledged(row) {
  return rowReadStamp(row) > 0;
}

function admitsAcknowledged(row, options) {
  if (options.filters?.read === true)
    return true;
  const stamp = rowReadStamp(row);
  if (stamp <= 0)
    return true;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  return stamp + READ_VIEW_DEADLINE_MS > now;
}

export function selectFrameFeedPage(rows, options = {}) {
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? options.limit : FEED_DEFAULT_LIMIT;
  const list = Array.isArray(rows) ? rows : [];

  const matches = [];
  for (const row of list) {
    if (!admitsSession(row, options) || !admitsType(row, options))
      continue;
    if (!admitsAcknowledged(row, options))
      continue;
    if (options.before != null && !(row.updated_at < options.before))
      continue;
    if (options.after != null && !(row.updated_at > options.after))
      continue;
    if (options.startAt != null && !(row.updated_at >= options.startAt))
      continue;
    // Facet + query semantics: the existing hydrated predicate, consulted
    // only for rows that survived path-level admission (§10: reject from the
    // filename everything the filename can already disprove).
    if (!frameMatchesWindowFilters(row.body, options.filters, options.query))
      continue;

    matches.push(row);
  }

  matches.sort((left, right) => (
    (Number(right.updated_at) || 0) - (Number(left.updated_at) || 0)
    || String(left.path).localeCompare(String(right.path))
  ));

  const hasMore = matches.length > limit;
  const frames = (hasMore ? matches.slice(0, limit) : matches).map((row) => row.body);
  const orders = (hasMore ? matches.slice(0, limit) : matches).map((row) => Number(row.updated_at) || 0);

  return {
    frames,
    hasMore,
    ...(orders.length > 0
      ? { oldestOrder: Math.min(...orders), newestOrder: Math.max(...orders) }
      : { oldestOrder: null, newestOrder: null }),
  };
}

// Counts mirror the same universe admission (session/scope/type from PATHS
// only — no hydration), then classify exactly the way the session counts do.
// Selection facets do NOT narrow counts (a badge describes the universe, not
// the current checkbox state — existing countFilterMatches contract).
export function countFrameFeed(paths, options = {}) {
  const admitted = (Array.isArray(paths) ? paths : [])
    .filter((path) => admitsSession({ path }, options)
      && admitsType({ path, body: null }, options));
  return countFilterMatches(admitted);
}
