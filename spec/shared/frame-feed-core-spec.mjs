'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  countFrameFeed,
  parseFeedParams,
  selectFrameFeedPage,
} from '../../src/shared/frame-feed-core.mjs';
import {
  defaultFrameWindowFilters,
  frameMatchesWindowFilters,
} from '../../src/shared/frame-window-filters.mjs';

// Specs 8 + 23 (filter-system.md §13), pinned against §10.1's wire table.
// The core owns the SEMANTICS over plain rows ({path, body, updated_at});
// drivers may push pieces down as an optimization, never as a different
// answer. "Chunks slice AFTER filtering" is the whole point of 8c.

function row(path, updated, extra = {}) {
  const frameID = path.split('/').pop().replace(/\.json$/, '');
  // The core returns BODIES; the test body mirrors the row metadata (path,
  // updated_at) so assertions can read cursor/order values off the frame.
  return {
    path,
    updated_at: updated,
    body: { id: frameID, type: 'AgentMessage', path, updated_at: updated, ...extra },
  };
}

const SESSION_A = '/kikx/sessions/aaa-111/interactions/i1/frames/';
const SESSION_B = '/kikx/sessions/bbb-222/interactions/i1/frames/';

const ROWS = [
  row(`${SESSION_A}0000000000000010-Question-q1.json`, 1000, { type: 'Question', content: { text: 'deploy status?' } }),
  row(`${SESSION_A}0000000000000020-AgentMessage-m1.json`, 2000, { content: { text: 'hello world' } }),
  row(`${SESSION_B}0000000000000030-Question-q2.json`, 3000, { type: 'Question', content: { text: 'unrelated' } }),
  row(`${SESSION_A}0000000000000040-AgentMessage-m2.json`, 4000, { content: { text: 'deploy finished' } }),
  row(`${SESSION_B}0000000000000050-ShellToolFrame-t1.json`, 5000),
];

// S8b-2 (filter-system §3, the `read` widen row): acknowledged items leave
// the DEFAULT Inbox feed and return only when f_read=1. This gate lives in the
// FEED's admission — never in frameMatchesWindowFilters, which also gates the
// session transcript where messages always show.
const ACK_ROWS = [
  row(`${SESSION_A}0000000000000060-AgentProgress-p1.json`, 6000, {
    type: 'AgentProgress', read_at: 99, content: { text: 'acknowledged update' },
  }),
  // Slice B back-compat: frames stamped before the rename carry only the
  // deprecated acknowledged_at — they must keep being admitted the same way.
  row(`${SESSION_A}0000000000000065-AgentProgress-p1b.json`, 6500, {
    type: 'AgentProgress', acknowledged_at: 77, content: { text: 'legacy acknowledged update' },
  }),
  row(`${SESSION_A}0000000000000070-AgentProgress-p2.json`, 7000, {
    type: 'AgentProgress', content: { text: 'still going' },
  }),
  row(`${SESSION_A}0000000000000080-Question-q3.json`, 8000, {
    type: 'Question', content: { text: 'acknowledged?', question: { acknowledgedAt: 42 } },
  }),
];

test('read gate: acknowledged items leave the default feed and return with f_read=1', () => {
  const all = [ ...ROWS, ...ACK_ROWS ];

  const dflt = selectFrameFeedPage(all, {
    ...parseFeedParams(new URLSearchParams('')), limit: 100,
  });
  const defaultTexts = dflt.frames.map((frame) => frame.content?.text);
  assert.ok(!defaultTexts.includes('acknowledged update'), 'top-level read_at excluded by default');
  assert.ok(!defaultTexts.includes('legacy acknowledged update'), 'deprecated acknowledged_at excluded too (back-compat)');
  assert.ok(!defaultTexts.includes('acknowledged?'), 'question acknowledgedAt excluded by default');
  assert.ok(defaultTexts.includes('still going'), 'an unacknowledged Update stays');
  assert.ok(defaultTexts.includes('hello world'), 'unacknowledged frames untouched');

  const widened = selectFrameFeedPage(all, {
    ...parseFeedParams(new URLSearchParams('f_read=1')), limit: 100,
  });
  const wideTexts = widened.frames.map((frame) => frame.content?.text);
  assert.ok(wideTexts.includes('acknowledged update'), 'f_read=1 widens to include acknowledged Updates');
  assert.ok(wideTexts.includes('acknowledged?'), 'f_read=1 widens to include acknowledged Questions');
  assert.ok(wideTexts.includes('still going'), 'the widen row adds, never swaps');
});

test('Slice C viewing deadline: FRESHLY read items linger in the default feed; stale ones drop (owner rule 7)', () => {
  const now = 1_700_000_000_000;
  const fresh = row(`${SESSION_A}0000000000000090-AgentProgress-p4.json`, 9000, {
    type: 'AgentProgress', read_at: now - 10_000, content: { text: 'freshly read' },
  });
  const stale = row(`${SESSION_A}00000000000000A0-AgentProgress-p5.json`, 10_000, {
    type: 'AgentProgress', read_at: now - 120_000, content: { text: 'stale read' },
  });
  const staleLegacy = row(`${SESSION_A}00000000000000B0-AgentProgress-p6.json`, 11_000, {
    type: 'AgentProgress', acknowledged_at: now - 120_000, content: { text: 'stale legacy read' },
  });

  const dflt = selectFrameFeedPage([ fresh, stale, staleLegacy ], {
    ...parseFeedParams(new URLSearchParams('')), limit: 100, now,
  });
  const texts = dflt.frames.map((frame) => frame.content?.text);
  assert.ok(texts.includes('freshly read'),
    'read 10s ago is inside the viewing deadline — it LINGERS (never an instant yank on click)');
  assert.ok(!texts.includes('stale read'),
    'read 120s ago is past the deadline — it drops from the DEFAULT feed only');
  assert.ok(!texts.includes('stale legacy read'),
    'the deprecated acknowledged_at stamp ages by the same rule (back-compat)');

  const widened = selectFrameFeedPage([ fresh, stale, staleLegacy ], {
    ...parseFeedParams(new URLSearchParams('f_read=1')), limit: 100, now,
  });
  const wideTexts = widened.frames.map((frame) => frame.content?.text);
  assert.ok(wideTexts.includes('stale read'), 'f_read=1 still widens to everything');
  assert.ok(wideTexts.includes('stale legacy read'), 'legacy stamps widen too');
});

