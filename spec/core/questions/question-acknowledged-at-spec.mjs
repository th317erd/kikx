'use strict';

// Spec 21 (filter-system §3/§16): `acknowledged_at` is set ONLY by
// Acknowledge or Respond — both actions qualify — and rendering never sets
// it. `read` derives from it; it is never stored as hidden. Assert: the
// timestamp appears/advances on an action and is absent otherwise.
//
// Answering a question IS a qualifying action (doc line 69-71: "answering a
// question sets acknowledged_at"), and the badge's unread trigger migrates to
// this field — viewing/marking-read must leave it untouched.

import test from 'node:test';
import assert from 'node:assert/strict';

import { QuestionsStore } from '../../../src/core/questions/questions-store.mjs';

const T0 = 1_700_000_000_000;

function createDB() {
  let files = new Map();
  return {
    async getFile(path) {
      if (!files.has(path)) {
        let error = new Error('not found');
        error.status = 404;
        throw error;
      }
      return JSON.parse(files.get(path));
    },
    async putFile(path, body) {
      files.set(path, JSON.stringify(body));
    },
    async deleteFile(path) {
      files.delete(path);
    },
    async listDirectory() {
      return { items: [ ...files.keys() ].map((path) => ({ path })) };
    },
  };
}

function createStore(db) {
  let queue = [ 'q_ack_1', 'q_ack_2', 'q_ack_3' ];
  return new QuestionsStore({
    db,
    clock: () => T0,
    idGenerator: () => queue.shift(),
    rootPath: '/kikx',
  });
}

async function ask(store) {
  let result = await store.createQuestions({
    sessionID: 'session_1',
    agentID: 'agent_1',
    questions: [ { text: 'Ship the fix?', summary: 'Ship the fix?', timeoutSeconds: 60 } ],
  });
  return result.questionIDs[0];
}

test('spec 21: a fresh question carries no acknowledged_at', async () => {
  let store = createStore(createDB());
  let id = await ask(store);
  let question = await store.getQuestion(id);
  assert.equal(question.acknowledgedAt ?? null, null,
    'absent until an action qualifies');
});

test('spec 21: answering sets acknowledged_at — Respond qualifies', async () => {
  let store = createStore(createDB());
  let id = await ask(store);
  await store.answerQuestion(id, { answer: 'Postgres.', answerSource: 'user' });
  let question = await store.getQuestion(id);
  assert.equal(question.acknowledgedAt, T0,
    'the timestamp appears at the action moment');
  assert.notEqual(question.hidden, true,
    'acknowledgment is never stored as hidden — the message always shows');
});

test('spec 21: marking read never sets it (rendering/reading is not an action)', async () => {
  let store = createStore(createDB());
  let id = await ask(store);
  await store.markRead(id);
  let question = await store.getQuestion(id);
  assert.equal(question.acknowledgedAt ?? null, null,
    'the read path advances readAt only — acknowledged_at is action-only');
  assert.ok(question.readAt, 'precondition: readAt did advance');
});
