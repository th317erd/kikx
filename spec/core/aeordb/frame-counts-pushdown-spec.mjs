'use strict';

// COUNTS PUSHDOWN, second doorway (2026-12-08): GET /frame-counts used the
// probe + 1,000-path JS walker while the ALREADY-PROVEN countFrameDocumentTypes
// aggregate (frame-feed-counts-pushdown-spec, owner ruling 2026-12-06) was only
// wired into the frame-feed counts route. Measured on atlas: 127,606 frames
// paid 112s paging 128 directory listings (~880ms/page) to classify paths the
// database could have grouped in one round trip.
//
// These tests pin, failing-first:
//   1. PARITY — SQL counts deep-equal the walker's full result (counts,
//      total, scanned, truncated) for a mixed two-session seed;
//   2. PUSHDOWN USED — listDirectory is NOT touched when the driver can count;
//   3. FALLBACK — a driver without the method still serves exact counts
//      through the walker;
//   4. ERROR FALLBACK — a countFrameDocumentTypes that throws degrades
//      silently to the walker instead of failing the request;
//   5. EMPTY — an empty session returns the walker's exact zero semantics
//      (pushdown rows === 0 must not invent a different empty shape);
//   6. MEASURED — on a seeded 30k-frame session the SQL aggregate beats the
//      walker (the number is printed for the record).

import assert from 'node:assert/strict';
import test from 'node:test';

import { SQLiteConnection } from '../../../src/core/database/sqlite-connection.mjs';
import { countSessionFrames } from '../../../src/core/aeordb/frame-store-window-scan.mjs';

const INTERACTIONS = '/kikx/sessions/s1/interactions';
const LIST_OPTIONS = { depth: -1, glob: '**/frames/*.json' };

function framePath(sessionID, order, type) {
  return `/kikx/sessions/${sessionID}/interactions/i1/frames/${String(order).padStart(7, '0')}-${type}-f${order}.json`;
}

// The mixed universe the walker classified live, plus the edges: a
// never-visible type, a non-frame document outside the glob, two sessions
// (s1's counts must not leak s2's frames even though the probe is per-path).
const SEED = [
  [ 's1', 1, 'UserMessage' ],
  [ 's1', 2, 'UserMessage' ],
  [ 's1', 3, 'AgentMessage' ],
  [ 's1', 4, 'AgentProgress' ],
  [ 's1', 5, 'Question' ],
  [ 's1', 6, 'Question' ],
  [ 's1', 7, 'ShellToolFrame' ],
  [ 's1', 8, 'CommandResult' ],
  [ 's1', 9, 'CompactionFrame' ],
  [ 's1', 10, 'Session' ],
  [ 's1', 11, 'MessageDone' ],
  [ 's2', 1, 'UserMessage' ],
  [ 's2', 2, 'Question' ],
  [ 's2', 3, 'EndTurnToolFrame' ],
];

async function seed(db, rows = SEED) {
  for (const [ sessionID, order, type ] of rows)
    await db.put(framePath(sessionID, order, type), { marker: type });
  await db.put('/kikx/other/noise.json', { marker: 'noise' });
}

// The store shape countSessionFrames consumes: the driver as `aeordb`, and a
// paged listDirectoryPaths exactly like frame-store-commit's (the walker's
// only other collaborator). Paths flow through the instrumented aeordb so the
// spec can count which doorway served.
function makeStore(aeordb) {
  return {
    aeordb,
    async listDirectoryPaths(path, options = {}) {
      const result = await aeordb.listDirectory(path, options);
      const items = Array.isArray(result?.items) ? result.items : [];
      return items.map((item) => item?.path).filter((value) => typeof value === 'string');
    },
  };
}

function instrument(db, { withPushdown = true, breakPushdown = false } = {}) {
  const calls = { listDirectory: 0, sql: 0 };
  const aeordb = {
    listDirectory: (...args) => { calls.listDirectory += 1; return db.listDirectory(...args); },
  };
  if (withPushdown && typeof db.countFrameDocumentTypes === 'function') {
    aeordb.countFrameDocumentTypes = (...args) => {
      calls.sql += 1;
      if (breakPushdown)
        throw new Error('injected pushdown failure');
      return db.countFrameDocumentTypes(...args);
    };
  }
  return { store: makeStore(aeordb), calls };
}

async function openSeeded(t) {
  const db = new SQLiteConnection({ filename: ':memory:' });
  await db.connect();
  t.after(() => db.close?.());
  await seed(db);
  return db;
}

function deps(extra = {}) {
  return { interactionsPath: INTERACTIONS, listOptions: { ...LIST_OPTIONS, ...extra } };
}

test('pushdown parity: SQL result deep-equals the walker result', async (t) => {
  const db = await openSeeded(t);

  const walkerRun = instrument(db, { withPushdown: false });
  const walked = await countSessionFrames(walkerRun.store, deps());
  assert.ok(walkerRun.calls.listDirectory > 0, 'baseline used the walker');

  const sqlRun = instrument(db, { withPushdown: true });
  const counted = await countSessionFrames(sqlRun.store, deps());

  assert.deepEqual(counted, walked, 'SQL counts, total, scanned and truncated equal the walker');
  assert.equal(counted.counts.user, 2, 'two UserMessages in s1');
  assert.equal(counted.counts.question, 2, 'two Questions in s1');
  assert.equal(counted.counts.inbox, 1, 'AgentProgress is the Update source');
  assert.equal(counted.counts.tools, 1, 'ShellToolFrame by shape');
  assert.equal(counted.counts.commands, 2, 'ShellToolFrame counts too + CommandResult');
  assert.equal(counted.counts.session, 1, 'the seeded Session frame counts via its type');
  assert.equal(counted.counts.deleted, null, 'body-field rows stay null (path cannot know)');
  assert.equal(counted.total, 11, 'eleven frames under s1 — s2 does not leak in');
  assert.equal(counted.truncated, false, 'nothing truncated at this size');
});

