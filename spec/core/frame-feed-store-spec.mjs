'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { createFrameFeedServices } from '../../src/core/aeordb/frame-feed-store.mjs';
import { parseFeedParams } from '../../src/shared/frame-feed-core.mjs';

// Spec family for S2b (filter-system.md §10.1 + §13 spec 8's core): the
// services that back GET /api/v1/frames. Contract: candidates come from the
// driver ordered by updated_at (keyset), admission happens BEFORE hydration
// (path-only), the walk stops one match past `limit` (matches-counted, never
// drains the table), and counts classify paths only.

const S1 = '/kikx/sessions/sess-1';
const S2 = '/kikx/sessions/sess-2';

function framePath(session, name) {
  return `${session}/interactions/i1/frames/${name}.json`;
}

function fakeAeordb({ byUpdatedPages = [], listPages = [], bodies = {} }) {
  const byUpdatedCalls = [];
  const listCalls = [];
  const hydrated = [];
  return {
    byUpdatedCalls,
    listCalls,
    hydrated,
    async listByUpdated(prefix, options) {
      byUpdatedCalls.push({ prefix, ...options });
      return byUpdatedPages.shift() || { items: [], hasMore: false };
    },
    async list(prefix, options) {
      listCalls.push({ prefix, ...options });
      return listPages.shift() || { items: [], total: 0, hasMore: false };
    },
    async fetchFiles(paths) {
      for (const path of paths) hydrated.push(path);
      // Real contract: path-keyed map of serialized documents.
      return Object.fromEntries(paths.map((path) => [ path, JSON.stringify(bodies[path]) ]));
    },
  };
}

const PAGES = [
  {
    items: [
      { path: framePath(S1, '0000000000000030-Question-q9'), updated_at: 3000 },
      { path: framePath(S2, '0000000000000040-AgentMessage-m9'), updated_at: 4000 },
      { path: framePath(S1, '0000000000000020-ShellToolFrame-t9'), updated_at: 2000 },
      { path: framePath(S1, '0000000000000010-Question-q8'), updated_at: 1000 },
    ],
    hasMore: true,
  },
  {
    items: [
      { path: framePath(S1, '0000000000000009-AgentMessage-old'), updated_at: 900 },
      { path: framePath(S1, '0000000000000008-Question-older'), updated_at: 800 },
    ],
    hasMore: false,
  },
];

const BODIES = {
  [framePath(S1, '0000000000000030-Question-q9')]: { id: 'q9', type: 'Question', content: { text: 'alpha' } },
  [framePath(S2, '0000000000000040-AgentMessage-m9')]: { id: 'm9', type: 'AgentMessage', content: { text: 'beta' } },
  [framePath(S1, '0000000000000020-ShellToolFrame-t9')]: { id: 't9', type: 'ShellToolFrame' },
  [framePath(S1, '0000000000000010-Question-q8')]: { id: 'q8', type: 'Question', content: { text: 'gamma' } },
  [framePath(S1, '0000000000000009-AgentMessage-old')]: { id: 'old', type: 'AgentMessage', content: { text: 'delta' } },
  [framePath(S1, '0000000000000008-Question-older')]: { id: 'older', type: 'Question', content: { text: 'epsilon' } },
};

function options(extra = {}) {
  return {
    ...parseFeedParams(new URLSearchParams(extra.query || '')),
    allowedSessionIDs: new Set(extra.allowed === undefined ? [ 'sess-1' ] : extra.allowed),
    ...(extra.limit === undefined ? {} : { limit: extra.limit }),
  };
}

test('admission happens BEFORE hydration — only type/session-admitted paths are fetched', async () => {
  const aeordb = fakeAeordb({ byUpdatedPages: [ PAGES[0], PAGES[1] ], bodies: BODIES });
  const { frameFeedPage } = createFrameFeedServices({ aeordb });
  await frameFeedPage(options({ query: 'type=Question', limit: 10 }));

  assert.deepEqual(aeordb.hydrated.sort(), [
    framePath(S1, '0000000000000030-Question-q9'),
    framePath(S1, '0000000000000010-Question-q8'),
    framePath(S1, '0000000000000008-Question-older'),
  ].sort(), 'no AgentMessage/Shell paths, no sess-2 paths ever hydrate');
});

