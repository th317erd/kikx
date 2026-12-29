'use strict';

// Performance remediation contract (2026-12-27 resource audit):
// - path-range list supports descending/minBasename/includeTotal:false for tail
//   hydration and page reads without the count query;
// - search uses a trigram-indexable ILIKE predicate (escaped literals);
// - structured queries use `raw = false` + bare jsonb field access so the
//   focus_todo_id expression index can match;
// - stream iteration uses keyset paging instead of OFFSET.

import assert from 'node:assert/strict';
import test from 'node:test';

import { PostgreSQLConnection } from '../../../src/core/database/postgresql-connection.mjs';
import { SQLiteConnection } from '../../../src/core/database/sqlite-connection.mjs';
import { queryDocuments, searchDocuments } from '../../../src/core/database/postgresql-search.mjs';

function fakePostgresPool(rowsForPage = []) {
  let queries = [];
  return {
    queries,
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (/count\(\*\)/i.test(sql))
        return { rows: [ { n: 1, total: 1 } ] };
      return { rows: rowsForPage };
    },
  };
}

test('sqlite list supports descending order, minBasename, and includeTotal:false', async () => {
  let db = new SQLiteConnection({ filename: ':memory:' });
  await db.connect();
  try {
    let base = '/kikx/sessions/s1/interactions/int/frames';
    for (let order of [ 1, 2, 3, 4, 5 ]) {
      let name = `${String(order).padStart(16, '0')}-UserMessage-f${order}.json`;
      await db.put(`${base}/${name}`, { id: `f${order}` });
    }
    let descending = await db.list('/kikx/sessions/s1', {
      recursive: true,
      glob: '**/frames/*.json',
      descending: true,
      includeTotal: false,
      limit: 2,
    });
    assert.deepEqual(descending.items.map((item) => item.path.split('/').pop().slice(-7)), [ 'f5.json', 'f4.json' ]);
    assert.equal('total' in descending, false, 'includeTotal:false skips the count result');

    let after = await db.list('/kikx/sessions/s1', {
      recursive: true,
      glob: '**/frames/*.json',
      minBasename: '0000000000000004',
    });
    assert.deepEqual(after.items.map((item) => item.path.split('/').pop().slice(-7)), [ 'f4.json', 'f5.json' ]);
    assert.equal(after.total, 2);

    let before = await db.list('/kikx/sessions/s1', {
      recursive: true,
      glob: '**/frames/*.json',
      descending: true,
      maxBasename: '0000000000000004',
      includeTotal: false,
      limit: 2,
    });
    assert.deepEqual(before.items.map((item) => item.path.split('/').pop().slice(-7)), [ 'f3.json', 'f2.json' ]);
    assert.equal('total' in before, false);
  } finally {
    await db.close();
  }
});

test('postgres list pushdown skips count when includeTotal:false and emits descending/minBasename SQL', async () => {
  let db = new PostgreSQLConnection({});
  let pool = fakePostgresPool([ { path: '/kikx/sessions/s1/interactions/i/frames/0000000000000005-UserMessage-f5.json' } ]);
  db.pool = pool;

  let result = await db._listPushdown('/kikx/sessions/s1', {
    recursive: true,
    glob: '**/frames/*.json',
    descending: true,
    includeTotal: false,
    minBasename: '0000000000000004',
  });

  assert.equal(result.items.length, 1);
  assert.equal('total' in result, false);
  assert.equal(pool.queries.length, 1, 'one page query, no count query');
  let { sql, params } = pool.queries[0];
  assert.match(sql, /ORDER BY split_part\(path, '\/', -1\) COLLATE "C" DESC, path COLLATE "C" DESC/);
  assert.match(sql, /split_part\(path, '\/', -1\) COLLATE "C" >= \$4/);
  assert.deepEqual(params.slice(-1), [ '0000000000000004' ]);
  assert.doesNotMatch(sql, /count\(\*\)/i);
});

