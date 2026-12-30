# Kikx resource and performance audit

**Date:** 2026-12-27 (America/Denver)
**Host:** `wyatt-desktop`
**Scope:** Kikx development services and active database; **read-only audit** — no code, database, service, or runtime state was changed. This report is the only file created.
**Active database:** PostgreSQL **18.7** on `127.0.0.1:5434`, database `kikx-dev` (8,056 MB).
**AeorDB:** Owner confirmed AEORDB is currently suspended and unused. The `aeordb` names in Kikx source are legacy aliases (in this deployment `context.set('aeordb', db)` points at PostgreSQL). Nothing below relies on AEORDB.

## Executive summary

1. **Database CPU/I/O is dominated by a collation mismatch.** The database and `documents.path` use the default `en_US.UTF-8` collation, and the primary-key index `documents_pkey` is built with that default collation. Almost every query explicitly uses `path COLLATE "C"`, so PostgreSQL **cannot use `documents_pkey`** and falls back to a **parallel sequential scan of the whole 1.4M-row table**, followed by a sort. This happens on every `list()` count/page request and on startup session/frame loading.
2. **Node memory is dominated by eager frame hydration on boot.** `recoverStaleRuntimeFrames()` hydrates up to **5,000 frames for every session** at startup, even when nothing is stale. There are 28 sessions and 48,185 frames under that 5,000 cap; average frame body is ~14 kB. Every dev server process does this independently, and **two servers** (`3001` and `3002`) are running the same code against the same database. That produces **~3.4–4.0 GiB RSS per server**, with the `3002` instance still growing while active agent scripts generate frames.
3. **Two indexes are mostly or entirely write overhead:** the 2.5 GB trigram GIN index is not used by the search query (`strpos(lower(body), ...)`), and the 82 MB `focus_todo_id` expression index has **0 scans** because the query expression (`CASE WHEN raw THEN NULL ELSE body::jsonb END -> field`) does not match the index expression (`(body::jsonb -> 'focus_todo_id') WHERE raw = false`).
4. **Secondary consumers:** a 4-vCPU / 4 GB QEMU VM (`l8ros`, 3.2 GiB RSS) is running inside the `kikx-dev2-run.service` cgroup, and `dev-watch.mjs` re-stats the source tree every second (~3.5% of one core). Neither explains the Node heap; they add on top of it.
5. **The machine was not actually out of CPU or memory during the sample**, but PostgreSQL was continuously burning ~1.3 CPU cores in 30 s sampling and several cores in bursts because of the above. Memory pressure, I/O wait, and swap pressure were essentially zero.

## Environment and measurements

| Item | Observation |
|---|---|
| CPUs / RAM | 16 logical CPUs (Ryzen 7 3700X), 62.7 GiB RAM |
| 30 s system sample | CPU 27.9% busy, 72.0% idle, 0.1% iowait; load 8.72 → 7.51 (15m 12.6); memory 32.3 GiB used, 30.4 GiB available; swap 0.17 GiB |
| GPU | RTX 2060 at 17–18%, 2.58 / 6.14 GiB VRAM |
| Kikx services | `kikx-dev-run.service` (:3001), `kikx-dev2-run.service` (:3002), both connected to `kikx-dev` |
| `kikx-dev-run.service` cgroup | 5.66 GB current, 6.01 GB peak; Node server RSS 3.43 GB |
| `kikx-dev2-run.service` cgroup | 11.12 GB current, 14.98 GB peak; Node server RSS 3.98 GB; `l8ros` QEMU RSS 3.21 GB |
| PostgreSQL service cgroup | 7.49 GB current, but 7.40 GB of that is file page cache; anon is ~11 MB, shmem ~148 MB — **not a PostgreSQL heap leak** |
| Database size | `kikx-dev` 8,056 MB; `kikx-dev2` 1,388 MB (no active connections observed) |

Note: the `systemctl` memory figures include page cache and other cgroup members. Node `VmRSS` and `smaps_rollup` show the Node processes themselves are almost entirely **private anonymous memory** (3.45 GB / 3.38 GB RSS at first check), which is why the frame hydration finding matters.

## Part 1 — Database findings

### 1.1 Root cause: C-collation queries cannot use the only path index

Measured schema:

```text
Database kikx-dev: datcollate = en_US.UTF-8, datctype = en_US.UTF-8
Column documents.path: attcollation = default (en_US.UTF-8)
Index documents_pkey: btree (path), opclass text_ops, collation default
```

Every path-range query hard-codes byte ordering:

