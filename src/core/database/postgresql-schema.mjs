'use strict';

import { ensureSearchIndexes } from './postgresql-search.mjs';

export const CREATE_DOCUMENTS_TABLE = [
  'CREATE TABLE IF NOT EXISTS documents (',
  '  path text PRIMARY KEY,',
  '  body text NOT NULL,',
  '  raw boolean NOT NULL DEFAULT false,',
  '  updated_at bigint NOT NULL',
  ')',
].join('\n');

// Ensure-at-connect is the migration for core PostgreSQL schema (house pattern).
export async function ensurePostgresSchema(pool) {
  await pool.query(CREATE_DOCUMENTS_TABLE);
  let trigram = await ensureSearchIndexes(pool);

  // Every path-range query uses COLLATE "C" (byte order for the sentinel bounds
  // and stable frame paging). The primary key uses the database default
  // collation (en_US.UTF-8 here), so it cannot serve those predicates — without
  // this index PostgreSQL falls back to a parallel sequential scan of the whole
  // table. Keep documents_pkey for uniqueness/ON CONFLICT.
  await pool.query('CREATE INDEX CONCURRENTLY IF NOT EXISTS documents_path_c_idx ON documents (path COLLATE "C")');

  // Frame directory pages are ordered by basename (zero-padded order), while
  // documents_path_c_idx orders by full path (interaction directory first). On
  // a 114k-frame session the path index + basename sort scanned and sorted the
  // whole session on every page/window request (~150-400ms). This partial
  // expression index keys on (session, basename, path) for frame rows only
  // (284k of 1.58M in dev), so the same query seeks directly to a session's
  // newest/next frames in ~1-2ms.
  await pool.query(
    'CREATE INDEX CONCURRENTLY IF NOT EXISTS documents_session_frame_order_idx '
    + 'ON documents (split_part(path, \'/\', 4), (split_part(path, \'/\', -1) COLLATE "C"), (path COLLATE "C")) '
    + 'WHERE path LIKE \'/kikx/sessions/%/frames/%.json\'',
  );

  // Process boot recovery needs only live (running/suspended) or pending-wake
  // records. These two tiny partial index predicates let the driver return
  // matching paths in <1ms instead of casting 71k process bodies to jsonb on
  // every boot (~2.5s with a grown 71k-process workspace). Path LIKE is the
  // cheap leading predicate so frame writes never evaluate jsonb.
  await pool.query(
    'CREATE INDEX CONCURRENTLY IF NOT EXISTS documents_process_live_idx '
    + 'ON documents (path COLLATE "C") '
    + 'WHERE path LIKE \'/kikx/sessions/%/processes/%.json\' AND raw = false '
    + 'AND (body::jsonb -> \'status\') IN (\'"running"\'::jsonb, \'"suspended"\'::jsonb)',
  );
  await pool.query(
    'CREATE INDEX CONCURRENTLY IF NOT EXISTS documents_process_pending_wake_idx '
    + 'ON documents (path COLLATE "C") '
    + 'WHERE path LIKE \'/kikx/sessions/%/processes/%.json\' AND raw = false '
    + 'AND (body::jsonb -> \'wakeOnCompletion\') IS DISTINCT FROM \'null\'::jsonb '
    + 'AND (body::jsonb -> \'wakeFrameID\') = \'null\'::jsonb',
  );

  // Session manifest listings are tiny (31 docs) but previously scanned every
  // session path (1.58M frame rows) through documents_path_c_idx. Startup
  // recovery, pending-tool recovery, and process recovery each list sessions,
  // so this tiny partial index removes ~0.9s per listing.
  await pool.query(
    'CREATE INDEX CONCURRENTLY IF NOT EXISTS documents_session_manifest_idx '
    + 'ON documents (path COLLATE "C") WHERE path ~ \'^/kikx/sessions/[^/]+/session\\.json$\'',
  );

  // Scheduled-frame queue hydration searches all documents for scheduledAt > 0
  // across the whole workspace. Without an expression index this was a seq scan
  // casting every body to jsonb (~38s CPU on 1.58M docs, delaying readiness at
  // every boot). The search query already binds raw=false + literal jsonb field
  // expressions, so this 30MB/8k-entry partial index serves it directly.
  await pool.query(
    'CREATE INDEX CONCURRENTLY IF NOT EXISTS documents_scheduled_at_idx '
    + 'ON documents (((body::jsonb) -> \'scheduledAt\')) WHERE raw = false',
  );

  // Compaction-boundary hydration lists only CompactionFrame paths newest
  // first. A tiny partial index keeps that lookup in the index instead of
  // scanning all 114k session frame paths (~140ms) every time a long session
  // rehydrates after eviction/idle.
  await pool.query(
    'CREATE INDEX CONCURRENTLY IF NOT EXISTS documents_session_compaction_order_idx '
    + 'ON documents (split_part(path, \'/\', 4), (split_part(path, \'/\', -1) COLLATE "C"), (path COLLATE "C")) '
    + 'WHERE path LIKE \'/kikx/sessions/%/frames/%-CompactionFrame-%.json\'',
  );

  // Feed keyset index (filter-system plan §10.1, measured 0.4ms vs 39ms for
  // newest-first candidate pages): rides ORDER BY updated_at DESC with
  // before/after cursors directly.
  await pool.query('CREATE INDEX IF NOT EXISTS documents_updated_at_idx ON documents (updated_at DESC)');
  return trigram;
}
