'use strict';

// Owner question-frame rework #3 (2026-12-08): NO Question may ever vanish
// instantly — not on agent revoke, not when answered elsewhere, not on any
// close, and never while text is being typed. Every close rides the EXISTING
// countdown window (the 60-second receipt), and the typed draft survives the
// close, cleared only when the row actually retires.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { installDom } = await import('./support/mini-dom.mjs');
installDom();

const { applyQuestionEvent } =
  await import('../../src/client/state/questions-state.mjs');
const { getAnswerDraft, setAnswerDraft } =
  await import('../../src/client/state/question-drafts.mjs');
const { applyRuntimeQuestionEvent } = await import('../../src/client/components/kikx-runtime-events.mjs');

function openState() {
  return { questions: [], counts: { open: 0 } };
}

const GRACE_MS = 60_000;

test('a terminal update with NO settled timestamp still gets the grace window — never instant deletion', () => {
  const state = openState();
  applyQuestionEvent(state, {
    type: 'question.updated',
    payload: {
      question: {
        id: 'q1',
        text: 'Land it?',
        status: 'undeliverable',
        settledAt: 0,
        answeredAt: 0,
        settleAfter: 0,
      },
    },
  });

  assert.equal(state.questions.length, 1,
    'the row MUST stay through the countdown window (today: deleted instantly = the yank)');
  const row = state.questions[0];
  assert.equal(row.status, 'undeliverable', 'still terminal');
  assert.equal(row.settleAfter, GRACE_MS, 'the existing 60-second window applies');
  assert.ok(row.closedAt > 0, 'a deadline exists so the retire sweep can collect it');
});

test('a close event does NOT clear the draft being typed — only retirement does', () => {
  const questionsState = openState();
  const app = {
    _state: { questionsState, selectedSessionID: 's1' },
    _answerDrafts: new Map(),
    _syncQuestionShell: () => false,
    _requestRender: () => {},
  };
  setAnswerDraft(app._answerDrafts, 'q1', 'half a reply the user is typing');

  applyRuntimeQuestionEvent(app, {
    type: 'question.updated',
    question: {
      id: 'q1',
      text: 'Land it?',
      status: 'answered',
      settledAt: 0,
      answeredAt: 0,
      settleAfter: 0,
      answer: 'answered by someone else',
      answerSource: 'user',
    },
  });

  assert.equal(getAnswerDraft(app._answerDrafts, 'q1'), 'half a reply the user is typing',
    'typed text survives the close (today: cleared instantly on the terminal status)');
  assert.equal(questionsState.questions.length, 1, 'and the row is in its grace window');
});
