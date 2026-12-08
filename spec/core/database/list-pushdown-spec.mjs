'use strict';

// LIST SQL PUSHDOWN (2026-12-08): driver `list()` must be O(page), not
// O(session). Miri's 126,620-frame session measured a FIXED ~5.5s per
// frame-page request because PostgreSQLConnection.list() fetched EVERY
// matching path (DESCENDANT_QUERY_GLOB, no LIMIT) and only then sorted and
// sliced in JS (selectDocumentPaths + paginate); the frame-counts walker
// re-ran that full fetch in 127 pages (>120s timeout). f211a644 pushed COUNTS
// into SQL; this spec pins the PAGE half: range + recursive + glob + order
// (basename, then path) + LIMIT + OFFSET must all happen inside the database,
// with the legacy JS walker absent.
//
// Three guarantees are asserted:
//   1. TRANSLATOR PARITY — globToPGRegexSource must decide admission exactly
//      like the shared matchGlob, including `*` never crossing `/`.
//   2. ANSWER PARITY — for a deliberately tricky corpus (cross-directory
//      basename ties, zero-padded order, regex specials, a `pathBounds`
//      sentinel sibling), every driver answer is deep-equal to the shared
//      reference (selectDocumentPaths + paginate over the same range).
//   3. MECHANISM — the pushdown must actually serve: sqlite must not touch
//      `_queryPaths` (the legacy full-range walker), and PostgreSQL must issue
//      the count + basename-ordered page query instead of one unbounded
//      DESCENDANT_QUERY. Answer parity alone could never fail here: the legacy
//      path already satisfied the contract. What was wrong was its COST.

import assert from 'node:assert/strict';
import test from 'node:test';

import { PostgreSQLConnection } from '../../../src/core/database/postgresql-connection.mjs';
import { SQLiteConnection } from '../../../src/core/database/sqlite-connection.mjs';
import {
  matchGlob,
  normalizePath,
  paginate,
  pathBounds,
  relativePath,
  selectDocumentPaths,
} from '../../../src/core/database/document-utils.mjs';
import { globToPGRegexSource } from '../../../src/core/database/glob-sql.mjs';

// `[::1]` avoids the owner's SSH tunnel that occupies 127.0.0.1:55432.
const TEST_URL = process.env.KIKX_TEST_PG_URL || 'postgres://postgres@[::1]:55432/postgres';

const SESSION = '/kikx/sessions/aaa31337-7f4a-4684-aa85-e13eb03b6de0';
// Upper sentinel of pathBounds(SESSION) is `${SESSION}0` — this sibling must
// never leak into a listing of SESSION.
const SENTINEL_TWIN = `${SESSION}0copy`;
const OTHER_SESSION = '/kikx/sessions/bbb00000-0000-0000-0000-000000000000';

function corpus() {
  return [
    `${SESSION}/session.json`,
    `${SESSION}/interactions/2026-12-08/frames/00001-ToolCall-aa.json`,
    `${SESSION}/interactions/2026-12-08/frames/00002-AgentMessage-bb.json`,
    `${SESSION}/interactions/2026-12-08/frames/00100-ToolResult-cc.json`,
    // Zero-padded vs unpadded, same directory: byte order, not numeric.
    `${SESSION}/interactions/2026-12-08/frames/9.json`,
    `${SESSION}/interactions/2026-12-08/frames/10.json`,
    // Regex specials that a translator must escape literally.
    `${SESSION}/interactions/2026-12-08/frames/a+b[1].json`,
    `${SESSION}/interactions/2026-12-08/frames/.hidden.json`,
    // Cross-directory basename tie: `9.json` twice; tiebreak is full path.
    `${SESSION}/interactions/2026-12-08/frames/x/9.json`,
    `${SESSION}/interactions/2026-12-09/frames/00001-ToolCall-dd.json`,
    `${SESSION}/interactions/frames/single/00001-AgentMessage-ee.json`,
    `${SESSION}/interactions/notes.txt`,
    `${SESSION}/interactions/nested deep/frames/00001-ToolCall ff.json`,
    `${SENTINEL_TWIN}/interactions/2026-12-08/frames/00001-ToolCall-zz.json`,
    `${OTHER_SESSION}/interactions/2026-12-08/frames/00001-ToolCall-oo.json`,
  ];
}

const GLOBS = [
  undefined,
  '**',
  '',
  '*.json',
  '*/*.json',
  '**/frames/*.json',
  'frames/*',
  '2026-12-08/**',
  '**/9.json',
  '*_2026*.json',
  'nested*/frames/00001*.json',
  'a+b[1].json',
  'notes.txt',
  '**/frames/**',
  'x/**/**',
];

const PAGES = [
  {},
  { limit: 10 },
  { limit: 10, offset: 5 },
  { limit: 0 },
  { offset: 5 },
  { limit: 5, offset: 999 },
  { limit: 3, offset: 2 },
];

const RECURSIVE_MODES = [ undefined, true ];

function optionsFor(glob, page, recursive) {
  return {
    ...page,
    ...(glob === undefined ? {} : { glob }),
    ...(recursive === undefined ? {} : { recursive }),
  };
}

// The reference implementation: exactly what the legacy JS path computed —
// range (pathBounds, ASCII corpus so byte order equals JS string order), then
// selectDocumentPaths (boundary + recursive + matchGlob, basename-then-path
// sort), then paginate.
function referenceList(paths, prefix, options) {
  let base = normalizePath(prefix);
  let [ lower, upper ] = pathBounds(base);
  let ranged = paths.filter((key) => key !== base && key >= lower && key < upper);
  let matches = selectDocumentPaths(ranged, prefix, options);
  return {
    items: paginate(matches, options).map((path) => ({ path })),
    total: matches.length,
  };
}

