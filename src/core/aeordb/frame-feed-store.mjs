'use strict';

// Frame-feed services backing GET /api/v1/frames + /counts (filter-system
// plan §10.1 / S2b). One walker, two questions:
//
//   page   — candidates stream from the driver ALREADY ordered by
//            updated_at (keyset `before`/`after`), admission (session /
//            scope / type) rejects from the PATH before any body is
//            hydrated, and the walk stops the moment it holds limit+1
//            matches — matches-counted, never drains the table (the same
//            discipline as the session window, different sort key).
//   counts — path-only classification over the same universe admission; a
//            badge describes the universe, never the checkbox selection.
//
// The core semantics (ordering, cursors, facets, q, slicing AFTER
// filtering) live in shared/frame-feed-core; these services only fetch.

import { readJSONFiles } from './aeordb-file-utils.mjs';
import { addTypeCounts, countFilterMatches } from '../../shared/frame-window-filters.mjs';
import {
  countFrameFeed,
  frameTypeFromPath,
  selectFrameFeedPage,
  sessionIDFromPath,
} from '../../shared/frame-feed-core.mjs';

const CANDIDATE_PAGE = 500;
// 5,000 = the directory-listing clamp (listDirectoryPaths silently caps at
// MAX_FRAME_LIST_LIMIT): bigger asks buy nothing, smaller ones multiply
// round-trips — and each pg list() call re-selects every glob match, so
// page size is the lever that keeps counts within a popup-badge budget.
const COUNT_PAGE = 5000;
const MAX_COUNT_PATHS = 200000;
const FRAMES_GLOB = '**/interactions/*/frames/*.json';

function admitsPath(path, options) {
  const sessionID = sessionIDFromPath(path);
  if (options.allowedSessionIDs instanceof Set && !options.allowedSessionIDs.has(sessionID))
    return false;
  if (typeof options.scope === 'string' && options.scope !== 'all' && sessionID !== options.scope)
    return false;
  if (Array.isArray(options.types)) {
    const type = frameTypeFromPath(path);
    if (!options.types.includes(type))
      return false;
  }
  return true;
}

export function createFrameFeedServices({ aeordb }) {
  if (!aeordb)
    throw new TypeError('createFrameFeedServices requires an aeordb store');

  async function frameFeedPage(options = {}) {
    const limit = Number.isFinite(options.limit) && options.limit > 0 ? options.limit : 100;
    const rows = [];
    const updatedAtByPath = new Map();
    let cursor = typeof options.before === 'number' ? options.before : null;
    let drained = false;

    while (rows.length <= limit && !drained) {
      const { items, hasMore } = await aeordb.listByUpdated('/kikx/sessions', {
        glob: FRAMES_GLOB,
        ...(cursor != null ? { before: cursor } : {}),
        ...(typeof options.after === 'number' ? { after: options.after } : {}),
        ...(typeof options.startAt === 'number' ? {} : {}),
        limit: CANDIDATE_PAGE,
      });

      if (!Array.isArray(items) || items.length === 0)
        break;

      for (const item of items)
        updatedAtByPath.set(item.path, Number(item.updated_at) || 0);

      const admitted = items
        .map((item) => item.path)
        .filter((path) => admitsPath(path, options));

      const reads = await readJSONFiles(aeordb, admitted, {
        fallbackOnBatchError: true,
        continueOnError: true,
      });
      for (const read of reads) {
        if (!read?.value)
          continue;
        rows.push({
          path: read.path,
          updated_at: updatedAtByPath.get(read.path) || 0,
          body: read.value,
        });
      }

      // Keyset continue strictly below the oldest candidate of this page.
      const oldest = Math.min(...items.map((item) => Number(item.updated_at) || 0));
      if (Number.isFinite(oldest))
        cursor = oldest;

      // hasMore is the driver's truth (both drivers return it honestly);
      // items.length is NOT — a short page can still be mid-stream for a
      // client whose cap differs from CANDIDATE_PAGE (the fake in specs
      // returns 4-item pages with hasMore:true).
      if (hasMore !== true)
        drained = true;
    }

    return selectFrameFeedPage(rows, options);
  }

  async function frameFeedCounts(options = {}) {
    // COUNTS SQL PUSHDOWN (owner ruling 2026-12-06: 3.9s@54k is unacceptable,
    // millions expected): when the driver can aggregate, aggregate — the paged
    // JS walker below is the feature-detect fallback only. Admission maps to
    // SQL exactly: scope/allowed become path prefixes (Set membership = prefix
    // membership; empty Set = admit nothing), types become a type IN list, and
    // classification itself runs the SHARED addTypeCounts so both doorways
    // can never disagree.
    if (typeof aeordb.countFrameDocumentTypes === 'function') {
      try {
        const allowed = options.allowedSessionIDs instanceof Set
          ? options.allowedSessionIDs
          : null;
        let sessionPrefixes;
        if (typeof options.scope === 'string' && options.scope !== 'all') {
          sessionPrefixes = allowed === null || allowed.has(options.scope)
            ? [ `/kikx/sessions/${options.scope}` ]
            : [];
        } else {
          sessionPrefixes = allowed === null
            ? null
            : [ ...allowed ].map((id) => `/kikx/sessions/${id}`);
        }

        const rows = await aeordb.countFrameDocumentTypes({
          base: '/kikx/sessions',
          glob: FRAMES_GLOB,
          sessionPrefixes,
          types: Array.isArray(options.types) ? options.types : null,
        });
        const counts = countFilterMatches([]);
        for (const row of Array.isArray(rows) ? rows : [])
          addTypeCounts(counts, row?.type, Number(row?.n) || 0);
        return counts;
      } catch (_error) {
        // Any pushdown failure falls through to the proven walker.
      }
    }

    // `total` is the truth: the wrapper's `hasMore` is computed from client
    // fields the pg/sqlite clients never send (it is always false), so a
    // hasMore-keyed walk silently stops after page one — the S2c live defect
    // (histogram ≈545 of 50,142). Walk by rows-received until `total`, like
    // countSessionFrames does; the short-page break remains only as the
    // documented fallback for a client that reports no total at all.
    const paths = [];
    let offset = 0;

    while (paths.length < MAX_COUNT_PATHS) {
      const page = await aeordb.list('/kikx/sessions', {
        recursive: true,
        glob: FRAMES_GLOB,
        limit: COUNT_PAGE,
        offset,
      });
      const items = Array.isArray(page?.items) ? page.items : [];
      if (items.length === 0)
        break;
      for (const item of items) {
        if (item?.path)
          paths.push(item.path);
      }
      offset += items.length;

      const total = Number(page?.total);
      if (Number.isFinite(total)) {
        if (paths.length >= Math.min(total, MAX_COUNT_PATHS))
          break;
      } else if (items.length < COUNT_PAGE) {
        break;
      }
    }

    return countFrameFeed(paths, options);
  }

  return { frameFeedPage, frameFeedCounts };
}

// Context registration seam (create-server stays under the 800-line cap):
// flat services exactly as handleFrameFeedRoutes reads them; listSessionTree
// rides the questions store the route already requires.
export function registerFrameFeedServices(context) {
  if (context.has('frameFeedPage'))
    return;

  const services = createFrameFeedServices({ aeordb: context.require('aeordb') });
  context.set('frameFeedPage', services.frameFeedPage);
  context.set('frameFeedCounts', services.frameFeedCounts);
}
