'use strict';

import '../support/test-env.mjs';

import assert from 'node:assert/strict';
import test from 'node:test';

import { handleFrameFeedRoutes } from '../../src/server/routes/frame-feed-routes.mjs';
import { fakeContext, fakeRequest, fakeResponse } from '../support/fake-http.mjs';

// Spec 8 wiring half (filter-system.md §13 + §10.1): the ROUTE parses the
// wire table, clamps `s` through the canonical ownership walk before the
// core ever runs, and serves /api/v1/frames + /api/v1/frames/counts with
// identical params. Semantics live in shared/frame-feed-core (its spec);
// this file pins the HTTP seam. Call shape matches router.mjs exactly:
// handler({ request, response, url, context }).

const SESSIONS = [
  { id: 'root-1', parentSessionID: null },
  { id: 'child-2', parentSessionID: 'root-1' },
  { id: 'other-9', parentSessionID: null },
];

function routeContext(page = { frames: [], hasMore: false }, counts = {}) {
  const calls = [];
  const services = {
    questionsStore: {
      async listSessionTree() {
        return { sessions: SESSIONS };
      },
    },
    async frameFeedPage(options) {
      calls.push({ kind: 'page', options });
      return page;
    },
    async frameFeedCounts(options) {
      calls.push({ kind: 'counts', options });
      return counts;
    },
  };
  const context = fakeContext(services);
  context.__calls = calls;
  return context;
}

async function call(context, url) {
  const response = fakeResponse();
  await handleFrameFeedRoutes({
    request: fakeRequest({ method: 'GET', url }),
    response,
    url: new URL(url, 'http://localhost'),
    context,
  });
  return response;
}

test('GET /api/v1/frames parses the wire table and clamps scope through ownership', async () => {
  const context = routeContext();
  const response = await call(context, '/api/v1/frames?rootSessionID=root-1&s=child-2&type=Question&limit=50');

  assert.equal(response.statusCode, 200);
  const callEntry = context.__calls.find((entry) => entry.kind === 'page');
  assert.ok(callEntry, 'the core page was requested');
  assert.deepEqual(callEntry.options.types, [ 'Question' ]);
  assert.deepEqual(callEntry.options.allowedSessionIDs, new Set([ 'root-1', 'child-2' ]),
    'allowed set = downward walk from the root (canonical resolveVisibleSessionIDs)');
  assert.equal(callEntry.options.scope, 'child-2');
  assert.equal(callEntry.options.limit, 50);
});

test('24. f_subsessions expands scope to the descendant serve-set (route-level)', async () => {
  const context = routeContext();
  const response = await call(context, '/api/v1/frames?rootSessionID=root-1&s=root-1&f_subsessions=1');
  assert.equal(response.statusCode, 200);
  const callEntry = context.__calls.find((entry) => entry.kind === 'page');
  assert.deepEqual(callEntry.options.allowedSessionIDs,
    new Set([ 'root-1', 'child-2' ]),
    'serve set = descendants(scope) ∩ viewer-allowed (canonical downward walk)');
  assert.equal(callEntry.options.scope, 'all',
    'scope normalizes to all once the exact serve-set carries the restriction');
});

test('25. sub-sessions composes without touching type/read state', async () => {
  const context = routeContext();
  await call(context, '/api/v1/frames?rootSessionID=root-1&s=child-2&f_subsessions=1&type=Question&f_read=1');
  const callEntry = context.__calls.find((entry) => entry.kind === 'page');
  assert.deepEqual(callEntry.options.types, [ 'Question' ], 'type untouched by the expansion');
  assert.equal(callEntry.options.filters.read, true, 'read untouched by the expansion');
  assert.deepEqual(callEntry.options.allowedSessionIDs,
    new Set([ 'child-2' ]), 'descendants of a leaf = itself');
});

test('a scope outside the visible set serves nothing (200, empty) — never leaks existence', async () => {
  const context = routeContext({ frames: [], hasMore: false });
  const response = await call(context, '/api/v1/frames?rootSessionID=root-1&s=other-9');
  assert.equal(response.statusCode, 200);
  const payload = JSON.parse(response.body);
  assert.deepEqual(payload.data.frames, []);
});

test('GET /api/v1/frames counts mirrors the same params', async () => {
  const context = routeContext(undefined, { Question: 2, AgentMessage: 3 });
  const response = await call(context, '/api/v1/frames/counts?rootSessionID=root-1&type=Question');
  assert.equal(response.statusCode, 200);
  const callEntry = context.__calls.find((entry) => entry.kind === 'counts');
  assert.ok(callEntry, 'counts were requested with the same parsed wire');
  assert.deepEqual(callEntry.options.types, [ 'Question' ]);
  assert.deepEqual(callEntry.options.allowedSessionIDs, new Set([ 'root-1', 'child-2' ]));
});
