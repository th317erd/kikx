'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildMigrationCommit,
  chunks,
  filterCommitForMovedFrames,
  frameIDFromPath,
  moveFrameBody,
  parseFrameIDs,
} from '../../scripts/move-session-frames-helpers.mjs';

test('parseFrameIDs accepts JSON arrays, manifest objects, and newline lists', () => {
  assert.deepEqual(parseFrameIDs('["a", "b", "a"]'), [ 'a', 'b' ]);
  assert.deepEqual(parseFrameIDs('{"frameIDs":["c","d"]}'), [ 'c', 'd' ]);
  assert.deepEqual(parseFrameIDs('e\nf, g'), [ 'e', 'f', 'g' ]);
  assert.deepEqual(parseFrameIDs(''), []);
});

test('filterCommitForMovedFrames leaves commits with no moved frames untouched', () => {
  let commit = { id: 'c1', order: 1, changes: [ { frameID: 'keep', operation: 'update' } ], frameIDs: [ 'keep' ] };
  assert.equal(filterCommitForMovedFrames(commit, new Set([ 'moved' ])), commit);
});

test('filterCommitForMovedFrames keeps retained changes and deletes fully moved commits', () => {
  let mixed = {
    id: 'c2',
    order: 2,
    changes: [
      { frameID: 'moved', operation: 'update' },
      { frameID: 'keep', operation: 'update' },
    ],
    frameIDs: [ 'moved', 'keep' ],
  };
  let kept = filterCommitForMovedFrames(mixed, new Set([ 'moved' ]));
  assert.deepEqual(kept.changes, [ { frameID: 'keep', operation: 'update' } ]);
  assert.deepEqual(kept.frameIDs, [ 'keep' ]);
  assert.equal(kept.id, 'c2');
  assert.equal(kept.order, 2);

  let onlyMoved = { id: 'c3', order: 3, changes: [ { frameID: 'moved', operation: 'create' } ], frameIDs: [ 'moved' ] };
  assert.equal(filterCommitForMovedFrames(onlyMoved, new Set([ 'moved' ])), null);
});

test('buildMigrationCommit creates a target create-commit with every moved frame', () => {
  let commit = buildMigrationCommit({
    order: 42,
    parentOrder: 41,
    frameIDs: [ 'f1', 'f2' ],
    timestamp: 1234567890000000,
    uuid: '00000000-0000-4000-8000-000000000001',
  });
  assert.equal(commit.id, '00000000-0000-4000-8000-000000000001');
  assert.equal(commit.order, 42);
  assert.equal(commit.parentOrder, 41);
  assert.equal(commit.timestamp, 1234567890000000);
  assert.equal(commit.authorType, 'system');
  assert.equal(commit.authorID, 'internal:session-migration');
  assert.deepEqual(commit.changes, [
    { frameID: 'f1', operation: 'create' },
    { frameID: 'f2', operation: 'create' },
  ]);
  assert.deepEqual(commit.frameIDs, [ 'f1', 'f2' ]);
  assert.match(commit.clock, /^1234567890000000-000000-/);
});

test('moveFrameBody rewrites sessionID and commitOrder without touching content', () => {
  let original = JSON.stringify({ id: 'f1', type: 'UserMessage', sessionID: 'source', order: 7, content: { text: 'hello' } });
  let moved = JSON.parse(moveFrameBody(original, 'target', 99));
  assert.equal(moved.sessionID, 'target');
  assert.equal(moved.commitOrder, 99);
  assert.equal(moved.id, 'f1');
  assert.equal(moved.order, 7);
  assert.deepEqual(moved.content, { text: 'hello' });
});

test('frameIDFromPath decodes plain, :done, and user-message frame IDs', () => {
  assert.equal(
    frameIDFromPath('/kikx/sessions/s/interactions/i/frames/000000001-UserMessage-abcdef12-3456-4789-90ab-cdef12345678.json'),
    'abcdef12-3456-4789-90ab-cdef12345678',
  );
  assert.equal(
    frameIDFromPath('/kikx/sessions/s/interactions/i/frames/000000001-MessageDone-abcdef12-3456-4789-90ab-cdef12345678%3Adone.json'),
    'abcdef12-3456-4789-90ab-cdef12345678:done',
  );
  assert.equal(
    frameIDFromPath('/kikx/sessions/s/interactions/i/frames/000000001-UserMessage-user-message-abcdef12-3456-4789-90ab-cdef12345678.json'),
    'user-message-abcdef12-3456-4789-90ab-cdef12345678',
  );
  assert.equal(frameIDFromPath('/kikx/sessions/s/session.json'), '');
});

test('chunks slices without dropping the tail', () => {
  assert.deepEqual(chunks([ 1, 2, 3, 4, 5 ], 2), [ [ 1, 2 ], [ 3, 4 ], [ 5 ] ]);
  assert.deepEqual(chunks([], 2), []);
});
