'use strict';

// GET /api/v1/frames + /api/v1/frames/counts — the global doorway
// (filter-system.md §10 / §10.1). Two-doorway transport: this route parses
// the wire table and clamps ownership BEFORE the shared core runs; the
// session path route stays untouched. Registration in router.mjs lands with
// the real-context wiring (S2b) so a live request never 500s on a missing
// service — the handler is contract-tested directly, like this spec does.

import { writeJSON } from '../http-helpers.mjs';
import { resolveVisibleSessionIDs } from '../../core/questions/question-dedupe.mjs';
import { resolveScopeSessionIDs } from '../../core/ownership/session-ownership.mjs';
import { countFrameFeed, parseFeedParams, selectFrameFeedPage } from '../../shared/frame-feed-core.mjs';

const FRAMES_PATH = '/api/v1/frames';
const COUNTS_PATH = '/api/v1/frames/counts';

export async function handleFrameFeedRoutes({ request, response, url, context }) {
  if (request.method !== 'GET')
    return false;

  const pathname = url.pathname;
  const isCounts = pathname === COUNTS_PATH;
  if (!isCounts && pathname !== FRAMES_PATH)
    return false;

  // Ownership first (§10): the client passes rootSessionID exactly like the
  // questions routes do; the allowed set is the canonical DOWNWARD walk
  // ({root} ∪ descendants). No root in the request = serve nothing — a
  // missing credential never widens visibility.
  const rootSessionID = url.searchParams.get('rootSessionID')?.trim() || '';
  let allowedSessionIDs = new Set();
  const options = { ...parseFeedParams(url.searchParams) };
  if (rootSessionID !== '') {
    const questionsStore = context.require('questionsStore');
    const tree = await questionsStore.listSessionTree();
    allowedSessionIDs = new Set(resolveVisibleSessionIDs(rootSessionID, tree?.sessions || []));

    // Include sub-sessions (seed 24): expand scope to its descendant
    // serve-set — descendants(scope) ∩ viewer-allowed — then normalize
    // scope to `all` so the exact set is the single source of admission.
    // Kind-independence (seed 25): the expansion never touches type/read.
    if (options.filters?.subsessions === true && options.scope !== 'all') {
      const descendants = resolveScopeSessionIDs(options.scope, tree?.sessions || []);
      allowedSessionIDs = new Set([ ...descendants ].filter((id) => allowedSessionIDs.has(id)));
      options.scope = 'all';
    }
  }
  options.allowedSessionIDs = allowedSessionIDs;

  if (isCounts) {
    const counts = await context.require('frameFeedCounts')(options);
    writeJSON(response, 200, { data: counts });
    return true;
  }

  const page = await context.require('frameFeedPage')(options);
  writeJSON(response, 200, {
    data: {
      frames: page.frames || [],
      hasMore: Boolean(page.hasMore),
      ...(page.oldestOrder != null ? { oldestOrder: page.oldestOrder } : {}),
      ...(page.newestOrder != null ? { newestOrder: page.newestOrder } : {}),
    },
  });
  return true;
}
