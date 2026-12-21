'use strict';

// Owner Vision 2026-12-21 (point 7): bots misunderstood the question `summary`
// argument — they kept supplying a truncated COPY of the full question text
// instead of a summary OF THE QUESTION ITSELF. The fix is the explicit rename
// `summaryOfQuestionItself` plus a tool definition that spells out the rule,
// and a validator that refuses a truncated copy of the question text.

import assert from 'node:assert/strict';
import test from 'node:test';

import { AskUserTool, QuestionListTool } from '../../../src/core/tools/index.mjs';
import { QuestionsStore } from '../../../src/core/questions/index.mjs';
import { normalizeQuestionList } from '../../../src/core/questions/question-doc.mjs';
import { buildStartBrief } from '../../../src/core/plugins/agent-brief-template.mjs';

const ITEM = AskUserTool.inputSchema.properties.questions.items;
const PROPERTY = ITEM.properties.summaryOfQuestionItself;

test('the schema names summaryOfQuestionItself and requires it', () => {
  assert.ok(PROPERTY, 'summaryOfQuestionItself is a declared per-question property');
  assert.equal(PROPERTY.type, 'string');
  assert.equal(PROPERTY.maxLength, 160, 'SHORT — hard cap in the schema');
  assert.ok(ITEM.required.includes('summaryOfQuestionItself'),
    'summaryOfQuestionItself is required to call the tool');
  assert.equal(ITEM.properties.summary, undefined,
    'the ambiguous old `summary` name is gone from the schema');
});

test('the description spells out: OF THE QUESTION ITSELF, not context/details, never a truncated copy', () => {
  const description = PROPERTY.description || '';
  assert.match(description, /question itself/i);
  assert.match(description, /not a summary of the (surrounding )?(context|details|background)/i,
    'description must say it is not a summary of the surrounding context/details');
  assert.match(description, /never (?:be )?a truncated copy/i,
    'description must explicitly ban a truncated copy of the question text');
  assert.match(description, /example/i, 'a good example belongs in the prompt');
});

test('the help spells out the same rule so the help tool teaches it too', () => {
  const help = AskUserTool.help;
  assert.match(help, /summaryOfQuestionItself/);
  assert.match(help, /question itself/i);
  assert.match(help, /truncated copy/i);
});

test('the brief tool map names summaryOfQuestionItself and forbids a truncated copy', () => {
  const { text } = buildStartBrief({});
  const toolSection = text.slice(text.indexOf('Tools:'));
  assert.match(toolSection, /summaryOfQuestionItself/);
  assert.match(toolSection, /truncated copy|question itself/i);
});

test('the tool accepts summaryOfQuestionItself and stores it as the question summary', async () => {
  let aeordb = createClient();
  let questionsStore = createStore(aeordb, [ 'group_1', 'q_1' ]);
  let tool = createTool({ aeordb, questionsStore });

  let result = await tool.execute({
    questions: [ {
      text: 'Should we land the five release patches now, or hold them for review?',
      summaryOfQuestionItself: 'Land the five release patches now, or hold for review?',
    } ],
    mode: 'wait',
  });

  assert.equal(result.questions[0].summary, 'Land the five release patches now, or hold for review?');
  assert.equal(aeordb.files.get('/kikx/questions/q_1.json').summary,
    'Land the five release patches now, or hold for review?');
});

test('a missing summaryOfQuestionItself is refused and the error names the argument', async () => {
  let aeordb = createClient();
  let questionsStore = createStore(aeordb, []);
  let tool = createTool({ aeordb, questionsStore });

  await assert.rejects(
    () => tool.execute({ questions: [ { text: 'Should I land it?' } ], mode: 'wait' }),
    /summaryOfQuestionItself/,
    'no summaryOfQuestionItself, no question — and the error names the argument',
  );
});

const WALL = 'Correcting the scope of the release-route question, and folding in the second one '
  + 'because the first draft missed a detail the owner cares about. '
  + 'WHAT CHANGED SINCE I ASKED. A very long second line that keeps going and going and going. '
  + 'THE DECISION I NEED. Pick a, b, c, or d for the release-route scope.';

test('a truncated copy of the question text is refused at the tool', async () => {
  let aeordb = createClient();
  let questionsStore = createStore(aeordb, []);
  let tool = createTool({ aeordb, questionsStore });

  await assert.rejects(
    () => tool.execute({
      questions: [ { text: WALL, summaryOfQuestionItself: `${WALL.slice(0, 159)}…` } ],
      mode: 'wait',
    }),
    /truncat/i,
    'a truncated copy of the body is not a summary of the question itself',
  );
});

test('a truncated copy of the question text is refused by the normalizer too (off the tool path)', () => {
  assert.throws(
    () => normalizeQuestionList([ { text: WALL, summaryOfQuestionItself: WALL.slice(0, 160) } ]),
    /truncat/i,
  );
});

test('the legacy `summary` key still works for callers built before the rename', async () => {
  let aeordb = createClient();
  let questionsStore = createStore(aeordb, [ 'group_1', 'q_1' ]);
  let tool = createTool({ aeordb, questionsStore });

  let result = await tool.execute({
    questions: [ { text: 'Ship the fix?', summary: 'Ship the fix?' } ],
    mode: 'wait',
  });
  assert.equal(result.questions[0].summary, 'Ship the fix?');
});

function createTool({ aeordb, questionsStore }) {
  return withDigest(new AskUserTool({
    agent: { id: 'agent_1', name: 'Zav' },
    session: { id: 'session_1' },
    frame: { id: 'frame_root', interactionID: 'interaction_1' },
    services: { aeordb, questionsStore },
    questionsStore,
  }), { questionsStore, session: { id: 'session_1' } });
}

function createStore(aeordb, ids) {
  let queue = [ ...ids ];
  return new QuestionsStore({
    aeordb,
    clock: (() => {
      let now = 1000;
      return () => now++;
    })(),
    idGenerator: () => {
      let next = queue.shift();
      if (next == null)
        throw new Error('idGenerator exhausted');
      return next;
    },
  });
}

function createClient() {
  return {
    files: new Map(),
    async getFile(path) {
      if (!this.files.has(path)) {
        let error = new Error('Not found');
        error.status = 404;
        throw error;
      }
      return this.files.get(path);
    },
    async putFile(path, body) {
      this.files.set(path, JSON.parse(JSON.stringify(body)));
      return { path };
    },
    async deleteFile(path) {
      this.files.delete(path);
      return { path };
    },
    async list(path, options = {}) {
      let prefix = path.endsWith('/') ? path : `${path}/`;
      let glob = options.glob || null;
      let pattern = glob ? new RegExp(`^${glob.replace(/\./g, '\\.').replace(/\*/g, '[^/]*')}$`) : null;
      let items = [];
      for (let key of this.files.keys()) {
        if (!key.startsWith(prefix))
          continue;
        let rest = key.slice(prefix.length);
        if (rest.includes('/'))
          continue;
        if (pattern && !pattern.test(rest))
          continue;
        items.push({ path: key });
      }
      return { items, total: items.length, hasMore: false };
    },
  };
}

async function currentQuestionDigest(context) {
  let lister = new QuestionListTool(context);
  let listed = await lister.execute({});
  return listed.openDigest;
}

function withDigest(tool, context) {
  let execute = tool.execute.bind(tool);
  tool.execute = async (params = {}) => {
    let observedQuestionDigest = params.observedQuestionDigest
      || await currentQuestionDigest(context);
    return execute({ ...params, observedQuestionDigest });
  };
  return tool;
}
