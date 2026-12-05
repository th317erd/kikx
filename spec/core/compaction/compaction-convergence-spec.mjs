'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  COMPACTION_FRAME_KIND,
  COMPACTION_FRAME_TYPE,
  FrameContextBuilder,
} from '../../../src/core/compaction/index.mjs';

// A compaction pass must be able to CONVERGE. `selectCompactionWindow` always
// puts the newest compaction frame at the head of its candidate list, so with no
// frames after the boundary the window is that single summary - and because the
// summary itself is counted against the trigger, `shouldCompact` stayed true
// forever. Every further turn then paid for a summariser call over
// byte-identical input that could not reduce anything.
//
// The fix: a pass whose only candidate is the summary it would replace is not a
// pass at all. The second test is the negative control - it proves the fix does
// not simply switch compaction off.

function compactionFrame(id, order, summary, boundaryOrder) {
  return {
    id,
    type: COMPACTION_FRAME_TYPE,
    order,
    sessionID: 'ses_1',
    interactionID: `int_${order}`,
    authorType: 'system',
    authorID: 'internal:compaction',
    createdAt: order,
    updatedAt: order,
    timestamp: order,
    hidden: false,
    deleted: false,
    content: {
      kind: COMPACTION_FRAME_KIND,
      status: 'complete',
      text: summary,
      summary,
      boundaryFrameID: 'msg_1',
      boundaryOrder,
    },
  };
}

function messageFrame(id, type, text, order) {
  return {
    id,
    type,
    order,
    sessionID: 'ses_1',
    interactionID: `int_${order}`,
    authorType: type === 'UserMessage' ? 'user' : 'agent',
    authorID: type === 'UserMessage' ? 'user' : 'agent_1',
    createdAt: order,
    updatedAt: order,
    timestamp: order,
    hidden: false,
    deleted: false,
    content: { text },
  };
}

const LONG_SUMMARY = 'prior work summary. '.repeat(20);

function builder() {
  return new FrameContextBuilder({
    contextWindowTokens: 100,
    promptReserveTokens: 10,
  });
}

test('a finished compaction does not re-trigger on its own summary', () => {
  // Only the boundary frame exists: everything before it is already summarised
  // and nothing has arrived after it.
  let frames = [
    messageFrame('msg_1', 'UserMessage', 'old user', 1),
    compactionFrame('cmp_1', 2, LONG_SUMMARY, 1),
  ];

  let result = builder().build(frames);

  // The summary alone clears the trigger - that is the whole trap.
  assert.ok(
    result.contextTokens >= Math.floor(result.hardLimit * 0.3),
    'precondition: the summary alone must exceed the trigger for this test to mean anything',
  );
  assert.equal(result.shouldCompact, false, 'nothing new to summarise: the trigger must be false');
  assert.equal(result.compactionWindow.hasNewContent, false, 'the window carries no new content');
  // The summary stays in the window on purpose: the summariser needs it for
  // continuity. It just must never be the reason to run.
  assert.deepEqual(
    result.compactionWindow.frames.map((item) => item.id),
    [ 'cmp_1' ],
    'the window is only the summary it would replace',
  );
});

test('control: a finished compaction still re-triggers when new frames arrived', () => {
  // Same session, but two real frames after the boundary. This MUST stay true,
  // otherwise the fix above is just compaction switched off.
  let frames = [
    messageFrame('msg_1', 'UserMessage', 'old user', 1),
    compactionFrame('cmp_1', 2, LONG_SUMMARY, 1),
    messageFrame('msg_2', 'UserMessage', 'fresh user question', 3),
    messageFrame('msg_3', 'AgentMessage', 'fresh agent reply', 4),
  ];

  // Budget generous on purpose: this test is about the guard, not the walk-forward.
  let result = builder().build(frames, { compactionContextBudgetTokens: 10_000 });

  assert.equal(result.shouldCompact, true, 'new post-boundary frames must still trigger a pass');
  assert.ok(result.compactionWindow.frames.length > 0, 'a window must be selected');
  assert.ok(
    result.compactionWindow.frames.some((item) => item.id !== 'cmp_1'),
    'the window must contain something other than the summary it would replace',
  );
});
