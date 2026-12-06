'use strict';

// COUNTS SQL PUSHDOWN (owner ruling 2026-12-06: 3.9s @ 54k frames is
// unacceptable; millions of frames are expected). The per-row counts the
// filter popup shows must aggregate INSIDE the database for both drivers —
// the JS path walker survives only as the feature-detect fallback.
//
// These tests pin, failing-first:
//   1. PARITY — SQL counts deep-equal the walker's for every admission
//      shape (default, scope, types, allowed set, empty allowed set);
//   2. PUSHDOWN USED — the walker's paged list() is NOT touched when the
//      driver can count (feature-detect on countFrameDocumentTypes);
//   3. FALLBACK — a driver without the method still serves exact counts
//      through the walker;
//   4. MEASURED — on a seeded 54,016-frame session the SQL aggregate beats
//      the walker (the number is printed for the record).

import assert from 'node:assert/strict';
import test from 'node:test';

import { SQLiteConnection } from '../../../src/core/database/sqlite-connection.mjs';
import { createFrameFeedServices } from '../../../src/core/aeordb/frame-feed-store.mjs';

const GLOB = '**/interactions/*/frames/*.json';

function framePath(sessionID, order, type) {
  return `/kikx/sessions/${sessionID}/interactions/i1/frames/${String(order).padStart(7, '0')}-${type}-f${order}.json`;
}

// The mixed universe the walker classified in S2c, plus the edges: a
// never-visible type, a non-frame document outside the glob, two sessions.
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

async function openSeeded(t) {
  const db = new SQLiteConnection({ filename: ':memory:' });
  await db.connect();
  t.after(() => db.close?.());
  await seed(db);
  return db;
}

// Proxy aeordb: counts which doorway served. Without the pushdown method the
// service MUST fall back to the walker (feature-detect contract).
function instrument(db, { withPushdown = true } = {}) {
  const calls = { list: 0, sql: 0 };
  const aeordb = {
    list: (...args) => { calls.list += 1; return db.list(...args); },
  };
  if (withPushdown && typeof db.countFrameDocumentTypes === 'function') {
    aeordb.countFrameDocumentTypes = (...args) => { calls.sql += 1; return db.countFrameDocumentTypes(...args); };
  }
  return { aeordb, calls };
}

function options(extra = {}) {
  // null = "no allowed-set restriction" (the walker's no-check path). An
  // EMPTY Set means admit-nothing — that is its own explicit case below.
  return { scope: 'all', types: null, allowedSessionIDs: null, ...extra };
}

test('pushdown parity: default, scope, types, allowed — SQL equals the walker', async (t) => {
  const db = await openSeeded(t);
  const { frameFeedCounts } = createFrameFeedServices({ aeordb: db });

  const cases = [
    ['default (all sessions, all types)', options()],
    ['scope=s1', options({ scope: 's1' })],
    ['types=Question', options({ types: [ 'Question' ] })],
    ['allowed={s1}', options({ allowedSessionIDs: new Set([ 's1' ]) })],
    ['allowed=∅ admits nothing (parity on zeros)', options({ allowedSessionIDs: new Set() })],
  ];

  for (const [ label, opts ] of cases) {
    // Walker ground truth: proxy WITHOUT the pushdown method forces the walk.
    const walker = instrument(db, { withPushdown: false });
    const walked = await createFrameFeedServices({ aeordb: walker.aeordb }).frameFeedCounts(opts);
    assert.ok(walker.calls.list > 0, `${label}: baseline used the walker`);

    const sql = instrument(db, { withPushdown: true });
    const counted = await createFrameFeedServices({ aeordb: sql.aeordb }).frameFeedCounts(opts);

    assert.deepEqual(counted, walked, `${label}: SQL counts equal walker counts`);
    assert.equal(sql.calls.list, 0, `${label}: the paged walker was NOT touched`);
    assert.equal(sql.calls.sql, 1, `${label}: the SQL aggregate served the counts`);
  }
});

test('fallback: a driver without the method still serves exact counts via the walker', async (t) => {
  const db = await openSeeded(t);
  const bare = { list: db.list.bind(db) }; // no countFrameDocumentTypes at all
  const counts = await createFrameFeedServices({ aeordb: bare }).frameFeedCounts(options());
  assert.equal(counts.user, 3, 'the walker path still classifies');
  assert.equal(counts.question, 3, 'three Questions across both sessions');
  assert.equal(counts.inbox, 2, 'inbox = the two Update sources (AgentProgress + EndTurn) — Questions have their own row');
  assert.equal(counts.tools, 1, 'ShellToolFrame by shape');
  assert.equal(counts.commands, 2, 'ShellToolFrame counts as commands too + CommandResult');
  assert.equal(counts.compression ?? counts.compaction, 1, 'CompactionFrame');
  assert.equal(counts.deleted, null, 'body-field rows stay null (path cannot know)');
  // Type-derived Session frames DO land (the null sentinel is replaced by the
  // honest partial); only the reference-half stays uncountable — one seeded
  // Session frame makes this 1, never a confident 0.
  assert.equal(counts.session, 1, 'the seeded Session frame counts via its type');
});

test('MEASURED: on a seeded 54,016-frame session the SQL aggregate beats the walker', async (t) => {
  const db = new SQLiteConnection({ filename: ':memory:' });
  await db.connect();
  t.after(() => db.close?.());

  // 54,016 = the real dev-session size from the S2c histogram (54,016 truth).
  const types = [ 'UserMessage', 'AgentMessage', 'AgentProgress', 'Question', 'ShellToolFrame', 'CommandResult', 'CompactionFrame' ];
  const TOTAL = 54016;
  const rows = [];
  for (let i = 1; i <= TOTAL; i++)
    rows.push([ 'ses', i, types[i % types.length] ]);
  // Batched puts: node:sqlite is synchronous underneath; chunk to keep the
  // event loop alive for the timers the harness relies on.
  for (let start = 0; start < rows.length; start += 2000) {
    const chunk = rows.slice(start, start + 2000);
    await Promise.all(chunk.map(([ s, o, ty ]) => db.put(framePath(s, o, ty), { t: ty })));
  }

  const walker = instrument(db, { withPushdown: false });
  const t0 = process.hrtime.bigint();
  const walked = await createFrameFeedServices({ aeordb: walker.aeordb }).frameFeedCounts(options());
  const walkMs = Number(process.hrtime.bigint() - t0) / 1e6;

  const sql = instrument(db, { withPushdown: true });
  const t1 = process.hrtime.bigint();
  const counted = await createFrameFeedServices({ aeordb: sql.aeordb }).frameFeedCounts(options());
  const sqlMs = Number(process.hrtime.bigint() - t1) / 1e6;

  console.log(`counts pushdown @ ${TOTAL} frames: walker ${walkMs.toFixed(0)}ms vs SQL ${sqlMs.toFixed(1)}ms`);
  assert.equal(sql.calls.sql, 1, 'the aggregate ran in the database (not a second walk)');
  assert.deepEqual(counted, walked, 'identical counts at scale');
  assert.ok(sqlMs < walkMs, `SQL aggregate (${sqlMs.toFixed(1)}ms) must beat the walker (${walkMs.toFixed(0)}ms)`);
});