test('postgres frame directory listing pins the session frame-order index predicate', async () => {
  let db = new PostgreSQLConnection({});
  let pool = fakePostgresPool([ { path: '/kikx/sessions/s1/interactions/i/frames/0000000000000005-UserMessage-f5.json' } ]);
  db.pool = pool;

  await db._listPushdown('/kikx/sessions/s1/interactions', {
    recursive: true,
    glob: '**/frames/*.json',
    descending: true,
    includeTotal: false,
    minBasename: '0000000000000004',
    limit: 10,
  });

  let { sql, params } = pool.queries[0];
  assert.match(sql, /path LIKE '\/kikx\/sessions\/%\/frames\/%.json'/);
  assert.match(sql, /split_part\(path, '\/', 4\) = \$\d+/);
  assert.equal(params.includes('s1'), true);
  assert.match(sql, /split_part\(path, '\/', -2\) = 'frames'/);
  assert.doesNotMatch(sql, /~ \$/);
  assert.match(sql, /ORDER BY split_part\(path, '\/', -1\) COLLATE "C" DESC, path COLLATE "C" DESC/);
});

test('postgres list pushdown supports inclusive maxBasename for before-cursor pages', async () => {
  let db = new PostgreSQLConnection({});
  let pool = fakePostgresPool([ { path: '/kikx/sessions/s1/interactions/i/frames/0000000000000003-UserMessage-f3.json' } ]);
  db.pool = pool;

  await db._listPushdown('/kikx/sessions/s1/interactions', {
    recursive: true,
    glob: '**/frames/*.json',
    descending: true,
    maxBasename: '0000000000000003',
    includeTotal: false,
    limit: 2,
  });

  let { sql, params } = pool.queries[0];
  assert.match(sql, /split_part\(path, '\/', -1\) COLLATE "C" <= \$\d+/);
  assert.equal(params.includes('0000000000000003'), true);
});

test('postgres compaction frame listing rides the compaction partial index predicate', async () => {
  let db = new PostgreSQLConnection({});
  let pool = fakePostgresPool([ { path: '/kikx/sessions/s1/interactions/i/frames/0000000000000005-CompactionFrame-c1.json' } ]);
  db.pool = pool;

  await db._listPushdown('/kikx/sessions/s1/interactions', {
    recursive: true,
    glob: '**/frames/*-CompactionFrame-*.json',
    descending: true,
    includeTotal: false,
    limit: 5,
  });

  let { sql, params } = pool.queries[0];
  assert.match(sql, /path LIKE '\/kikx\/sessions\/%\/frames\/%-CompactionFrame-%.json'/);
  assert.match(sql, /strpos\(split_part\(path, '\/', -1\), '-CompactionFrame-'\) > 0/);
  assert.match(sql, /split_part\(path, '\/', 4\) = \$\d+/);
  assert.equal(params.includes('s1'), true);
  assert.doesNotMatch(sql, /~ \$/);
});

test('scheduled-frame search matches the scheduledAt jsonb expression index', async () => {
  let pool = fakePostgresPool([]);
  await searchDocuments(pool, {
    path: '/kikx',
    where: {
      and: [
        { field: 'scheduledAt', op: 'gt', value: 0 },
        { not: { field: 'scheduledStatus', op: 'eq', value: 'fired' } },
        { not: { field: 'scheduledStatus', op: 'eq', value: 'cancelled' } },
      ],
    },
    limit: 500,
  });
  let count = pool.queries[0];
  let page = pool.queries[1];
  for (let { sql } of [ count, page ]) {
    assert.match(sql, /raw = false/);
    assert.match(sql, /\(body::jsonb -> 'scheduledAt'\) > \$\d+::jsonb/);
    assert.match(sql, /\(body::jsonb -> 'scheduledStatus'\)/);
  }
  assert.match(page.sql, /WITH candidates AS MATERIALIZED/);
});

test('structured query pathSuffix excludes huge raw sibling files before jsonb filters', async () => {
  let pool = fakePostgresPool([]);
  await queryDocuments(pool, {
    path: '/kikx/sessions/s1/processes',
    pathSuffix: '.json',
    where: { field: 'status', op: 'eq', value: 'running' },
  });
  let count = pool.queries[0];
  assert.match(count.sql, /path LIKE \$\d+ ESCAPE '\\'/);
  assert.equal(count.params.includes('%.json'), true);
  assert.ok(count.sql.indexOf('path LIKE') < count.sql.indexOf('(body::jsonb'),
    'path suffix filter is present so raw stdout siblings never reach jsonb evaluation');
});