```sql
-- src/core/database/postgresql-connection.mjs:56
SELECT path FROM documents
WHERE path COLLATE "C" >= $1 AND path COLLATE "C" < $2
ORDER BY path COLLATE "C"
```

`EXPLAIN` (no `ANALYZE`) for that query on `/kikx/sessions/`:

```text
Limit (cost=174075.61..174133.84 rows=500 width=143)
  -> Gather Merge (cost=174075.61..297780.60 rows=1062151 width=143)
       Workers Planned: 2
       -> Sort (cost=173075.59..174181.99 rows=442563 width=143)
            Sort Key: path COLLATE "C"
            -> Parallel Seq Scan on documents (cost=0.00..151023.15 rows=442563 width=143)
                 Filter: ((path >= '/kikx/sessions/'::text) AND (path < '/kikx/sessions0'::text))
JIT: ...
```

The same query **without** `COLLATE "C"`:

```text
Limit (cost=0.55..8.57 rows=1 width=111)
  -> Index Only Scan using documents_pkey on documents (cost=0.55..8.57 rows=1 width=111)
       Index Cond: ((path >= '/kikx/sessions/'::text) AND (path < '/kikx/sessions0'::text))
```

The contrast is ~174,000 vs 8.57 estimated cost. This is the single biggest cause of database load.

### 1.2 Where the C-collation queries come from

All of these use the same path-range pattern:

| Code path | Reference | Effect |
|---|---|---|
| Descendant range query | `src/core/database/postgresql-connection.mjs:56,60` | `WHERE path COLLATE "C" >= ... ORDER BY path COLLATE "C"` |
| `list()` count + page pushdown | `postgresql-connection.mjs:339-380` (count at `:363`, page at `:369-370`) | Two full scans per directory page; page also sorts by `split_part(path,'/',-1) COLLATE "C", path COLLATE "C"` |
| `listByUpdated()` | `postgresql-connection.mjs:276-315` | path C predicate + `ORDER BY updated_at DESC` |
| `countFrameDocumentTypes()` | `postgresql-connection.mjs:232-274` | path C range + `GROUP BY` |
| `entries()` / `_iteratePaths()` | `postgresql-connection.mjs:551-565` | Repeated `DESCENDANT_QUERY LIMIT/OFFSET` |
| Search document filtering | `src/core/database/postgresql-search.mjs:58-90,122-127` | path C range + `strpos(lower(body), ...)`; count and page run in parallel |
| Structured `where` queries | `postgresql-search.mjs:167-212` | path C range + `CASE WHEN raw ... body::jsonb` cast |
| `listLatestFrames()` at startup | `frame-store-commit.mjs:59-100` | `listDirectory` probe + huge `OFFSET total - limit`; each list call repeats the count + page scans |
| `listSessions()` at startup | `frame-store-base.mjs:118-158` | glob `**/session.json` over all sessions |

**Measured active query sample (20 one-second polls against `pg_stat_activity`):**

- `SELECT count(*)::int AS n FROM documents WHERE path COLLATE "C" >= $N AND path COLLATE "C" < $N AND substr(path, 18) ~ $N` — observed **25 times across 20 polls** (multiple concurrent connections allowed), average active time **0.39 s**, max 0.60 s.
- `SELECT path FROM documents WHERE path COLLATE "C" >= $N AND path COLLATE "C" < $N AND substr(path, 18) ~ $N ORDER BY split_part(path, '/', -1) COLLATE "C", path COLLATE "C" LIMIT $N` — observed **23 times**, average **0.16 s**, max 0.62 s.
- These are exactly the `_listPushdown()` count/page queries for frame directory listings (`substr` is the relative-path glob filter). They run continuously while the UI/agents are active.

### 1.3 Table/index/storage data

`documents` storage:

| Component | Size |
|---|---:|
| Heap | 1,106 MB |
| Indexes | 3,016 MB |
| TOAST + TOAST index | 3,927 MB |
| **Total** | **8,049 MB** |
| Live tuples (stats) | 1,408,814 (est. rows 1,356,516) |
| Dead tuples | 118,297 (7.7%); last autovacuum 2026-12-23 02:52 |

Index usage and definitions:

| Index | Size | `idx_scan` | Notes |
|---|---:|---:|---|
| `documents_body_trgm_idx` | **2,521 MB** | **68** | `gin (body gin_trgm_ops)`; query uses `strpos(lower(body), ...)`, which cannot use this index |
| `documents_pkey` | 323 MB | 9,980,962 | `btree (path)` default `en_US.UTF-8` collation; cannot serve `COLLATE "C"` |
| `documents_updated_at_idx` | 90 MB | 142 | `btree (updated_at DESC)` |
| `documents_focus_todo_id_idx` | 82 MB | **0** | `btree (((body::jsonb) -> 'focus_todo_id')) WHERE raw = false`; query expression does not match |
| `properties_pkey` | 16 kB | 6,789 | not a resource concern |

Database cumulative statistics (`pg_stat_database`, `pg_stat_user_tables`, `pg_stat_wal`, `pg_stat_io`):

| Metric | Value |
|---|---:|
| `documents` sequential scans | 432,244 |
| `documents` `seq_tup_read` | **189,519,297,354** (~190 billion rows) |
| `documents` `idx_tup_fetch` | 31,130,032 |
| `documents` inserts / updates / deletes | 393,532 / 413,843 / 8,502 |
| Database transactions | 10,666,896 commit, 23 rollback |
| Blocks read / hit | 17,364,877,266 / 2,450,298,407 (**12.37% hit ratio**) |
| Temporary files / bytes | **12,744 files / 394,700,280,145 bytes (~395 GB)** |
| WAL bytes / WAL FPI | **66.5 GB / 10,569,043 FPI** |
| Relation bulk reads (`pg_stat_io`) | parallel/background workers ~703M reads / ~84.4 TB; client backends ~470M reads / ~56.4 TB |
| Background writer relation writes | **87.6 GB** cumulative |

Cumulative counters may span the cluster's lifetime; the active sample confirms the same pattern is still happening now. The ~395 GB of temporary files is consistent with sorting large sequential-scan result sets using the default `work_mem = 4 MB`.

### 1.4 Index and query inefficiencies

#### A. Missing C-collation path index (P0)

The schema needs an index whose collation matches the query's `COLLATE "C"` predicate, e.g.:

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS documents_path_c_idx
  ON documents (path COLLATE "C");
