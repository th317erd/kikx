'use strict';

import { DATABASE_URL_PATH } from '../config/config-paths.mjs';
import { DatabaseConnectionBase } from './database-connection-base.mjs';
import { DatabaseError } from './database-error.mjs';
import {
  applyMergePatch,
  matchGlob,
  normalizePath,
  paginate,
  pathBounds,
  relativePath,
  selectDocumentPaths,
} from './document-utils.mjs';
import {
  queryDocuments,
  searchDocuments,
} from './postgresql-search.mjs';
import { fetchDocumentRanges } from './document-ranges.mjs';
import { ensurePostgresSchema } from './postgresql-schema.mjs';

// PostgreSQL's jsonb rejects the \u0000 escape, and any body that isn't valid JSON makes
// every `body::jsonb` query in the row's path range throw — which is how the scheduled-
// frame queue load ends up failing. Make every non-raw write jsonb-safe: drop the
// unrepresentable NUL escape, and if the text still isn't valid JSON, keep it raw.
function toJsonbSafe(text, raw) {
  if (raw || typeof text !== 'string')
    return { text, raw };

  let safe = text.includes('\\u0000') ? text.replaceAll('\\u0000', '') : text;
  return { text: safe, raw: !isParseableJson(safe) };
}

function isParseableJson(text) {
  try {
    JSON.parse(text);
    return true;
  } catch (_error) {
    return false;
  }
}

// Range scan: `/` (0x2f) sorts before `0` (0x30), so every descendant of a
// normalized prefix lives in `pathBounds(prefix)`. The explicit "C" collation
// is required: the database default locale is not byte-ordered and would
// otherwise break both the sentinel bound and the stream paging order.
const DESCENDANT_QUERY = 'SELECT path FROM documents WHERE path COLLATE "C" >= $1 AND path COLLATE "C" < $2 ORDER BY path COLLATE "C"';
// A simple glob is cheap to push into SQL. This matters most for session
// listings: without it, finding `session.json` under /sessions scans every
// nested frame path in every session before the JavaScript filter sees it.
const DESCENDANT_QUERY_GLOB = 'SELECT path FROM documents WHERE path COLLATE "C" >= $1 AND path COLLATE "C" < $2 AND path COLLATE "C" LIKE $3 ESCAPE \'\\\' ORDER BY path COLLATE "C"';
const STREAM_PAGE_SIZE = 500;

// PostgreSQL document-store driver. `pg` is imported lazily inside connect() so
// registering the driver never requires the optional dependency: booting an
// AeorDB-backed server with `pg` absent only fails if this driver is selected.
export class PostgreSQLConnection extends DatabaseConnectionBase {
  static driverID = 'postgresql';
  static displayName = 'PostgreSQL';
  static description = 'Document store backed by a PostgreSQL database.';
  static capabilities = {
    read: true,
    write: true,
    mergePatch: true,
    list: true,
    getMany: true,
    search: true,
    query: true,
    events: false,
    auth: false,
    ranges: true,
    indexDocuments: false,
    scalarIndex: true,
  };
  static configFields = [
    {
      name: 'host',
      label: 'host',
      type: 'text',
      required: false,
      help: 'PostgreSQL host (defaults to 127.0.0.1)',
    },
    {
      name: 'port',
      label: 'port',
      type: 'number',
      required: false,
      help: 'PostgreSQL port (defaults to 5432)',
    },
    {
      name: 'database',
      label: 'database',
      type: 'text',
      required: false,
      help: 'PostgreSQL database name (defaults to postgres)',
    },
    {
      name: 'user',
      label: 'user',
      type: 'text',
      required: false,
      help: 'PostgreSQL user (defaults to postgres)',
    },
    {
      name: 'password',
      label: 'password',
      type: 'text',
      required: false,
      secret: true,
      help: 'PostgreSQL password (usually unnecessary with trust/peer auth)',
    },
    {
      name: 'ssl',
      label: 'ssl',
      type: 'text',
      required: false,
      help: 'SSL mode: disable or require (defaults to driver default)',
    },
  ];
  static configKeys = [ DATABASE_URL_PATH ];
  // PostgreSQL gives us real transactions, so batch() is genuinely all-or-nothing.
  static batchAtomicity = 'atomic';