async function seed(driver, paths) {
  for (let path of paths)
    await driver.put(path, '{}');
}

function eachCase() {
  let cases = [];
  for (let glob of GLOBS) {
    for (let page of PAGES) {
      for (let recursive of RECURSIVE_MODES)
        cases.push(optionsFor(glob, page, recursive));
    }
  }

  return cases;
}

// ---------------------------------------------------------------------------
// 1. Translator parity (no database needed): the PG regex source must decide
//    exactly like matchGlob for every corpus relative path × glob.
// ---------------------------------------------------------------------------
test('globToPGRegexSource admits exactly what matchGlob admits', () => {
  let paths = corpus();
  let relatives = paths
    .filter((key) => key.startsWith(`${SESSION}/`))
    .map((key) => relativePath(SESSION, key));

  for (let glob of GLOBS) {
    let source = globToPGRegexSource(glob);
    let referenceGlob = glob || '**';
    if (glob === undefined || glob === '**' || glob === '') {
      assert.equal(source, null, `unconstrained glob ${JSON.stringify(glob)} needs no regex`);
      continue;
    }

    let regex = new RegExp(`^(?:${source})$`);
    for (let relative of relatives) {
      assert.equal(
        regex.test(relative),
        matchGlob(relative, referenceGlob),
        `regex vs matchGlob disagree for glob ${JSON.stringify(glob)} on ${JSON.stringify(relative)}`,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// 2. sqlite: parity + mechanism.
// ---------------------------------------------------------------------------
test('sqlite list() pushdown: answer parity with the JS reference', async (t) => {
  let driver = new SQLiteConnection({ filename: ':memory:' });
  await driver.connect();
  try {
    let paths = corpus();
    await seed(driver, paths);

    for (let options of eachCase()) {
      await t.test(JSON.stringify(options), async () => {
        let actual = await driver.list(SESSION, options);
        let expected = referenceList(paths, SESSION, options);
        assert.deepEqual(actual, expected);
      });
    }
  } finally {
    await driver.close();
  }
});

test('sqlite list() serves pages without the legacy _queryPaths walker', async () => {
  let driver = new SQLiteConnection({ filename: ':memory:' });
  await driver.connect();
  try {
    await seed(driver, corpus());

    let calls = 0;
    let original = driver._queryPaths.bind(driver);
    driver._queryPaths = (...args) => {
      calls++;
      return original(...args);
    };

    try {
      await driver.list(SESSION, { glob: '**/frames/*.json', limit: 5, offset: 5 });
      await driver.list(SESSION, { recursive: true });
      await driver.list(SESSION, {});
    } finally {
      driver._queryPaths = original;
    }

    assert.equal(calls, 0, 'the legacy full-range walker must not run — the pushdown owns list()');
  } finally {
    await driver.close();
  }
});

// ---------------------------------------------------------------------------
// 3. PostgreSQL: parity + mechanism (skips cleanly without a test cluster).
// ---------------------------------------------------------------------------
async function probePostgres() {
  try {
    let { Client } = await import('pg');
    let client = new Client({ connectionString: TEST_URL, connectionTimeoutMillis: 2000 });
    await client.connect();
    await client.query('SELECT 1');
    await client.end();
    return true;
  } catch (_error) {
    return false;
  }
}

let pgAvailable = await probePostgres();

test('postgresql list() pushdown', { skip: pgAvailable ? false : 'PostgreSQL test cluster unavailable' }, async (t) => {
  let bootstrap = new PostgreSQLConnection({ url: TEST_URL });
  await bootstrap.connect();
  try {
    let paths = corpus();
    // Isolate: drop any rows this spec's paths could collide with from a prior run.
    for (let path of paths) {
      try {
        await bootstrap.delete(path);
      } catch (_error) {
        // Missing row is fine.
      }
    }

    await seed(bootstrap, paths);

    await t.test('answer parity with the JS reference', async (t) => {
      for (let options of eachCase()) {
        await t.test(JSON.stringify(options), async () => {
          let actual = await bootstrap.list(SESSION, options);
          let expected = referenceList(paths, SESSION, options);
          assert.deepEqual(actual, expected);
        });
      }
    });

    await t.test('mechanism: count + basename-ordered page query, no unbounded DESCENDANT fetch', async () => {
      let sqls = [];
      let original = bootstrap.pool.query.bind(bootstrap.pool);
      bootstrap.pool.query = (text, params) => {
        sqls.push(text);
        return original(text, params);
      };

      try {
        let result = await bootstrap.list(SESSION, { glob: '**/frames/*.json', limit: 5, offset: 5 });
        assert.ok(result.items.length <= 5, 'page honours limit');
      } finally {
        bootstrap.pool.query = original;
      }

      assert.ok(
        sqls.some((sql) => sql.includes('count(*)')),
        `list() must ask the database for the total (got: ${JSON.stringify(sqls)})`,
      );
      assert.ok(
        sqls.some((sql) => sql.includes('split_part') && sql.includes('LIMIT')),
        `list() must page with basename-ordered LIMIT/OFFSET SQL (got: ${JSON.stringify(sqls)})`,
      );
    });
  } finally {
    await bootstrap.close();
  }
});
