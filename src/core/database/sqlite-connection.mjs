'use strict';

import { DATABASE_PATH_PATH } from '../config/config-paths.mjs';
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
import { fetchDocumentRanges } from './document-ranges.mjs';
import { globToSQLLike } from './glob-sql.mjs';
import { frameTypeFromPath } from '../../shared/frame-feed-core.mjs';
import { scanQuery, scanSearch } from './scan-search.mjs';

const CREATE_DOCUMENTS_TABLE = [
  'CREATE TABLE IF NOT EXISTS documents (',
  '  path TEXT PRIMARY KEY,',
  '  body TEXT NOT NULL,',
  '  raw INTEGER NOT NULL DEFAULT 0,',
  '  updated_at INTEGER NOT NULL DEFAULT 0',
  ')',
].join('\n');

const DEFAULT_FILENAME = ':memory:';
const DESCENDANT_QUERY = 'SELECT path FROM documents WHERE path >= ? AND path < ?';

// SQLite driver built on Node's bundled `node:sqlite` (`DatabaseSync`). The
// module is imported lazily inside connect() so booting an AeorDB-backed server
// never loads the experimental SQLite module (and never prints its warning).
export class SQLiteConnection extends DatabaseConnectionBase {
  static driverID = 'sqlite';
  static displayName = 'SQLite';
  static description = 'Document store backed by a local SQLite database.';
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
      name: 'filename',
      label: 'filename',
      type: 'text',
      required: false,
      help: 'SQLite database file path or sqlite: URL (defaults to :memory:)',
    },
  ];
  static configKeys = [ DATABASE_PATH_PATH ];
  // SQLite gives us real transactions, so batch() is genuinely all-or-nothing.
  static batchAtomicity = 'atomic';

  constructor(options = {}) {
    super(options);
    this.filename = resolveSQLiteFilename(options);
    this.sqlite = null;
  }

  async connect() {
    if (this._connected)
      return this;

    try {
      let { DatabaseSync } = await import('node:sqlite');
      this.sqlite = new DatabaseSync(this.filename);
      this.sqlite.exec(CREATE_DOCUMENTS_TABLE);
      // Feed keyset index (filter-system plan §10.1, measured 0.4ms vs 39ms):
      // newest-first paging with updated_at cursors rides this directly.
      // Ensure-at-connect IS the migration for core schema (house pattern).
      this.sqlite.exec('CREATE INDEX IF NOT EXISTS documents_updated_at_idx ON documents (updated_at DESC)');
      this._connected = true;
      return this;
    } catch (error) {
      this.sqlite = null;
      this._connected = false;
      throw error;
    }
  }

  async close() {
    this.sqlite?.close();
    this.sqlite = null;
    this._connected = false;
  }

  // SQLite indexes a JSON field directly through JSON1, which is what lets this
  // driver honour a plugin's scalar index instead of scanning. The index is
  // partial on `raw = 0` so it covers exactly the document rows the driver
  // stores, mirroring the PostgreSQL driver's expression index.
  async ensureScalarIndex(name) {
    let field = String(name || '').trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(field))
      throw new TypeError(`invalid scalar index name: ${name}`);
    if (!this.sqlite)
      return { applied: false, driver: SQLiteConnection.driverID, name: field, reason: 'not connected' };

    let indexName = `documents_${field}_idx`;
    // `field` is the only interpolated value and is validated to an identifier
    // shape above, so the DDL cannot be redirected by a caller-supplied name.
    this.sqlite.exec(
      `CREATE INDEX IF NOT EXISTS ${indexName} ON documents (json_extract(body, '$${field}')) WHERE raw = 0`,
    );
    return { applied: true, driver: SQLiteConnection.driverID, name: field, indexName };
  }

  async put(path, body, options = {}) {
    let key = normalizePath(path);
    let raw = options.raw === true;
    let text = raw ? String(body ?? '') : JSON.stringify(body ?? null);
    this.sqlite.prepare('INSERT OR REPLACE INTO documents (path, body, raw, updated_at) VALUES (?, ?, ?, ?)')
      .run(key, text, raw ? 1 : 0, Date.now());
    return { path: key };
  }

  async get(path, options = {}) {
    let key = normalizePath(path);
    let row = this.sqlite.prepare('SELECT body FROM documents WHERE path = ?').get(key);
    if (!row)
      return null;

    if (options.raw === true)
      return row.body;

    return JSON.parse(row.body);
  }

  async merge(path, patch) {
    let key = normalizePath(path);
    let row = this.sqlite.prepare('SELECT body FROM documents WHERE path = ?').get(key);
    if (!row)
      throw notFound(key);

    let current = JSON.parse(row.body);
    let merged = applyMergePatch(current, patch);
    this.sqlite.prepare('UPDATE documents SET body = ?, raw = 0, updated_at = ? WHERE path = ?')
      .run(JSON.stringify(merged ?? null), Date.now(), key);
    return merged;
  }

  async delete(path) {
    let key = normalizePath(path);
    let result = this.sqlite.prepare('DELETE FROM documents WHERE path = ?').run(key);
    if (result.changes === 0)
      throw notFound(key);
  }

  async getMany(paths) {
    let result = {};
    let select = this.sqlite.prepare('SELECT body, raw, updated_at FROM documents WHERE path = ?');
    for (let path of paths) {
      let key = normalizePath(path);
      let row = select.get(key);
      if (!row)
        throw notFound(key);

      result[path] = {
        path: key,
        content: row.body,
        raw: row.raw === 1,
        updated_at: Number(row.updated_at),
      };
    }

    return result;
  }

  // Keyset page over descendants ordered by updated_at DESC — the feed's
  // cursor vocabulary (§10.1: before/after are updated_at values on the
  // COUNTS SQL PUSHDOWN (owner 2026-12-06): aggregate per-frame-type counts
  // inside sqlite. node:sqlite has no split_part, so a registered UDF parses
  // the filename with the SAME shared classifier the walker uses — classification
  // parity by construction. Range + glob-LIKE + session prefixes + type
  // inclusion all push into SQL; empty clauses admit nothing (Set-parity).
  async countFrameDocumentTypes(options = {}) {
    const base = normalizePath(options.base || '/kikx/sessions');
    const prefixes = options.sessionPrefixes == null ? null : options.sessionPrefixes;
    this._ensureFrameTypeFunction();

    const params = [];
    let clauses = [];
    if (Array.isArray(prefixes) && prefixes.length === 0) {
      clauses.push('0 = 1');
    } else {
      const rangeBase = Array.isArray(prefixes) && prefixes.length === 1 ? normalizePath(prefixes[0]) : base;
      params.push(...pathBounds(rangeBase));
      clauses.push('path >= ?', 'path < ?');
      if (Array.isArray(prefixes) && prefixes.length > 1) {
        const parts = prefixes.map((prefix) => {
          params.push(`${prefix}%`);
          return 'path LIKE ? ESCAPE \'\\\'';
        });
        clauses.push(`(${parts.join(' OR ')})`);
      }
      const globLike = globToSQLLike(options.glob);
      if (globLike) {
        params.push(globLike);
        clauses.push(`path LIKE ? ESCAPE \'\\\'`);
      }
    }

    if (Array.isArray(options.types)) {
      if (options.types.length === 0) {
        clauses.push('0 = 1');
      } else {
        for (const value of options.types)
          params.push(value);
        clauses.push(`kikx_frame_type(path) IN (${options.types.map(() => '?').join(', ')})`);
      }
    }

    const rows = this.sqlite
      .prepare(`SELECT kikx_frame_type(path) AS type, count(*) AS n FROM documents WHERE ${clauses.join(' AND ')} GROUP BY 1`)
      .all(...params);
    return rows.map((row) => ({ type: row.type, n: Number(row.n) }));
  }

  // node:sqlite has no built-in filename parser; register the shared path
  // classifier once per connection (double-registration throws — swallow it).
  _ensureFrameTypeFunction() {
    if (this._frameTypeFn === true)
      return;

    try {
      this.sqlite.function('kikx_frame_type', (path) => frameTypeFromPath(String(path ?? '')));
    } catch {
      // Already registered on this connection.
    }
    this._frameTypeFn = true;
  }

  // node:sqlite has no regex/glob operator and no split_part; register the two
  // shared helpers the LIST pushdown needs once per connection (same
  // double-registration guard as kikx_frame_type). Glob admission wraps the
  // SAME shared matchGlob the reference implementation calls, so parity is by
  // construction rather than by a second glob dialect.
  _ensureGlobFunctions() {
    if (this._globFns === true)
      return;

    try {
      this.sqlite.function('kikx_glob_match', (relative, pattern) =>
        matchGlob(String(relative ?? ''), String(pattern ?? '')) ? 1 : 0);
      this.sqlite.function('kikx_basename', (path) => {
        let value = String(path ?? '');
        return value.slice(value.lastIndexOf('/') + 1);
      });
    } catch {
      // Already registered on this connection.
    }
    this._globFns = true;
  }

  // global route). Glob is filtered in JS like entries() does; rows are
  // bounded by the range + cursors, so the working set is a candidate page,
  // not the table. hasMore = more rows existed past the post-glob slice.
  async listByUpdated(prefix, options = {}) {
    if (!this.sqlite)
      throw new Error('not connected');

    const base = normalizePath(prefix);
    const params = [ ...pathBounds(base) ];
    // NOTE: DESCENDANT_QUERY projects only `path` — this query must project
    // updated_at too or every cursor/order value arrives as undefined.
    let sql = 'SELECT path, updated_at FROM documents WHERE path >= ? AND path < ?';
    if (options.before != null) {
      params.push(Number(options.before));
      sql += ' AND updated_at < ?';
    }
    if (options.after != null) {
      params.push(Number(options.after));
      sql += ' AND updated_at > ?';
    }
    sql += ' ORDER BY updated_at DESC';

    let rows = this.sqlite.prepare(sql).all(...params).map((row) => ({
      path: row.path,
      updated_at: Number(row.updated_at) || 0,
    }));

    if (typeof options.glob === 'string' && options.glob !== '') {
      const glob = options.glob;
      rows = rows.filter((row) => matchGlob(relativePath(base, row.path), glob));
    }

    let hasMore = Number.isFinite(options.limit) && rows.length > options.limit;
    if (hasMore)
      rows = rows.slice(0, options.limit);

    return { items: rows, hasMore };
  }

  // LIST SQL PUSHDOWN (2026-12-08): range + recursive + glob + basename order
  // + LIMIT/OFFSET execute inside sqlite, so list() is O(page), not
  // O(directory) — the same fix the PostgreSQL driver carries (measured there:
  // a 126,620-frame session paid a fixed ~5.5s per page through the legacy
  // full-range walker). Glob admission runs through a registered UDF wrapping
  // the shared matchGlob — parity by construction — and basename order through
  // a basename UDF (node:sqlite has no split_part). SQLite TEXT compares by
  // UTF-8 bytes, matching the JS comparison for the ASCII basenames the frame
  // store produces. On ANY error the proven legacy path answers instead.
  async list(prefix, options = {}) {
    try {
      return this._listPushdown(prefix, options);
    } catch (_error) {
      return this._listLegacy(prefix, options);
    }
  }

  _listPushdown(prefix, options = {}) {
    if (!this.sqlite)
      throw new Error('not connected');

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
    this._ensureGlobFunctions();

    let params = [ ...pathBounds(base) ];
    let clauses = [ 'path >= ?', 'path < ?' ];
    params.push(relStart, glob);
    clauses.push('kikx_glob_match(substr(path, ?), ?) = 1');
    if (!recursive) {
      params.push(relStart);
      clauses.push('substr(path, ?) NOT LIKE \'%/%\'');
    }
    if (minBasename != null) {
      params.push(minBasename);
      clauses.push('kikx_basename(path) >= ?');
    }
    if (maxBasename != null) {
      params.push(maxBasename);
      clauses.push('kikx_basename(path) <= ?');
    }

    let where = clauses.join(' AND ');
    // The count runs WITHOUT page clauses: `total` is the unconditional match
    // count (the paginate contract), independent of limit/offset. Page-only
    // callers pass includeTotal:false to avoid the extra scan.
    let total = null;
    if (includeTotal) {
      let countRow = this.sqlite.prepare(`SELECT count(*) AS n FROM documents WHERE ${where}`).get(...params);
      total = Number(countRow?.n) || 0;
    }

    // Basename-then-path is compareByBasenameThenPath in SQL.
    let pageParams = [ ...params ];
    let direction = descending ? 'DESC' : 'ASC';
    let pageSql = `SELECT path FROM documents WHERE ${where} ORDER BY kikx_basename(path) ${direction}, path ${direction} LIMIT ?`;
    pageParams.push(limit == null ? -1 : limit); // -1 = no limit (sqlite needs a LIMIT before OFFSET)
    if (offset > 0) {
      pageParams.push(offset);
      pageSql += ' OFFSET ?';
    }

    let rows = this.sqlite.prepare(pageSql).all(...pageParams);
    return {
      items: rows.map((row) => ({ path: row.path })),
      ...(includeTotal ? { total } : {}),
    };
  }

  // The pre-pushdown path, kept verbatim as the fallback: fetch the whole
  // range, then select + sort + slice in JS. Correct, but O(directory) per
  // call — exactly the cost this change removes.
  _listLegacy(prefix, options = {}) {
    let base = normalizePath(prefix);
    let matches = selectDocumentPaths(this._queryPaths(base), prefix, options);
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
    for (let row of this.sqlite.prepare(DESCENDANT_QUERY).iterate(...pathBounds(base))) {
      let key = row.path;
      let relative = relativePath(base, key);
      if (!recursive && relative.includes('/'))
        continue;
      if (!matchGlob(relative, glob))
        continue;

      if (seen++ < offset)
        continue;
      if (limit != null && yielded >= limit)
        break;

      yielded++;
      yield { path: key };
    }
  }

  // SQLite has no searchable text index, so search/query/ranges run over the
  // shared streaming scan fallback. Candidate narrowing is the indexed path
  // range scan in entries(); matching and locator construction happen in JS.
  async search(request = {}) {
    return scanSearch(this, request);
  }

  async query(request = {}) {
    return scanQuery(this, request);
  }

  async getRanges(items, options = {}) {
    return fetchDocumentRanges((path) => this._readDocumentRow(path), items, options);
  }

  async _readDocumentRow(path) {
    let row = this.sqlite.prepare('SELECT body, raw, updated_at FROM documents WHERE path = ?').get(path);
    if (!row)
      return null;

    return { body: row.body, raw: row.raw === 1, updated_at: Number(row.updated_at) };
  }

  async batch(operations) {
    if (!Array.isArray(operations))
      throw new TypeError('batch() operations must be an array');

    this.sqlite.exec('BEGIN');
    try {
      for (let operation of operations)
        await this._applyBatchOperation(operation);

      this.sqlite.exec('COMMIT');
    } catch (error) {
      try {
        this.sqlite.exec('ROLLBACK');
      } catch (_rollbackError) {
        // The original failure is the one that matters; a rollback failure
        // means the transaction is already gone.
      }

      throw error;
    }

    return { applied: operations.length };
  }

  async _applyBatchOperation(operation) {
    if (!operation || typeof operation !== 'object')
      throw new TypeError('batch() operations must contain objects');

    let { type, path, body, options } = operation;
    if (type === 'put')
      return this.put(path, body, options);
    if (type === 'merge')
      return this.merge(path, body);
    if (type === 'delete')
      return this.delete(path);

    throw new TypeError(`Unknown batch operation type: ${type}`);
  }

  // Loads the descendant keys under a normalized prefix with a single indexed
  // range scan (`pathBounds(prefix)`), then sorts in JS for the stable basename
  // order the contract requires.
  _queryPaths(base) {
    return this.sqlite.prepare(DESCENDANT_QUERY)
      .all(...pathBounds(base))
      .map((row) => row.path);
  }
}