  constructor(options = {}) {
    super(options);
    this.pgConfig = resolvePostgresConfig(options);
    this.pool = null;
    // Whether the optional pg_trgm extension/index was installable. Search is
    // fully functional without it; the flag only enables a similarity score.
    this.trigram = false;
  }

  async connect() {
    if (this._connected)
      return this;

    try {
      let { Pool } = await import('pg');
      this.pool = new Pool(this.pgConfig);
      this.trigram = await ensurePostgresSchema(this.pool);
      this._connected = true;
      return this;
    } catch (error) {
      await this.pool?.end().catch(() => {});
      this.pool = null;
      this._connected = false;
      throw error;
    }
  }

  async ensureScalarIndex(name) {
    let field = String(name || '').trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(field))
      throw new TypeError(`invalid scalar index name: ${name}`);
    if (!this.pool)
      return { applied: false, driver: PostgreSQLConnection.driverID, name: field, reason: 'not connected' };

    let indexName = `documents_${field}_idx`;
    // `field` is the only interpolated value and is validated to an identifier
    // shape above, so the DDL cannot be redirected by a caller-supplied name.
    await this.pool.query(
      `CREATE INDEX IF NOT EXISTS ${indexName} ON documents (((body::jsonb) -> '${field}')) WHERE raw = false`,
    );
    return { applied: true, driver: PostgreSQLConnection.driverID, name: field, indexName };
  }

  async close() {
    let pool = this.pool;
    this.pool = null;
    this._connected = false;
    if (pool)
      await pool.end();
  }

  async put(path, body, options = {}) {
    let key = normalizePath(path);
    let raw = options.raw === true;
    let text = raw ? String(body ?? '') : JSON.stringify(body ?? null);
    await this._put(this.pool, key, text, raw);
    return { path: key };
  }

  async get(path, options = {}) {
    let key = normalizePath(path);
    let row = (await this.pool.query('SELECT body FROM documents WHERE path = $1', [ key ])).rows[0];
    if (!row)
      return null;

    if (options.raw === true || options.expectJSON === false)
      return row.body;

    return JSON.parse(row.body);
  }

  async merge(path, patch) {
    let key = normalizePath(path);
    return this._mergeWith(this.pool, key, patch);
  }

  async delete(path) {
    let key = normalizePath(path);
    let result = await this.pool.query('DELETE FROM documents WHERE path = $1', [ key ]);
    if (result.rowCount === 0)
      throw notFound(key);
  }

  // Keyset page over descendants ordered by updated_at DESC — the feed's
  // cursor vocabulary on the global route (§10.1). Range + glob + cursors
  // push fully into SQL (C collation bounds, LIKE from globToSQLLike — the
  // same safe shapes DESCENDANT_QUERY_GLOB already uses); LIMIT fetches one
  // past the ask so hasMore is honest.
  // COUNTS SQL PUSHDOWN (owner 2026-12-06: counts must aggregate in the
  // database — millions of frames expected). The type lives in the filename's
  // middle segment; split_part parses it natively. Range + glob + session
  // prefixes + type inclusion all push into SQL; empty clauses admit nothing
  // (admit-parity with the JS walker's Set membership checks).
  async countFrameDocumentTypes(options = {}) {
    const base = normalizePath(options.base || '/kikx/sessions');
    const prefixes = options.sessionPrefixes == null ? null : options.sessionPrefixes;
    const params = [];
    let clauses = [];

    if (Array.isArray(prefixes) && prefixes.length === 0) {
      clauses.push('0 = 1');
    } else {
      const rangeBase = Array.isArray(prefixes) && prefixes.length === 1 ? normalizePath(prefixes[0]) : base;
      params.push(...pathBounds(rangeBase));
      clauses.push('path COLLATE "C" >= $1', 'path COLLATE "C" < $2');
      if (Array.isArray(prefixes) && prefixes.length > 1) {
        const parts = prefixes.map((prefix) => {
          params.push(`${prefix}%`);
          return `path LIKE $${params.length} ESCAPE '\\'`;
        });
        clauses.push(`(${parts.join(' OR ')})`);
      }
      const globLike = globToSQLLike(options.glob);
      if (globLike) {
        params.push(globLike);
        clauses.push(`path COLLATE "C" LIKE $${params.length} ESCAPE '\\'`);
      }
    }

    const TYPE_EXPR = `split_part(split_part(path,'/',-1),'-',2)`;
    if (Array.isArray(options.types)) {
      if (options.types.length === 0) {
        clauses.push('0 = 1');
      } else {
        const parts = options.types.map((value) => {
          params.push(value);
          return `$${params.length}`;
        });
        clauses.push(`${TYPE_EXPR} IN (${parts.join(', ')})`);
      }
    }

    const sql = `SELECT ${TYPE_EXPR} AS type, count(*)::int AS n FROM documents WHERE ${clauses.join(' AND ')} GROUP BY 1`;
    const result = await this.pool.query(sql, params);
    return result.rows.map((row) => ({ type: row.type, n: Number(row.n) }));
  }

  async listByUpdated(prefix, options = {}) {
    const base = normalizePath(prefix);
    const params = [ ...pathBounds(base) ];
    const clauses = [ 'path COLLATE "C" >= $1', 'path COLLATE "C" < $2' ];

    const globLike = globToSQLLike(options.glob);
    if (globLike) {
      params.push(globLike);
      clauses.push(`path COLLATE "C" LIKE $${params.length} ESCAPE '\\'`);
    }
    if (options.before != null) {
      params.push(Number(options.before));
      clauses.push(`updated_at < $${params.length}`);
    }
    if (options.after != null) {
      params.push(Number(options.after));
      clauses.push(`updated_at > $${params.length}`);
    }

    const wantsLimit = Number.isFinite(options.limit);
    if (wantsLimit) {
      params.push(Math.floor(options.limit) + 1);
    }

    const sql = `SELECT path, updated_at FROM documents WHERE ${clauses.join(' AND ')} `
      + `ORDER BY updated_at DESC${wantsLimit ? ` LIMIT $${params.length}` : ''}`;
    const result = await this.pool.query(sql, params);

    let rows = result.rows.map((row) => ({
      path: row.path,
      // int8 columns arrive as strings from pg — the feed's cursors are numbers.
      updated_at: Number(row.updated_at) || 0,
    }));

    const hasMore = wantsLimit && rows.length > options.limit;
    if (hasMore)
      rows = rows.slice(0, options.limit);

    return { items: rows, hasMore };
  }

  // LIST SQL PUSHDOWN (2026-12-08): range + recursive + glob + basename order
  // + LIMIT + OFFSET all execute inside the database, so a page costs one
  // indexed range scan plus a bounded sort — never two full fetches of the
  // directory's entire path set. The cost this removes was measured live: a
  // 126,620-frame session paid a FIXED ~5.5s per frame-page request
  // (DESCENDANT_QUERY_GLOB has no LIMIT; selectDocumentPaths sorted and
  // paginate() sliced in JS afterwards), and the frame-counts walker re-ran
  // that fetch in 1,000-path pages — >120s, timing out. f211a644 pushed COUNTS
  // down; this is the PAGE half. Admission matches on the path RELATIVE to
  // the base — the exact string selectDocumentPaths feeds matchGlob — via
  // globToPGRegexSource, so parity with the shared reference is by
  // construction (spec/core/database/list-pushdown-spec.mjs pins it). On ANY
  // error the proven legacy path serves the answer instead (house pattern:
  // pushdown first, walker as fallback).
  async list(prefix, options = {}) {
    try {
      return await this._listPushdown(prefix, options);
    } catch (_error) {
      return await this._listLegacy(prefix, options);
    }
  }

  async _listPushdown(prefix, options = {}) {
    let base = normalizePath(prefix);
    let recursive = options.recursive === true;
    let glob = options.glob || '**';
    let offset = Number.isInteger(options.offset) && options.offset > 0 ? options.offset : 0;
    let limit = Number.isInteger(options.limit) && options.limit >= 0 ? options.limit : null;
    let includeTotal = options.includeTotal !== false;
    let descending = options.descending === true;
    let minBasename = typeof options.minBasename === 'string' && options.minBasename.trim() !== ''
      ? options.minBasename
      : null;
    let maxBasename = typeof options.maxBasename === 'string' && options.maxBasename.trim() !== ''
      ? options.maxBasename
      : null;
    // substr() is 1-based: skip `base` chars plus the '/' boundary, leaving
    // the same relative path selectDocumentPaths hands to matchGlob. The
    // literal is a runtime-computed NUMBER, never caller text.
    let relStart = base.length + 2;

    let params = [ ...pathBounds(base) ];
    let clauses = [ 'path COLLATE "C" >= $1', 'path COLLATE "C" < $2' ];
    let frameSessionSegment = sessionSegmentFromInteractionsPath(base);
    let frameGlobKind = frameSessionSegment && glob === '**/frames/*.json'
      ? 'frames'
      : frameSessionSegment && glob === '**/frames/*-CompactionFrame-*.json'
        ? 'compaction'
        : null;
    let globSource = globToPGRegexSource(glob);
    if (frameGlobKind === 'frames') {
      // Exact cheap equivalent of `**/frames/*.json` for a session
      // interactions tree: every path is under /frames/, and the parent
      // directory must be `frames` (no nested directories after it). This
      // avoids running a regex over 100k+ index entries during count/page
      // queries while matching the partial index predicate literally.
      clauses.push("path LIKE '/kikx/sessions/%/frames/%.json'");
      clauses.push("split_part(path, '/', -2) = 'frames'");
      params.push(frameSessionSegment);
      clauses.push(`split_part(path, '/', 4) = $${params.length}`);
    } else if (frameGlobKind === 'compaction') {
      clauses.push("path LIKE '/kikx/sessions/%/frames/%-CompactionFrame-%.json'");
      clauses.push("split_part(path, '/', -2) = 'frames'");
      clauses.push("strpos(split_part(path, '/', -1), '-CompactionFrame-') > 0");
      params.push(frameSessionSegment);
      clauses.push(`split_part(path, '/', 4) = $${params.length}`);
    } else if (globSource != null) {
      params.push(`^(?:${globSource})$`);
      clauses.push(`substr(path, ${relStart}) ~ $${params.length}`);
      if (base === '/kikx/sessions' && glob === '**/session.json') {
        // Match documents_session_manifest_idx's partial predicate literally;
        // the generic glob regex above still runs on the tiny result set.
        clauses.push("path ~ '^/kikx/sessions/[^/]+/session\\.json$'");
      }
    }
    if (!recursive)
      clauses.push(`substr(path, ${relStart}) NOT LIKE '%/%'`);
    if (minBasename != null) {
      params.push(minBasename);
      clauses.push(`split_part(path, '/', -1) COLLATE "C" >= $${params.length}`);
    }
    if (maxBasename != null) {
      params.push(maxBasename);
      clauses.push(`split_part(path, '/', -1) COLLATE "C" <= $${params.length}`);
    }

    let where = clauses.join(' AND ');
    // The count runs WITHOUT page clauses: `total` is the unconditional match
    // count (the paginate contract), independent of limit/offset. Callers
    // that only need a page (frame directory paging, latest-frame hydration)
    // pass includeTotal:false so they do not pay for a second scan/sort.
    let countRow = includeTotal
      ? (await this.pool.query(`SELECT count(*)::int AS n FROM documents WHERE ${where}`, params)).rows[0]
      : null;

    // Basename-then-path is compareByBasenameThenPath in SQL; COLLATE "C"
    // keeps byte order identical to the JS comparison (frame basenames are
    // ASCII by construction: order-prefix, type, uuid).
    let pageParams = [ ...params ];
    let direction = descending ? 'DESC' : 'ASC';
    let pageSql = `SELECT path FROM documents WHERE ${where} `
      + `ORDER BY split_part(path, '/', -1) COLLATE "C" ${direction}, path COLLATE "C" ${direction}`;
    if (limit != null) {
      pageParams.push(limit);
      pageSql += ` LIMIT $${pageParams.length}`;
    } else if (offset > 0) {
      pageSql += ' LIMIT ALL';
    }
    if (offset > 0) {
      pageParams.push(offset);
      pageSql += ` OFFSET $${pageParams.length}`;
    }

    let rows = (await this.pool.query(pageSql, pageParams)).rows;
    return {
      items: rows.map((row) => ({ path: row.path })),
      ...(includeTotal ? { total: Number(countRow?.n) || 0 } : {}),
    };
  }

  // The pre-pushdown path, kept verbatim as the fallback: fetch EVERY matching
  // path in C-collation order, then select + sort + slice in JS. Correct, but
  // O(directory) per call — exactly the cost this change removes.
  async _listLegacy(prefix, options = {}) {
    let base = normalizePath(prefix);
    let globLike = globToSQLLike(options.glob);
    let result = globLike
      ? await this.pool.query(DESCENDANT_QUERY_GLOB, [ ...pathBounds(base), globLike ])
      : await this.pool.query(DESCENDANT_QUERY, pathBounds(base));
    let matches = selectDocumentPaths(result.rows.map((row) => row.path), prefix, options);
    if (typeof options.minBasename === 'string' && options.minBasename.trim() !== '') {
      let min = options.minBasename;
      matches = matches.filter((path) => {
        let name = String(path).split('/').pop() || '';
        return name >= min;
      });
    }
    if (typeof options.maxBasename === 'string' && options.maxBasename.trim() !== '') {
      let max = options.maxBasename;
      matches = matches.filter((path) => {
        let name = String(path).split('/').pop() || '';
        return name <= max;
      });
    }
    if (options.descending === true)
      matches = matches.slice().reverse();
    let items = paginate(matches, options).map((key) => ({ path: key }));
    return {
      items,
      ...(options.includeTotal === false ? {} : { total: matches.length }),
    };
  }

  async *entries(prefix, options = {}) {
    let base = normalizePath(prefix);
    let recursive = options.recursive === true;
    let glob = options.glob || '**';
    let offset = Number.isInteger(options.offset) && options.offset > 0 ? options.offset : 0;
    let limit = Number.isInteger(options.limit) && options.limit >= 0 ? options.limit : null;

    let seen = 0;
    let yielded = 0;
    for await (let key of this._iteratePaths(base)) {
      let relative = relativePath(base, key);
      if (!recursive && relative.includes('/'))
        continue;
      if (!matchGlob(relative, glob))
        continue;

      if (seen++ < offset)
        continue;
      if (limit != null && yielded >= limit)
        return;

      yielded++;
      yield { path: key };
    }
  }

  async search(request = {}) {
    return searchDocuments(this.pool, request, { trigram: this.trigram });
  }

  async query(request = {}) {
    return queryDocuments(this.pool, request);
  }

  // Specialized boot-recovery lookup backed by documents_process_live_idx and
  // documents_process_pending_wake_idx. Returns null for non-default roots so
  // ProcessStore falls back to the generic structured query.
  async listProcessRecoveryPaths(rootPath = '/kikx') {
    if (normalizePath(rootPath) !== '/kikx')
      return null;
    let params = [ ...pathBounds('/kikx/sessions') ];
    let scope = 'path COLLATE "C" >= $1 AND path COLLATE "C" < $2 '
      + "AND path LIKE '/kikx/sessions/%/processes/%.json' AND raw = false ";
    let live = 'SELECT path FROM documents WHERE ' + scope
      + 'AND (body::jsonb -> \'status\') IN (\'"running"\'::jsonb, \'"suspended"\'::jsonb)';
    let pending = 'SELECT path FROM documents WHERE ' + scope
      + 'AND (body::jsonb -> \'wakeOnCompletion\') IS DISTINCT FROM \'null\'::jsonb '
      + 'AND (body::jsonb -> \'wakeFrameID\') = \'null\'::jsonb';
    let result = await this.pool.query(`(${live}) UNION (${pending})`, params);
    return result.rows.map((row) => row.path);
  }

  async getRanges(items, options = {}) {
    return fetchDocumentRanges((path) => this._readDocumentRow(path), items, options);
  }

  // Raw row reader for the shared range extractor: body text plus the metadata
  // the locator/range contract needs. Returns null for a missing document so
  // document-ranges.mjs can raise the driver-agnostic 404.
  async _readDocumentRow(path) {
    let row = (await this.pool.query('SELECT body, raw, updated_at FROM documents WHERE path = $1', [ path ])).rows[0];
    return row ?? null;
  }

  async getMany(paths) {
    let result = {};
    let requested = Array.isArray(paths) ? paths : [];
    if (requested.length === 0)
      return result;

    let keys = requested.map((path) => normalizePath(path));
    let uniqueKeys = [ ...new Set(keys) ];
    let rows = (await this.pool.query(
      'SELECT path, body FROM documents WHERE path = ANY($1::text[])',
      [ uniqueKeys ],
    )).rows;
    let byPath = new Map(rows.map((row) => [ row.path, row ]));

    for (let index = 0; index < requested.length; index++) {
      let key = keys[index];
      let row = byPath.get(key);
      if (!row)
        throw notFound(key);

      result[requested[index]] = { path: key, content: row.body };
    }

    return result;
  }

  async batch(operations) {
    if (!Array.isArray(operations))
      throw new TypeError('batch() operations must be an array');

    let client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      for (let operation of operations)
        await this._applyBatchOperation(client, operation);

      await client.query('COMMIT');
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (_rollbackError) {
        // The original failure is the one that matters; a rollback failure
        // means the transaction is already gone.
      }

      throw error;
    } finally {
      client.release();
    }

    return { applied: operations.length };
  }

  async _applyBatchOperation(client, operation) {
    if (!operation || typeof operation !== 'object')
      throw new TypeError('batch() operations must contain objects');

    let { type, path, body, options } = operation;
    if (type === 'put') {
      let key = normalizePath(path);
      let raw = options?.raw === true;
      await this._put(client, key, raw ? String(body ?? '') : JSON.stringify(body ?? null), raw);
      return;
    }

    if (type === 'merge')
      return this._mergeWith(client, normalizePath(path), body);

    if (type === 'delete') {
      let key = normalizePath(path);
      let result = await client.query('DELETE FROM documents WHERE path = $1', [ key ]);
      if (result.rowCount === 0)
        throw notFound(key);

      return;
    }

    throw new TypeError(`Unknown batch operation type: ${type}`);
  }

  async _put(client, key, text, raw) {
    let safe = toJsonbSafe(text, raw);
    await client.query(
      'INSERT INTO documents (path, body, raw, updated_at) VALUES ($1, $2, $3, $4) '
        + 'ON CONFLICT (path) DO UPDATE SET body = EXCLUDED.body, raw = EXCLUDED.raw, updated_at = EXCLUDED.updated_at',
      [ key, safe.text, safe.raw, Date.now() ],
    );
  }

  async _mergeWith(client, key, patch) {
    let row = (await client.query('SELECT body FROM documents WHERE path = $1', [ key ])).rows[0];
    if (!row)
      throw notFound(key);

    let merged = applyMergePatch(JSON.parse(row.body), patch);
    let safe = toJsonbSafe(JSON.stringify(merged ?? null), false);
    await client.query(
      'UPDATE documents SET body = $1, raw = $2, updated_at = $3 WHERE path = $4',
      [ safe.text, safe.raw, Date.now(), key ],
    );
    return merged;
  }

  // Page the ordered descendant keys so a consumer never materializes the whole
  // table (and can stop early after N yields).
  async *_iteratePaths(base) {
    let lastPath = null;
    while (true) {
      let params = [ ...pathBounds(base) ];
      let where = 'path COLLATE "C" >= $1 AND path COLLATE "C" < $2';
      if (lastPath != null) {
        params.push(lastPath);
        where += ` AND path COLLATE "C" > $${params.length}`;
      }
      params.push(STREAM_PAGE_SIZE);
      // Keyset paging: each page seeks past the previous last path instead of
      // re-scanning and discarding OFFSET rows (the old `OFFSET 5000, 10000...`
      // grew O(n^2) on large sessions).
      let result = await this.pool.query(
        `SELECT path FROM documents WHERE ${where} ORDER BY path COLLATE "C" LIMIT $${params.length}`,
        params,
      );
      for (let row of result.rows)
        yield row.path;

      if (result.rows.length < STREAM_PAGE_SIZE)
        return;

      lastPath = result.rows[result.rows.length - 1].path;
    }
  }
}

