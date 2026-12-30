'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { isSupersededCoordinatorNotice } from '../../../src/core/agents/coordinator-notice-coalescing.mjs';

test('an older coordinator notice from the same author is superseded by a newer one', () => {
  let older = {
    id: 'notice_1',
    type: 'AgentMessage',
    authorID: 'worker_1',
    targetAgentID: 'coord_1',
    order: 10,
    content: { coordinatorNoticeKind: 'progress', text: 'old' },
  };
  let newer = {
    id: 'notice_2',
    type: 'AgentMessage',
    authorID: 'worker_1',
    targetAgentID: 'coord_1',
    order: 20,
    content: { coordinatorNoticeKind: 'end-turn', text: 'new' },
  };
  assert.equal(isSupersededCoordinatorNotice(older, [ older, newer ], 'coord_1'), true);
  assert.equal(isSupersededCoordinatorNotice(newer, [ older, newer ], 'coord_1'), false);
});

test('notices from other authors, targets, or non-notices are not coalesced away', () => {
  let notice = {
    id: 'notice_1',
    type: 'AgentMessage',
    authorID: 'worker_1',
    targetAgentID: 'coord_1',
    order: 10,
    content: { coordinatorNoticeKind: 'progress' },
  };
  let otherAuthor = { ...notice, id: 'notice_2', authorID: 'worker_2', order: 20 };
  let otherTarget = { ...notice, id: 'notice_3', targetAgentID: 'coord_2', order: 20 };
  let human = { ...notice, id: 'human_1', authorID: 'worker_1', type: 'UserMessage', order: 30, content: { text: 'hi' } };
  assert.equal(isSupersededCoordinatorNotice(notice, [ notice, otherAuthor ], 'coord_1'), false);
  assert.equal(isSupersededCoordinatorNotice(notice, [ notice, otherTarget ], 'coord_1'), false);
  assert.equal(isSupersededCoordinatorNotice(notice, [ notice, human ], 'coord_1'), true);
  assert.equal(isSupersededCoordinatorNotice({ ...notice, content: {} }, [ notice, otherAuthor ], 'coord_1'), false);
});