test('postgres session manifest listing pins the session-manifest partial index', async () => {
  let db = new PostgreSQLConnection({});
  let pool = fakePostgresPool([ { path: '/kikx/sessions/s1/session.json' } ]);
  db.pool = pool;

  await db._listPushdown('/kikx/sessions', {
    recursive: true,
    glob: '**/session.json',
    limit: 50,
    offset: 0,
    includeTotal: false,
  });

  let { sql } = pool.queries[0];
  assert.match(sql, /path ~ '\^\/kikx\/sessions\/\[\^\/\]\+\/session\\\.json\$'/);
  assert.match(sql, /substr\(path, 16\) ~/);
});

test('postgres process recovery lookup matches partial index predicates', async () => {
  let db = new PostgreSQLConnection({});
  let pool = {
    queries: [],
    async query(sql, params = []) {
      this.queries.push({ sql, params });
      return { rows: [] };
    },
  };
  db.pool = pool;
  let paths = await db.listProcessRecoveryPaths('/kikx');
  assert.deepEqual(paths, []);
  assert.equal(pool.queries.length, 1);
  let { sql, params } = pool.queries[0];
  assert.match(sql, /path LIKE '\/kikx\/sessions\/%\/processes\/%.json'/);
  assert.match(sql, /raw = false/);
  assert.match(sql, /\(body::jsonb -> 'status'\) IN \('"running"'::jsonb, '"suspended"'::jsonb\)/);
  assert.match(sql, /\(body::jsonb -> 'wakeOnCompletion'\) IS DISTINCT FROM 'null'::jsonb/);
  assert.match(sql, /\(body::jsonb -> 'wakeFrameID'\) = 'null'::jsonb/);
  assert.deepEqual(params, [ '/kikx/sessions/', '/kikx/sessions0' ]);
  assert.equal(await db.listProcessRecoveryPaths('/other'), null);
});

test('postgres stream iteration uses keyset paging instead of OFFSET', async () => {
  let db = new PostgreSQLConnection({});
  let pool = {
    queries: [],
    async query(sql, params = []) {
      this.queries.push({ sql, params });
      return { rows: [ { path: '/kikx/sessions/s1/a.json' } ] };
    },
  };
  db.pool = pool;
  let paths = [];
  for await (let path of db._iteratePaths('/kikx/sessions/s1'))
    paths.push(path);
  assert.deepEqual(paths, [ '/kikx/sessions/s1/a.json' ]);
  assert.equal(pool.queries.length, 1);
  assert.doesNotMatch(pool.queries[0].sql, /OFFSET/i);
  assert.match(pool.queries[0].sql, /ORDER BY path COLLATE "C" LIMIT \$3/);
});

test('search uses an escaped ILIKE pattern for the trigram index while preserving similarity input', async () => {
  let pool = fakePostgresPool([]);
  await searchDocuments(pool, { path: '/kikx', query: '100%_done\\x' }, { trigram: true });
  let { sql, params } = pool.queries[1];
  assert.match(sql, /body ILIKE \$3 ESCAPE/);
  assert.doesNotMatch(sql, /strpos\(lower\(body\)/);
  assert.equal(params[2], '%100\\%\\_done\\\\x%', 'ILIKE wildcards and escape character are escaped');
  assert.equal(params[3], '100%_done\\x', 'similarity parameter stays the lowercased literal query');
  assert.equal(sql.includes('raw = false'), false, 'query-only search still includes raw documents');
  let count = pool.queries[0];
  assert.equal(count.params.length, 3, 'count query only binds the params its SQL references');
  assert.equal(count.params[2], '%100\\%\\_done\\\\x%');
});

test('structured query filters raw=false and uses a literal jsonb field expression for expression indexes', async () => {
  let pool = fakePostgresPool([]);
  await queryDocuments(pool, {
    path: '/kikx/sessions/s1',
    where: { field: 'focus_todo_id', op: 'eq', value: 'todo-1' },
  });
  let count = pool.queries[0];
  let page = pool.queries[1];
  for (let { sql, params } of [ count, page ]) {
    assert.match(sql, /raw = false/);
    assert.match(sql, /\(body::jsonb -> 'focus_todo_id'\)/);
    assert.doesNotMatch(sql, /CASE WHEN raw/);
    assert.equal(params.includes('focus_todo_id'), false, 'field name is SQL text, not a bound param');
  }
});
