'use strict';

// Rule 3 names four closes that must all ride the receipt window: an agent
// revoking a question, an answer given in another tab, the X on the frame, and
// the bottom Dismiss. The first two arrive as terminal runtime events and are
// covered by question-graceful-close-spec; the two the USER presses had no
// settle assertion at all, so nothing would have failed if either started
// deleting the row again.
//
// These drive the real handlers the two controls call:
//   X              -> dismissQuestionAnswer (answer with the silent marker)
//   bottom Dismiss -> dismissQuestion       (/dismiss, then the local settle)
//
// and assert the same contract as the event path: the row survives with its
// deadline, and the typed draft survives with it until retirement clears both.

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);

const { installDom } = await import('./support/mini-dom.mjs');
installDom();

const {
  createQuestionsState,
  expiredSettledQuestions,
  isSettledPendingRetirement,
  retireQuestion,
} = await import('../../src/client/state/questions-state.mjs');
const {
  dismissQuestion,
  dismissQuestionAnswer,
  SETTLE_WINDOW_MS,
} = await import('../../src/client/components/kikx-inbox-view.mjs');
const {
  answerDraftStore,
  getAnswerDraft,
  setAnswerDraft,
} = await import('../../src/client/state/question-drafts.mjs');

function openQuestion(overrides = {}) {
  return {
    id: 'q_1',
    text: 'Which database should we use?',
    status: 'open',
    askedAt: 1000,
    ...overrides,
  };
}

function makeApp(draft = '') {
  let app = {
    _state: { questionsState: createQuestionsState(), selectedSessionID: 'ses_1' },
    _syncQuestionShell: () => true,
    _requestRender: () => {},
    _postJSON: async () => ({ ok: true, data: {} }),
  };
  app._state.questionsState.questions = [ openQuestion() ];
  if (draft)
    setAnswerDraft(answerDraftStore(app), 'q_1', draft);
  return app;
}

function row(app) {
  return app._state.questionsState.questions.find((entry) => entry.id === 'q_1');
}

test('the X settles the row into its countdown instead of deleting it', async () => {
  let app = makeApp();

  let outcome = await dismissQuestionAnswer(app, 'q_1', {
    postJSON: async () => ({ data: { question: { answeredAt: Date.now() } } }),
    announce: () => {},
  });

  assert.equal(outcome.ok, true);
  let settled = row(app);
  assert.ok(settled, 'the dismissal is a receipt, not a deletion');
  assert.equal(settled.status, 'dismissed');
  assert.equal(settled.settleAfter, SETTLE_WINDOW_MS, 'the current window, not a new one');
  assert.ok(settled.closedAt > 0);
  assert.ok(isSettledPendingRetirement(settled));
});

test('the bottom Dismiss settles the row the same way', async () => {
  let app = makeApp();

  let ok = await dismissQuestion(app, 'q_1', 'no longer relevant');

  assert.equal(ok, true);
  let settled = row(app);
  assert.ok(settled, 'the bottom Dismiss must not make the row vanish');
  assert.equal(settled.status, 'dismissed');
  assert.equal(settled.settleAfter, SETTLE_WINDOW_MS);
  assert.ok(isSettledPendingRetirement(settled));
});

test('the X keeps the typed draft until the row is retired', async () => {
  let app = makeApp('half-typed answer');

  await dismissQuestionAnswer(app, 'q_1', {
    postJSON: async () => ({ ok: true, data: {} }),
    announce: () => {},
  });

  let store = answerDraftStore(app);
  assert.equal(getAnswerDraft(store, 'q_1'), 'half-typed answer',
    'a close must not eat text the user was still typing');

  let settled = row(app);
  let deadline = settled.closedAt + settled.settleAfter;
  assert.deepEqual(expiredSettledQuestions([ settled ], deadline - 1), [],
    'nothing is retired before the window ends');
  assert.deepEqual(expiredSettledQuestions([ settled ], deadline), [ 'q_1' ]);

  app._state.questionsState.questions = retireQuestion([ settled ], 'q_1');
  assert.deepEqual(app._state.questionsState.questions, [],
    'retirement is the only thing that removes it, and it takes the draft with it');
});

test('a row that was already terminal is not reopened by a failed dismissal', async () => {
  let app = makeApp();
  app._state.questionsState.questions = [ openQuestion({ status: 'answered', closedAt: 5, settleAfter: SETTLE_WINDOW_MS }) ];

  await dismissQuestionAnswer(app, 'q_1', {
    postJSON: async () => { throw new Error('offline'); },
    announce: () => {},
  });

  let settled = row(app);
  assert.ok(settled);
  assert.equal(settled.status, 'answered', 'an existing settlement is not undone by our own failure');
});
