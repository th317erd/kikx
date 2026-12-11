'use strict';

// Owner rule (annotated screenshot, 2026-12-08): the Question card's collapsed
// line is a BOT-PROVIDED summary, REQUIRED to call the tool and REQUIRED to be
// SHORT. The tool boundary enforces that (see ask-user-tool-spec).
//
// What had no spec at all was the OTHER half: that the bot's summary survives
// the write. It does not. `normalizeQuestionList` is an allow-list and `summary`
// was not on it, so `entry.summary` was `undefined` by the time
// `createQuestions` built the doc, the doc stored `summary: null`, and the
// client fell back to the question's first line and hard-sliced it at 159
// characters with an ellipsis. That is the exact "just TRUNCATE the Summary"
// failure the owner called out.
//
// `question-doc.mjs` warns about precisely this: "A field that is not named
// there does not survive a read-modify-write — it is silently dropped. That is
// how `defaultAnswer` was lost the first time it was added." `summary` was the
// same bug, one field later.

import assert from 'node:assert/strict';
import test from 'node:test';

import { QuestionsStore } from '../../../src/core/questions/index.mjs';
import { normalizeQuestionList } from '../../../src/core/questions/question-doc.mjs';


const SUMMARY = 'Push the 106 + 1 unpushed commits to GitHub, or leave them local?';

function createClient() {
  return {
    files: new Map(),
    async getFile(path) {
      if (!this.files.has(path))
        throw Object.assign(new Error(`missing ${path}`), { status: 404 });

      return JSON.parse(JSON.stringify(this.files.get(path)));
    },
    async putFile(path, body) {
      this.files.set(path, JSON.parse(JSON.stringify(body)));
      return { path };
    },
    async list(path, options = {}) {
      let prefix = path.endsWith('/') ? path : `${path}/`;
      let recursive = options.recursive === true;
      let items = [];

      for (let key of this.files.keys()) {
        if (!key.startsWith(prefix))
          continue;

        let rest = key.slice(prefix.length);
        if (!recursive && rest.includes('/'))
          continue;

        if (options.glob && !rest.endsWith(options.glob.replace(/^\*/, '')))
          continue;

        items.push({ path: key });
      }

      return { items, total: items.length, hasMore: false };
    },
  };
}

function createStore(db) {
  return new QuestionsStore({
    db,
    clock: () => 1000,
    idGenerator: () => 'q_1',
  });
}

test('normalizeQuestionList KEEPS the bot-provided summary', () => {
  let [ entry ] = normalizeQuestionList([ { text: 'Push or hold?', summary: SUMMARY } ]);
  assert.equal(entry.summary, SUMMARY,
    'the allow-list must carry summary through, or the doc is written with null');
});

test('the stored question doc round-trips the bot-provided summary verbatim', async () => {
  let db = createClient();
  let store = createStore(db);

  let created = await store.createQuestions({
    questions: [ { text: `Push or hold?\n\nA wall of measured detail.`, summary: SUMMARY } ],
    mode: 'wait',
    sessionID: 'session_1',
    agentID: 'agent_1',
  });

  assert.equal(created.questions[0].summary, SUMMARY, 'createQuestions returns the summary');

  // The read path is a different function on the same allow-list: if either one
  // drops the field, the card falls back to truncating the question text.
  let reloaded = await store.getQuestion('q_1');
  assert.equal(reloaded.summary, SUMMARY, 'getQuestion reads the summary back');
});

test('a summary longer than the schema cap is rejected, never silently truncated', () => {
  let long = 'x'.repeat(200);
  assert.throws(
    () => normalizeQuestionList([ { text: 'Q?', summary: long } ]),
    /summary/i,
    'an over-long summary is an error the agent can correct — not a silent slice',
  );
});

// Scope, stated precisely because it is easy to over-reach: the owner said the
// summary is "REQUIRED to call the tool". Absence is refused at the TOOL. The
// store still accepts a summary-less question — legacy rows predate the field,
// and maintenance/migration callers have no ask to summarise. What the store
// must never do is accept one and then throw it away.
test('the store tolerates a legacy question with no summary, and reports null', () => {
  let [ entry ] = normalizeQuestionList([ { text: 'Legacy question?' } ]);
  assert.equal(entry.summary, null, 'absent stays absent — not fabricated from the text');
});

test('a summary that narrates the asking is refused even off the tool path', () => {
  assert.throws(
    () => normalizeQuestionList([ { text: 'Q?', summary: 'I will ask the user about the patches' } ]),
    /narrat/i,
  );
});