test('matches-counted: the walk stops one match past limit and never drains', async () => {
  const aeordb = fakeAeordb({ byUpdatedPages: [ PAGES[0], PAGES[1] ], bodies: BODIES });
  const { frameFeedPage } = createFrameFeedServices({ aeordb });
  const page = await frameFeedPage(options({ limit: 2 }));

  assert.equal(aeordb.byUpdatedCalls.length, 1, 'three admitted matches in page one = stop; page two never requested');
  assert.equal(page.frames.length, 2);
  assert.equal(page.hasMore, true);
  assert.deepEqual(page.frames.map((frame) => frame.id), [ 'q9', 't9' ], 'newest ADMITTED first — sess-2 m9 excluded by ownership');
});

test('short candidate page: cursor threads before=lowest seen and drains to hasMore:false', async () => {
  const aeordb = fakeAeordb({ byUpdatedPages: [ PAGES[0], PAGES[1] ], bodies: BODIES });
  const { frameFeedPage } = createFrameFeedServices({ aeordb });
  const page = await frameFeedPage(options({ limit: 10 }));

  assert.equal(aeordb.byUpdatedCalls.length, 2, 'page one came back short of limit+1 → asked for more');
  assert.equal(aeordb.byUpdatedCalls[1].before, 1000, 'keyset continues below the oldest candidate seen');
  assert.equal(page.hasMore, false, 'second page drained the candidates below limit');
  assert.equal(page.frames.length, 5);
});

test('the user before-cursor reaches the driver untouched', async () => {
  const aeordb = fakeAeordb({ byUpdatedPages: [ PAGES[1] ], bodies: BODIES });
  const { frameFeedPage } = createFrameFeedServices({ aeordb });
  await frameFeedPage(options({ query: 'before=2500', limit: 10 }));
  assert.equal(aeordb.byUpdatedCalls[0].before, 2500);
});

test('counts walk to total even when the client lies about hasMore (live wrapper contract)', async () => {
  // The live wrapper's `list` computes hasMore from client fields the
  // pg/sqlite clients never send — it is ALWAYS false — while `total` is
  // honest. A walker keyed on hasMore stops after page one (the S2c live
  // defect: histogram ≈545 of 50,142). total is the truth.
  const aeordb = fakeAeordb({
    listPages: [
      { items: [
        { path: framePath(S1, '0000000000000030-Question-q9') },
        { path: framePath(S2, '0000000000000040-AgentMessage-m9') },
      ], total: 5, hasMore: false },
      { items: [
        { path: framePath(S1, '0000000000000020-ShellToolFrame-t9') },
        { path: framePath(S1, '0000000000000010-Question-q8') },
        { path: framePath(S1, '0000000000000009-AgentMessage-old') },
      ], total: 5, hasMore: false },
    ],
    bodies: BODIES,
  });
  const { frameFeedCounts } = createFrameFeedServices({ aeordb });
  const counts = await frameFeedCounts(options({ allowed: [ 'sess-1', 'sess-2' ] }));

  assert.equal(aeordb.listCalls.length, 2, 'total=5 with 2 in hand must fetch page two despite hasMore:false');
  assert.equal(aeordb.listCalls[1].offset, 2, 'paging continues by rows received');
  assert.equal(counts.question, 2,
    'q8 arrives ONLY via page two — the truncation proof (categories also overlap by design: a ShellToolFrame counts in tools AND commands, so never assert a plain sum)');
  assert.equal(counts.agent, 2);
});

test('counts never hydrate (unchanged contract)', async () => {
  const aeordb = fakeAeordb({
    listPages: [
      { items: [
        { path: framePath(S1, '0000000000000030-Question-q9') },
        { path: framePath(S2, '0000000000000040-AgentMessage-m9') },
      ], total: 2, hasMore: false },
    ],
    bodies: BODIES,
  });
  const { frameFeedCounts } = createFrameFeedServices({ aeordb });
  const counts = await frameFeedCounts(options({ query: 'type=Question' }));

  assert.equal(aeordb.hydrated.length, 0, 'counts never hydrate');
  const total = Object.values(counts).reduce((sum, value) => sum + (Number(value) || 0), 0);
  assert.equal(total, 1, 'only the sess-1 Question path counts (sess-2 excluded by ownership)');
});
