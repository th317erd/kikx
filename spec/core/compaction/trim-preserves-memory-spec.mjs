import { test } from 'node:test';
import assert from 'node:assert/strict';

import { FrameContextBuilder } from '../../../src/core/compaction/frame-context-builder.mjs';

// Why this spec exists
// --------------------
// When a session's projected context exceeds the hard limit, the service does not
// wait for a compaction: it trims the oldest frames and proceeds (compaction-service
// .mjs:129). The owner's model of history is "the last compaction frame plus every
// frame after it", so a trim that drops the compaction frame destroys the memory the
// summary exists to carry. compaction-service passes `preserveFrameIDs` for exactly
// that reason, but nothing asserted it: the existing resilience test checks the
// ACTIVE frame survives and never checks the summary does.
//
// Measured before this spec: with preserveFrameIDs the trim kept (cmp_1, m_4);
// without it, it kept (m_3, m_4) -- the summary was dropped. So the parameter is
// load-bearing and an unasserted contract.

const message = (id, chars) => ({
  id,
  kind: 'message',
  type: 'message',
  role: 'user',
  content: { text: 'x'.repeat(chars) },
  createdAt: 1,
});

function fixture() {
  return [
    message('cmp_1', 400),
    message('m_1', 800),
    message('m_2', 800),
    message('m_3', 800),
    message('m_4', 800),
  ];
}

test('trim keeps the compaction summary when it is preserved', () => {
  let builder = new FrameContextBuilder({ contextWindowTokens: 1000 });
  let result = builder.trimToFit(fixture(), 500, { preserveFrameIDs: [ 'cmp_1' ] });

  // Guard against a vacuous pass: a trim must actually have happened.
  assert.ok(result.trimmedFrames > 0, 'the budget must force a trim, or this proves nothing');
  assert.equal(
    result.frames.some((frame) => frame.id === 'cmp_1'),
    true,
    'the compaction summary must survive the trim: it is the session memory',
  );
});

test('the preserved summary survives while older history is dropped', () => {
  let builder = new FrameContextBuilder({ contextWindowTokens: 1000 });
  let result = builder.trimToFit(fixture(), 500, { preserveFrameIDs: [ 'cmp_1' ] });

  assert.equal(result.frames.some((frame) => frame.id === 'm_1'), false, 'the oldest frame should be trimmed first');
  assert.equal(
    result.frames.some((frame) => frame.id === 'm_4'),
    true,
    'the newest frame must be kept: it is the turn in progress',
  );
});

test('without preservation the summary is dropped, which is why the service must pass it', () => {
  // This is the negative control. It asserts the CURRENT behaviour of an unpreserved
  // trim so the load-bearing nature of `preserveFrameIDs` is pinned rather than
  // assumed; if the default ever changes, this fails and forces a re-read.
  let builder = new FrameContextBuilder({ contextWindowTokens: 1000 });
  let result = builder.trimToFit(fixture(), 500, {});

  assert.ok(result.trimmedFrames > 0, 'the budget must force a trim');
  assert.equal(
    result.frames.some((frame) => frame.id === 'cmp_1'),
    false,
    'an unpreserved trim drops the summary -- the service must therefore preserve it',
  );
});

test('a trim reports a token count within the budget it was given', () => {
  let builder = new FrameContextBuilder({ contextWindowTokens: 1000 });
  let result = builder.trimToFit(fixture(), 500, { preserveFrameIDs: [ 'cmp_1' ] });

  assert.ok(
    result.contextTokens <= 500,
    `trimmed context must fit the budget, got ${result.contextTokens}`,
  );
});
