'use strict';

import {
  matchGlob,
  normalizePath,
  paginate,
  pathBounds,
  relativePath,
  selectDocumentPaths,
} from './document-utils.mjs';
import { globToPGRegexSource, globToSQLLike } from './glob-sql.mjs';

const DESCENDANT_QUERY = 'SELECT path FROM documents WHERE path COLLATE "C" >= $1 AND path COLLATE "C" < $2 ORDER BY path COLLATE "C"';
const DESCENDANT_QUERY_GLOB = 'SELECT path FROM documents WHERE path COLLATE "C" >= $1 AND path COLLATE "C" < $2 AND path COLLATE "C" LIKE $3 ESCAPE \'\\\' ORDER BY path COLLATE "C"';
const STREAM_PAGE_SIZE = 500;

const postgresListMethods = {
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
  },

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
  },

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
  },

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
        clauses.push("path LIKE '/kikx/sessions/%/session.json'");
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
  },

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
  },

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
  },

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
  },
};

function sessionSegmentFromInteractionsPath(base) {
  let match = /^\/kikx\/sessions\/([^/]+)\/interactions(?:$|\/)/.exec(base);
  return match ? match[1] : null;
}

export function installPostgresListMethods(prototype) {
  for (let [name, method] of Object.entries(postgresListMethods)) {
    Object.defineProperty(prototype, name, {
      value: method,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }
}