import { globToPGRegexSource, globToSQLLike } from './glob-sql.mjs';
// Re-export: the connection spec and older importers read it from here.
export { globToSQLLike };

function sessionSegmentFromInteractionsPath(base) {
  let match = /^\/kikx\/sessions\/([^/]+)\/interactions(?:$|\/)/.exec(base);
  return match ? match[1] : null;
}

function notFound(path) {
  return new DatabaseError(`Database document not found: ${path}`, { status: 404, code: 'not_found' });
}

// Resolve a pg Pool config from explicit options, plain `config`/`secrets`
// objects and/or a `postgres://` URL. Explicit fields win over the URL; missing
// fields fall back to URL values, then to the conventional defaults.
export function resolvePostgresConfig(options = {}) {
  let url = firstString([ options.url, options.config?.url, options.secrets?.url ]);
  let parsed = parsePostgresURL(url);

  let host = firstString([ options.host, options.config?.host, options.secrets?.host ]) || parsed?.host || '127.0.0.1';
  let port = firstInteger([ options.port, options.config?.port, options.secrets?.port ]) ?? parsed?.port ?? 5432;
  let database = firstString([ options.database, options.config?.database, options.secrets?.database ])
    || parsed?.database
    || 'postgres';
  let user = firstString([ options.user, options.config?.user, options.secrets?.user ]) || parsed?.user || 'postgres';
  let password = firstString([ options.password, options.config?.password, options.secrets?.password ])
    ?? parsed?.password;

  let ssl = resolveSSL(options);
  if (ssl === undefined)
    ssl = parsed?.ssl;

  let config = { host, port, database, user };
  if (password != null && password !== '')
    config.password = password;

  if (ssl !== undefined)
    config.ssl = ssl;

  return config;
}

