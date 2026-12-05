'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { SQLiteConnection } from '../../src/core/database/sqlite-connection.mjs';

// S2b driver contract (filter-system.md §10.1 measured decision): the feed's
// keyset page — descendants of a prefix ordered by updated_at DESC with
// before/after cursors, glob still honored, hasMore honest. This is the
// capability the SQL pushdown gets on Postgres; sqlite orders in the
// driver the same way its list() already filters globs in JS.

test('listByUpdated: newest-first, keyset cursors, glob + hasMore', async (t) => {
  const db = new SQLiteConnection({ filename: ':memory:' });
  await db.connect();
  t.after(() => db.close?.());

  const put = async (path) => {
    await db.put(path, { marker: path });
    await new Promise((resolve) => setTimeout(resolve, 3));
  };
  await put('/kikx/sessions/s1/interactions/i1/frames/00001-Question-a.json');
  await put('/kikx/sessions/s1/interactions/i1/frames/00002-AgentMessage-b.json');
  await put('/kikx/sessions/s1/interactions/i1/frames/00003-Question-c.json');
  await put('/kikx/sessions/s2/interactions/i1/frames/00004-AgentMessage-d.json');
  await put('/kikx/other/noise.json');

  const glob = '**/interactions/*/frames/*.json';
  const all = await db.listByUpdated('/kikx/sessions', { glob });
  assert.equal(all.items.length, 4, 'frames under sessions only — noise excluded');
  assert.ok(all.items[0].updated_at >= all.items[1].updated_at, 'DESC by updated_at');
  assert.ok(all.items.every((item) => typeof item.updated_at === 'number' && item.updated_at > 0));
  assert.equal(all.items.some((item) => item.path.includes('/s2/')), true);

  const newest = all.items[0].updated_at;
  const second = all.items[1].updated_at;
  const paged = await db.listByUpdated('/kikx/sessions', { glob, limit: 2 });
  assert.equal(paged.items.length, 2);
  assert.equal(paged.hasMore, true, 'more rows exist past the limit');

  const cursor = await db.listByUpdated('/kikx/sessions', { glob, before: second });
  assert.ok(cursor.items.every((item) => item.updated_at < second), 'before = strict keyset below the cursor');
  assert.ok(cursor.items.some((item) => item.updated_at < newest));

  const forward = await db.listByUpdated('/kikx/sessions', { glob, after: second });
  assert.ok(forward.items.every((item) => item.updated_at > second), 'after = forward walk for anchor loads');
  assert.ok(forward.items.some((item) => item.updated_at >= newest));

  const empty = await db.listByUpdated('/kikx/nothing-here', {});
  assert.deepEqual(empty.items, []);
  assert.equal(empty.hasMore, false);
});