ANALYZE documents;
```

- Keep `documents_pkey` for uniqueness / `ON CONFLICT (path)`; add the C-collation index for range/order queries.
- Alternative (more invasive, table-rewrite): define `path text COLLATE "C" PRIMARY KEY` and migrate the table; then the primary key itself has C collation.
- After adding the index, re-check `EXPLAIN` for `DESCENDANT_QUERY`, `_listPushdown`, `listByUpdated`, `countFrameDocumentTypes`, and search query plans. Expect `Index Only Scan` / index range scan instead of `Parallel Seq Scan`.
- Also consider an index tailored to frame list pagination, because `_listPushdown` orders by basename: e.g. `(split_part(path, '/', -1) COLLATE "C", path COLLATE "C")` or, better, have the API order by `path COLLATE "C"` (frame filenames are already order-prefixed) so the path-C index can satisfy both filter and order.

#### B. `list()` does two full directory scans per page (P0/P1)

`_listPushdown()` runs `count(*)` and then a sorted `pageSql` for every call (`postgresql-connection.mjs:363-380`). Active sampling shows both queries running constantly. Even after the C index, a count over a huge directory plus a sort for basename order is expensive. Options:

- Add the C index first; measure actual timings.
- Avoid unconditional `total` counts on every page if the client can page by cursor; return `hasMore` / use keyset pagination.
- Use `ORDER BY path COLLATE "C"` where basename ordering is not required, or add the basename expression index.
- For `_iteratePaths()` (`LIMIT/OFFSET` at `:555`), switch to keyset pagination: `WHERE path COLLATE "C" > $last ORDER BY path COLLATE "C" LIMIT 500`. This avoids O(offset) rescans on large sessions.

#### C. `listLatestFrames()` startup query pattern (P1)

`frame-store-commit.mjs:59-100` does:

1. `listDirectory(..., limit:1)` — count + page query over the whole interactions range.
2. Compute `offset = total - limit`.
3. `listDirectoryPaths(..., limit, offset)` — another count + page query with huge `OFFSET`.

For 20–28 sessions at startup this multiplies into dozens of full seq scans and sorts, and is a major reason startup recovery took **~76 seconds** (`dev2` log: recovery completed at 13:04:16 after boot at 13:03:00). Replace this with a descending query (`ORDER BY path COLLATE "C" DESC LIMIT $limit`) or keyset tail fetch; avoid the probe count.

#### D. Search query does not use the trigram index (P0/P1)

`src/core/database/postgresql-search.mjs:71`:

```sql
strpos(lower(body), $N) > 0
```

`documents_body_trgm_idx` is `gin (body gin_trgm_ops)`. PostgreSQL trigram GIN indexes support `LIKE`/`ILIKE` patterns, not `strpos(lower(body), ...)`; the index has only **68 scans** over its lifetime while taking **2.5 GB** and being updated on every body write.

Options:

- Rewrite search to a trigram-usable predicate (`body ILIKE '%' || escaped_query || '%'`), verify `EXPLAIN` uses the GIN index, and measure; or
- If search frequency is low, drop `documents_body_trgm_idx` to stop massive write amplification; or
- Move full-text search to a proper `tsvector`/FTS design rather than trigram over 14 kB average / 4.5 MB maximum bodies.
- Note the search code runs `countSQL` and `pageSQL` via `Promise.all`; both scan/filter huge data and the page query can detoast many bodies. Avoid double execution or precompute counts.

#### E. `focus_todo_id` index expression mismatch and generic JSONB casts (P1)

`postgresql-search.mjs:31` defines:

```sql
JSON_DOC = (CASE WHEN raw THEN NULL ELSE body::jsonb END)
```

and `:175` builds `(CASE WHEN raw THEN NULL ELSE body::jsonb END) -> $field`. The existing partial expression index is:

```sql
((body::jsonb -> 'focus_todo_id')) WHERE raw = false
```

The planner cannot match the `CASE` expression to the index, hence **0 scans** and 82 MB of dead write overhead. Moreover every structured query casts `body` to `jsonb` for all candidate rows, which is expensive on large TOASTed bodies.

Suggested direction (verify with plans/tests):

- Make `raw = false` an explicit SQL clause and use `(body::jsonb -> $field)` in the comparison so the existing expression index matches; ensure `raw = false` rows are guaranteed valid JSON (the write path's `toJsonbSafe()` already sets `raw = true` when JSON parsing fails).
- For hot indexed fields, consider generated columns / expression indexes matching the actual query operators. `documents_focus_todo_id_idx` should be dropped if it is not fixed, since it currently costs maintenance with zero scans.
- Add the path-C index so JSONB evaluation happens only over the relevant session range, not 1.4M rows.

#### F. Write amplification around `documents` (P1)

- `saveCommit()` in `frame-store-commit.mjs:179-192` writes each changed frame, then the commit document, then refs as separate sequential queries; there is a `batch()` transaction support in `PostgreSQLConnection` but the store does not use it here.
- Every `INSERT ... ON CONFLICT (path) DO UPDATE` rewrites `body` and updates the unique pkey, the 2.5 GB GIN trigram index, and the 82 MB expression index. `documents` has 393k inserts + 414k updates, producing **66.5 GB WAL** and **10.6M full-page images**.
- `_mergeWith()` (`postgresql-connection.mjs:537-546`) reads the whole body, parses JSON, then rewrites the whole body. This is expected for document merge semantics, but combining writes into transactions and eliminating unused indexes will cut I/O substantially.
- There are **632,204 commit documents** and **247,941 frame documents**; the largest sessions have 547k and 329k documents (1.8 GB and 1.0 GB of body bytes). Consider archiving/pruning old dev/test sessions; the top 3 sessions account for ~978k documents and ~3.3 GB of body bytes.

#### G. PostgreSQL configuration and observability (P1/P2)

Measured settings:

```text
shared_buffers = 16384 (8kB) = 128 MB
work_mem = 4096 kB = 4 MB
maintenance_work_mem = 65536 kB = 64 MB
effective_cache_size = 524288 (8kB) = 4 GB
max_parallel_workers = 8
max_parallel_workers_per_gather = 2
io_method = worker, io_workers = 3
track_io_timing = off
log_min_duration_statement = -1
log_statement = none
```

- `shared_buffers` 128 MB and `work_mem` 4 MB are far too small for an 8 GB database and large sorts; this contributes to temp files (~395 GB cumulative) and buffer churn. After fixing the C index, consider tuning (with host RAM 62 GiB): `shared_buffers` 2–4 GB, `effective_cache_size` 16–32 GB, `work_mem` 16–32 MB, `maintenance_work_mem` 512 MB–1 GB for index builds; verify with `EXPLAIN (ANALYZE, BUFFERS)`.
- `pg_stat_statements` is not installed; `track_io_timing` is off; statement logging is off. Enable `pg_stat_statements` (extension + `shared_preload_library` requires restart), `track_io_timing = on`, and temporarily `log_min_duration_statement = 500` to find remaining slow queries.
- `documents` dead tuples 118k (7.7%) and no autovacuum since Dec 23; after a large cleanup/index change run `VACUUM (ANALYZE) documents`; consider `autovacuum_vacuum_scale_factor = 0.05` and `autovacuum_vacuum_threshold = 10000` for this table.
- `kikx-dev2` database is 1,388 MB with no active connections; confirm whether it is still used before considering cleanup.

## Part 2 — Node/Kikx memory findings

### 2.1 Why each Node server is ~3.4–4.0 GiB

The relevant startup path:

1. `create-server.mjs` starts `runtimeRecoveryPromise → frameRuntime.recoverStaleRuntimeFrames()` (see `src/core/runtime/frame-runtime-frames.mjs:63-199`).
2. That calls `listSessions({ limit: 500 })` (`:64-69`) and then for **every session** calls:

```js
// frame-runtime-frames.mjs:76-78
let entry = await this.ensureSessionEntry(session.id, {
  frameLimit: normalizeFrameLimit(options.frameLimit || MAX_SESSION_FRAME_LIMIT),
});
```

3. `MAX_SESSION_FRAME_LIMIT = 5000` (`src/core/runtime/frame-runtime-normalize.mjs:4`), and `ensureSessionEntry()` hydrates `frameStore.listFrames(sessionID, { limit: frameLimit, latest: true })` into an in-memory `FrameEngine` and keeps the entry in `this.sessions` (`frame-runtime-sessions.mjs:72-150`, `frame-runtime.mjs:99`).
4. `DEFAULT_SESSION_RUNTIME_LIMIT = 200` (`frame-runtime-normalize.mjs:10`), so with 28 sessions **nothing is evicted**. Eviction only starts when sessions exceed 200 (`frame-runtime.mjs:405-423`).

Measured database state:

| Metric | Value |
|---|---:|
| Sessions in `documents` | 28 |
| Total frame files | 248,072 |
| Frames loaded if capped at 5,000 per session | **48,185** |
| Sessions with >5,000 frames | 8 |
| Total frame body bytes in DB | 3,415 MB |
| Average frame body | **14 kB** (max 4,521 kB) |

So boot hydration can hold roughly **48k parsed frame objects per server**, representing ~674 MB of raw JSON text before JavaScript object/V8 overhead (a 3–5× factor is plausible, i.e. roughly 2–3+ GB of heap).

**Measured:** at ~13:16 `kikx-dev-run` Node RSS was 3.38 GB and `kikx-dev2-run` Node RSS was 3.51 GB; at ~13:34 they were 3.43 GB and 3.98 GB. Both start at the same time and run the same recovery code; `dev2` is actively executing agent scripts, which explains additional live frames. `kikx-dev2` cgroup memory grew from ~9.6 GB at 13:16 to ~11.1 GB at 13:34 (peak 15.0 GB).

**Inference (not heap-snapshot verified):** the baseline ~3.4 GiB is mostly hydrated frame objects from boot recovery; the `dev2` growth is additional runtime frames/active agent state. To prove exact JS heap composition without changing runtime, enable the existing `KIKX_MONITORING_MEMORY_ENABLED` sampler or take a controlled heap snapshot later; `memorySampler` is currently **disabled** (`/health` and `/api/v1/infra/memory` both report `enabled: false`).

### 2.2 Two dev servers duplicate the cost

Both units are enabled and running from the same checkout and both connect to `kikx-dev`:

- `kikx-dev-run.service`: `node scripts/start-dev.mjs`, port 3001, Node RSS ~3.43 GB.
- `kikx-dev2-run.service`: `node scripts/dev-watch.mjs`, port 3002, Node RSS ~3.98 GB, plus QEMU `l8ros`.

Each process performs its own full session hydration; this doubles the Node memory baseline (~7.4 GB combined Node RSS at first check, ~7.4–7.8 GB later) even when only one instance is needed. `dev2` is also the one running active agent script traffic (4 agent IDs observed in recent logs: `763ec2c8`, `74408230`, `6876563e`, `0cab9505`).

### 2.3 Other memory/CPU consumers in the Kikx cgroups

- **QEMU `l8ros`:** in the `kikx-dev2-run.service` cgroup, started 13:09:07: `qemu-system-x86_64 -name l8ros -smp 4 -m 4096 ... disk.img`, 4 vCPUs / 4 GB configured, **3.21 GB RSS**, ~9.4% CPU at inspection. Its disk image also contributes ~3.7 GB of page cache to the dev2 cgroup. This is a separate VM workload, not Kikx's Node heap; shut down / stop it when no longer needed.
- **`dev-watch.mjs`:** recursively walks `src`, `scripts`, `package.json`, `.env.dev` and stats every file every 1 second (`scripts/dev-watch.mjs:114-130,168-171`); observed ~124 MB RSS and ~3.5% CPU. Minor compared with the Node server, but `fs.watch`/inotify or a longer interval would remove that polling overhead.
- **PostgreSQL cgroup:** 7.4 GB is file cache (6.9 GB) for the 8 GB database, plus shared buffers; not process heap. The high reads are caused by repeated scans and the small `shared_buffers`, not by a leak.

## Recommended priority order (diagnosis only — not applied)

| Priority | Recommendation | Expected effect |
|---|---|---|
| **P0** | Add a `COLLATE "C"` index on `documents.path` (or migrate the column to C collation); verify plans use it. | Removes the full 1.4M-row parallel seq scan from list/range/search queries; cuts CPU, temp files, block reads, and startup time dramatically. |
| **P0** | Fix boot hydration: do not call `recoverStaleRuntimeFrames()` with `frameLimit: 5000` for every session. Use a small recent window / lazy hydration; only load sessions that actually need recovery; lower `DEFAULT_SESSION_FRAME_LIMIT` or session-runtime cap; consider one shared dev server. | Cuts each Node server's ~3.4 GB baseline and eliminates duplicate hydration; bounds memory growth. |
| **P0** | Stop maintaining unused indexes: either rewrite search to use the trigram operator (`ILIKE`) and verify index usage, or drop `documents_body_trgm_idx`; fix or drop `documents_focus_todo_id_idx` by aligning `JSON_DOC`/`raw = false` expression. | Removes ~2.5 GB write-amplified GIN maintenance and ~82 MB dead index; lowers WAL/CPU/IO. |
| **P1** | Fix `listLatestFrames` probe + `OFFSET total-limit` and `_iteratePaths` OFFSET paging (use descending/keyset queries); avoid unconditional count/page pairs where cursor paging is possible. | Removes repeated full scans and O(n) offset scans, especially during startup/recovery and session listing. |
| **P1** | Add/verify targeted indexes for `listByUpdated` (composite or path-C + updated_at as appropriate); after index changes run `ANALYZE`, test `EXPLAIN (ANALYZE, BUFFERS)` for each hot query. | Prevents the next query from falling back to seq scans after the path-C fix. |
| **P1** | Raise PostgreSQL cache/work memory (e.g. `shared_buffers` 2–4 GB, `effective_cache_size` 16–32 GB, `work_mem` 16–32 MB, `maintenance_work_mem` 512 MB–1 GB), enable `pg_stat_statements` and `track_io_timing`; run `VACUUM (ANALYZE)` after index/query fixes. | Cuts temp-file sorting and buffer misses; provides ongoing query evidence. |
| **P1** | Archive/prune old dev sessions and obsolete dev data; top 3 sessions hold ~978k docs / ~3.3 GB body bytes. Confirm whether `kikx-dev2` DB (1.4 GB) is still used. | Reduces DB size, index size, TOAST pressure, and recovery/hydration duration. |
| **P2** | Run only one dev server unless both ports are required; stop `l8ros` VM when idle; replace dev-watch 1s recursive stat polling with `fs.watch`/debounce. | Frees ~3.4 GB Node + ~3.2 GB VM RSS and small ongoing CPU. |
| **P2** | Enable `KIKX_MONITORING_MEMORY_ENABLED` in dev or take a controlled heap profile to distinguish retained frame cache from a true leak; verify no growth after hydration fixes. | Confirms and tracks the Node memory baseline. |

## Verification notes

- All queries above were `SELECT`/`EXPLAIN` (no `ANALYZE` writes) under `default_transaction_read_only=on` with `statement_timeout`, except one heavy exploratory category-size query that was stopped; no DB writes were performed.
- No indexes, configs, services, sessions, frames, or processes were modified or killed.
- `pg_stat_activity` sampling was active across 20 one-second polls; multiple concurrent queries can appear in one poll, so observation counts can exceed 20.
- PostgreSQL counters are cumulative and may include periods before this audit; the active sample and `EXPLAIN` plans confirm current behavior.
- Memory attribution to hydrated frame objects is a code-and-volume inference; a heap snapshot was not taken because the runtime exposes no enabled sampler and attaching an inspector is an invasive action.