test('pushdown used: listDirectory is not touched when the driver can count', async (t) => {
  const db = await openSeeded(t);
  const sqlRun = instrument(db, { withPushdown: true });
  await countSessionFrames(sqlRun.store, deps());
  assert.equal(sqlRun.calls.sql, 1, 'one SQL aggregate served the counts');
  assert.equal(sqlRun.calls.listDirectory, 0, 'the probe AND the paged walk were both skipped');
});

test('fallback: a driver without the method still serves exact counts via the walker', async (t) => {
  const db = await openSeeded(t);
  const { store, calls } = instrument(db, { withPushdown: false });
  const counted = await countSessionFrames(store, deps());
  assert.ok(calls.listDirectory > 0, 'the walker walked');
  assert.equal(counted.counts.user, 2, 'walker counts classify');
  assert.equal(counted.total, 11, 'walker total matches the probe');
  assert.equal(counted.truncated, false, 'honest truncation flag');
});

test('error fallback: a throwing countFrameDocumentTypes degrades to the walker', async (t) => {
  const db = await openSeeded(t);
  const { store, calls } = instrument(db, { withPushdown: true, breakPushdown: true });
  const counted = await countSessionFrames(store, deps());
  assert.ok(calls.sql >= 1, 'the pushdown was attempted');
  assert.ok(calls.listDirectory > 0, 'the walker picked up the failure');
  assert.equal(counted.counts.user, 2, 'degraded result is still exact');
  assert.equal(counted.total, 11, 'degraded total is still exact');
});

test('empty session: pushdown rows === 0 falls through to the exact zero shape', async (t) => {
  const db = await openSeeded(t);
  const emptyDeps = { interactionsPath: '/kikx/sessions/no-such-session/interactions', listOptions: LIST_OPTIONS };

  const walkerRun = instrument(db, { withPushdown: false });
  const walked = await countSessionFrames(walkerRun.store, emptyDeps);

  const sqlRun = instrument(db, { withPushdown: true });
  const counted = await countSessionFrames(sqlRun.store, emptyDeps);

  assert.equal(counted.total, 0, 'empty stays zero');
  assert.equal(counted.scanned, 0, 'nothing scanned');
  assert.equal(counted.truncated, false, 'not truncated');
  assert.deepEqual(counted, walked, 'the empty shape equals the walker\'s empty shape');
  assert.ok(sqlRun.calls.sql >= 1, 'the pushdown was attempted');
  assert.ok(walkerRun.calls.listDirectory > 0, 'the zero-row fallthrough reached the probe');
});

test('MEASURED: on a seeded 30,000-frame session the SQL aggregate beats the walker', async (t) => {
  const db = new SQLiteConnection({ filename: ':memory:' });
  await db.connect();
  t.after(() => db.close?.());

  const types = [ 'UserMessage', 'AgentMessage', 'AgentProgress', 'Question', 'ShellToolFrame', 'CommandResult', 'CompactionFrame' ];
  const TOTAL = 30000;
  const rows = [];
  for (let i = 1; i <= TOTAL; i++)
    rows.push([ 'ses', i, types[i % types.length] ]);
  for (let start = 0; start < rows.length; start += 2000) {
    const chunk = rows.slice(start, start + 2000);
    await Promise.all(chunk.map(([ s, o, ty ]) => db.put(framePath(s, o, ty), { t: ty })));
  }

  const walkerRun = instrument(db, { withPushdown: false });
  const t0 = process.hrtime.bigint();
  const walked = await countSessionFrames(walkerRun.store, { interactionsPath: '/kikx/sessions/ses/interactions', listOptions: LIST_OPTIONS });
  const walkMs = Number(process.hrtime.bigint() - t0) / 1e6;

  const sqlRun = instrument(db, { withPushdown: true });
  const t1 = process.hrtime.bigint();
  const counted = await countSessionFrames(sqlRun.store, { interactionsPath: '/kikx/sessions/ses/interactions', listOptions: LIST_OPTIONS });
  const sqlMs = Number(process.hrtime.bigint() - t1) / 1e6;

  console.log(`frame-counts pushdown @ ${TOTAL} frames: walker ${walkMs.toFixed(0)}ms vs SQL ${sqlMs.toFixed(1)}ms`);
  assert.equal(sqlRun.calls.sql, 1, 'the aggregate ran in the database (not a second walk)');
  assert.equal(sqlRun.calls.listDirectory, 0, 'no directory listing at all');
  assert.equal(counted.total, walked.total, 'identical totals at scale');
  assert.ok(sqlMs < walkMs, `SQL aggregate (${sqlMs.toFixed(1)}ms) must beat the walker (${walkMs.toFixed(0)}ms)`);
});