function notFound(path) {
  return new DatabaseError(`Database document not found: ${path}`, { status: 404, code: 'not_found' });
}

// Accepts a plain filesystem path, `:memory:` or a `sqlite:` URL:
//   sqlite::memory:   -> :memory:
//   sqlite:///abs/path -> /abs/path
//   sqlite:rel/path    -> rel/path
// An http(s) URL is ignored: it is the AeorDB base URL threaded through the
// generic createServer options, not a SQLite target.
export function resolveSQLiteFilename(options = {}) {
  let candidates = [
    options.filename,
    options.url,
    options.config?.filename,
    options.secrets?.filename,
  ];

  for (let candidate of candidates) {
    let target = parseSQLiteTarget(candidate);
    if (target != null)
      return target;
  }

  return DEFAULT_FILENAME;
}

function parseSQLiteTarget(value) {
  if (typeof value !== 'string')
    return null;

  let target = value.trim();
  if (target === '')
    return null;

  if (target === DEFAULT_FILENAME)
    return DEFAULT_FILENAME;

  if (!target.startsWith('sqlite:')) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target))
      return null;

    return target;
  }

  let rest = target.slice('sqlite:'.length);
  if (rest === '' || rest === DEFAULT_FILENAME)
    return DEFAULT_FILENAME;

  if (rest.startsWith('///'))
    return rest.slice(2);

  if (rest.startsWith('//'))
    return rest.slice(2);

  return rest;
}
