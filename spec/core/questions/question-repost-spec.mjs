'use strict';

// Owner rule (rework #4, locked 2026-12-08): posting an answer is ALWAYS
// allowed — even when one has already been posted (default, agent, or user).
// A re-post is wrapped for the agent as:
//   "The user has updated their response to the following question:"
// followed by literally what the prompt already says (the question + answer).
// The prefix is FIXED — no diff, no "what changed", "Updated" always.

import assert from 'node:assert/strict';
import test from 'node:test';

import { answerQuestion } from '../../../src/core/questions/question-answering.mjs';
import { buildAnswerPromptText } from '../../../src/core/questions/question-wake.mjs';

const PREFIX = 'The user has updated their response to the following question:';

function makeStore(question) {
  const saved = { value: null };
  return {
    saved,
    withLock: async (id, fn) => fn(),
    getQuestion: async () => question,
    clock: () => 7_777,
    aeordb: { putFile: async (path, doc) => { saved.value = doc; } },
    writeIndexes: async () => {},
    questionPath: (id) => `/kikx/questions/${id}.json`,
  };
}

function openQuestion(overrides = {}) {
  return {
    id: 'q_1',
    status: 'open',
    text: 'Land the patches?',
    answer: null,
    answerSource: null,
    agentID: 'agent_1',
    sessionID: 'session_1',
    deleted: false,
    askedAt: 1_000,
    ...overrides,
  };
}

test('a second answer is ACCEPTED — no 409 — and counts the post', async () => {
  let question = openQuestion();
  let store = makeStore(question);

  await answerQuestion(store, 'q_1', { answer: 'first answer', answerSource: 'user' });
  assert.equal(store.saved.value.answer, 'first answer', 'first post stored');
  assert.equal(store.saved.value.answerPostCount, 1, 'the first post is post 1');

  // Feed the stored doc back as the now-answered question (as the real store
  // re-reads it), then post AGAIN — today this throws a 409 conflict.
  store.getQuestion = async () => store.saved.value;
  const second = await answerQuestion(store, 'q_1', { answer: 'second answer', answerSource: 'user' });

  assert.equal(second.answer, 'second answer', 'the new answer replaces the stored one');
  assert.equal(second.answerPostCount, 2, 'and the repost is counted');
  assert.equal(second.status, 'answered', 'still answered');
});

test('the agent prompt for a repost opens with the FIXED update prefix', () => {
  const text = buildAnswerPromptText({
    id: 'q_1',
    status: 'answered',
    text: 'Land the patches?',
    answer: 'yes, land them',
    answerSource: 'user',
    askedAt: 1_000,
    answeredAt: 2_000,
    answerPostCount: 2,
    contextRefs: [],
  });

  assert.ok(text.startsWith(PREFIX),
    `repost prompt must start with the exact owner prefix, got: ${text.slice(0, 90)}`);
  assert.match(text, /Q: Land the patches\?/, 'followed by literally today prompt (the question)');
  assert.match(text, /A: yes, land them/, 'and the new answer');
  assert.ok(!/what changed|diff/i.test(text), 'no diff, no change-list — owner said too complex');
});

test('a FIRST answer keeps the plain prompt — no wrapper', () => {
  const text = buildAnswerPromptText({
    id: 'q_1',
    status: 'answered',
    text: 'Land the patches?',
    answer: 'yes',
    answerSource: 'user',
    askedAt: 1_000,
    answeredAt: 2_000,
    answerPostCount: 1,
    contextRefs: [],
  });

  assert.ok(!text.includes(PREFIX), 'the first post is not an update');
  assert.match(text, /The user answered your question/, 'plain original opener');
});