function parsePostgresURL(value) {
  if (typeof value !== 'string' || !/^postgres(ql)?:\/\//i.test(value.trim()))
    return null;

  try {
    let url = new URL(value.trim());
    let pathname = url.pathname.replace(/^\//, '');
    return {
      host: url.hostname ? url.hostname.replace(/^\[|\]$/g, '') : undefined,
      port: url.port ? Number(url.port) : undefined,
      database: pathname ? decodeURIComponent(pathname) : undefined,
      user: url.username ? decodeURIComponent(url.username) : undefined,
      password: url.password ? decodeURIComponent(url.password) : undefined,
      ssl: normalizeSSL(url.searchParams.get('sslmode')),
    };
  } catch (_error) {
    return null;
  }
}

function resolveSSL(options) {
  for (let candidate of [ options.ssl, options.config?.ssl, options.secrets?.ssl ]) {
    let normalized = normalizeSSL(candidate);
    if (normalized !== undefined)
      return normalized;
  }

  return undefined;
}

function normalizeSSL(value) {
  if (value == null || value === '')
    return undefined;

  if (typeof value === 'boolean')
    return value;

  if (typeof value === 'object')
    return value;

  if (typeof value !== 'string')
    return undefined;

  let mode = value.trim().toLowerCase();
  if (mode === 'disable' || mode === 'allow' || mode === 'false' || mode === '0' || mode === 'no')
    return false;

  if (mode === 'verify-full' || mode === 'verify-ca')
    return true;

  return { rejectUnauthorized: false };
}

function firstString(values) {
  for (let value of values) {
    if (typeof value === 'string' && value.trim() !== '')
      return value.trim();
  }

  return undefined;
}

function firstInteger(values) {
  for (let value of values) {
    if (value === undefined || value === null || value === '')
      continue;

    let number = Number(value);
    if (Number.isInteger(number) && number > 0)
      return number;
  }

  return undefined;
}