test('read gate never leaks into the transcript predicate', () => {
  const update = ACK_ROWS[0].body;
  assert.equal(
    frameMatchesWindowFilters(update, defaultFrameWindowFilters(), ''),
    true,
    'an acknowledged Update still renders in the session transcript — "messages always show in the session"',
  );
});

test('23. absent type = ALL types; present type = inclusion list', () => {
  const absent = parseFeedParams(new URLSearchParams(''));
  assert.equal(absent.types, null, 'no type param means no type constraint');

  const present = parseFeedParams(new URLSearchParams('type=Question'));
  assert.deepEqual(present.types, [ 'Question' ]);

  const all = selectFrameFeedPage(ROWS, { ...absent, limit: 100 });
  assert.equal(all.frames.length, 5, 'untyped feed serves every type');

  const onlyQuestions = selectFrameFeedPage(ROWS, { ...present, limit: 100 });
  assert.equal(onlyQuestions.frames.length, 2);
  assert.ok(onlyQuestions.frames.every((frame) => frame.type === 'Question'));
});

test('8a. ownership clamp + scope: absent s serves the allowed set, foreign s serves nothing', () => {
  const allowed = new Set([ 'aaa-111' ]);
  const open = selectFrameFeedPage(ROWS, { ...parseFeedParams(new URLSearchParams('')), allowedSessionIDs: allowed, limit: 100 });
  assert.equal(open.frames.length, 3, 'allowed sessions only');
  assert.ok(open.frames.every((frame) => frame.path.includes('/kikx/sessions/aaa-111/')));

  const scoped = selectFrameFeedPage(ROWS, {
    ...parseFeedParams(new URLSearchParams('s=bbb-222')),
    allowedSessionIDs: allowed,
    limit: 100,
  });
  assert.equal(scoped.frames.length, 0, 's outside the visible set serves nothing (200, empty)');

  const inSet = selectFrameFeedPage(ROWS, {
    ...parseFeedParams(new URLSearchParams('s=aaa-111')),
    allowedSessionIDs: allowed,
    limit: 100,
  });
  assert.equal(inSet.frames.length, 3);
});

test('8b. newest-first by updated_at, keyset cursors page through MATCHES', () => {
  const first = selectFrameFeedPage(ROWS, { ...parseFeedParams(new URLSearchParams('')), limit: 2 });
  assert.deepEqual(first.frames.map((frame) => frame.updated_at), [ 5000, 4000 ]);
  assert.equal(first.hasMore, true);

  const second = selectFrameFeedPage(ROWS, {
    ...parseFeedParams(new URLSearchParams(`before=${first.frames[1].updated_at}`)),
    limit: 2,
  });
  assert.deepEqual(second.frames.map((frame) => frame.updated_at), [ 3000, 2000 ], 'cursors walk matches, never raw rows');

  const tail = selectFrameFeedPage(ROWS, {
    ...parseFeedParams(new URLSearchParams(`before=${second.frames[1].updated_at}`)),
    limit: 2,
  });
  assert.deepEqual(tail.frames.map((frame) => frame.updated_at), [ 1000 ]);
  assert.equal(tail.hasMore, false);
});

test('8c. chunks slice AFTER filtering (limit counts matches, not rows)', () => {
  const page = selectFrameFeedPage(ROWS, {
    ...parseFeedParams(new URLSearchParams('type=Question')),
    limit: 1,
  });
  assert.equal(page.frames.length, 1);
  assert.equal(page.frames[0].updated_at, 3000, 'the newest MATCH, not the newest raw row');
  assert.equal(page.hasMore, true, 'older matches still exist past the raw-row gap');

  const q = parseFeedParams(new URLSearchParams('q=deploy'));
  const searched = selectFrameFeedPage(ROWS, { ...q, limit: 100 });
  assert.equal(searched.frames.length, 2, 'q rides every page request');

  const fOff = parseFeedParams(new URLSearchParams('f_question=0'));
  assert.deepEqual(fOff.filters.question, false, 'f_* deltas parse into the same bag');
  const withoutQuestions = selectFrameFeedPage(ROWS, { ...fOff, limit: 100 });
  assert.equal(withoutQuestions.frames.length, 3);
});

test('8d. counts mirror the same params (path-only classification)', () => {
  const counts = countFrameFeed(ROWS.map((entry) => entry.path), parseFeedParams(new URLSearchParams('type=Question')));
  const total = Object.values(counts).reduce((sum, value) => sum + (Number(value) || 0), 0);
  assert.equal(total, 2, 'counts describe the same admitted set, classified from paths');
});

test('status param parses and plumbs (semantics land with S8 vocabulary)', () => {
  assert.deepEqual(parseFeedParams(new URLSearchParams('')).statuses, null);
  assert.deepEqual(parseFeedParams(new URLSearchParams('status=open')).statuses, [ 'open' ]);
});
