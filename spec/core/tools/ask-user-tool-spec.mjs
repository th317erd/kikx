'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { AskUserTool, QuestionListTool } from '../../../src/core/tools/index.mjs';
import { QuestionsStore } from '../../../src/core/questions/index.mjs';

test('AskUserTool persists questions and resolves without any answer existing', async () => {
  let aeordb = createClient();
  let questionsStore = createStore(aeordb, [ 'group_1', 'q_1', 'q_2' ]);
  let tool = createTool({ aeordb, questionsStore });

  let result = await tool.execute({
    questions: [
      { text: 'Which database should the prod bot use?', summary: 'Choose the production database.' },
      { text: 'Should answered questions stay in the sidebar?', summary: 'Keep answered questions in the sidebar?', priority: 'high' },
    ],
    mode: 'wait',
  });

  // Always-async: the promise resolves with no answer in existence.
  assert.equal(result.status, 'pending');
  assert.equal(result.groupID, 'group_1');
  assert.deepEqual(result.questionIDs, [ 'q_1', 'q_2' ]);
  assert.equal(result.mode, 'wait');
  assert.match(result.message, /pending/i);
  assert.ok(result.questions.every((question) => question.id));
  assert.ok(result.questions.every((question) => !('answer' in question) || question.answer == null));

  // Persisted before returning.
  let first = aeordb.files.get('/kikx/questions/q_1.json');
  assert.equal(first.status, 'open');
  assert.equal(first.answer, null);
  assert.equal(first.agentID, 'agent_1');
  assert.equal(first.sessionID, 'session_1');

  // Free-form only (D-4).
  assert.ok(!('options' in first));
});

test('AskUserTool stamps the agent, session, and context references', async () => {
  let aeordb = createClient();
  let questionsStore = createStore(aeordb, [ 'group_1', 'q_1' ]);
  let tool = createTool({ aeordb, questionsStore });

  await tool.execute({
    questions: [ {
      text: 'Which session should own this?',
      summary: 'Pick the owning session for the new project.',
      contextRefs: [
        { type: 'session', id: 'session_9', label: 'Parent project' },
        { type: 'frame', id: 'frame_9' },
      ],
    } ],
    mode: 'continue',
  });

  let persisted = aeordb.files.get('/kikx/questions/q_1.json');
  assert.equal(persisted.mode, 'continue');
  assert.equal(persisted.agentID, 'agent_1');
  assert.equal(persisted.sessionID, 'session_1');
  assert.equal(persisted.toolCallFrameID, 'frame_root');
  assert.equal(persisted.contextRefs.length, 2);
  assert.equal(persisted.contextRefs[0].type, 'session');
  assert.equal(persisted.contextRefs[0].id, 'session_9');
  assert.equal(persisted.contextRefs[0].label, 'Parent project');
  assert.equal(persisted.contextRefs[1].type, 'frame');

  // The focus todo rides along so a stale answer still has its frame of reference.
  assert.equal(persisted.focusAtAsk, 'Ship ask-user');
  assert.deepEqual(persisted.todoIDs, [ 'todo_1' ]);
});

test('AskUserTool requires no permission prompt', async () => {
  let aeordb = createClient();
  let questionsStore = createStore(aeordb, [ 'group_1', 'q_1' ]);
  let tool = createTool({ aeordb, questionsStore });

  // riskLevel 'none' short-circuits checkPermissions: no permissions service is present.
  assert.equal(AskUserTool.riskLevel, 'none');
  await assert.doesNotReject(() => tool.execute({ questions: [ { text: 'Anyone?', summary: 'Asking if anyone is around.' } ], mode: 'wait' }));
});

test('AskUserTool reports every question as a first-class reference', async () => {
  let aeordb = createClient();
  let questionsStore = createStore(aeordb, [ 'group_1', 'q_1', 'q_2' ]);
  let tool = createTool({ aeordb, questionsStore });

  let result = await tool.execute({
    questions: [ { text: 'First question?', summary: 'First of two questions.' }, { text: 'Second question?', summary: 'Second of two questions.' } ],
    mode: 'wait',
  });

  let references = AskUserTool.referencesFor(result);
  assert.equal(references.length, 2);
  assert.deepEqual(references.map((entry) => entry.type), [ 'question', 'question' ]);
  assert.deepEqual(references.map((entry) => entry.id), [ 'q_1', 'q_2' ]);
  assert.equal(references[0].label, 'First question?');
  assert.equal(references[0].sessionID, 'session_1');

  // Every reference satisfies the only contract: non-empty type and id.
  for (let reference of references) {
    assert.ok(typeof reference.type === 'string' && reference.type !== '');
    assert.ok(typeof reference.id === 'string' && reference.id !== '');
  }
});

test('AskUserTool rejects invalid input without persisting anything', async () => {
  let aeordb = createClient();
  let questionsStore = createStore(aeordb, [ 'group_1' ]);
  let tool = createTool({ aeordb, questionsStore });

  await assert.rejects(
    () => tool.execute({ questions: [], mode: 'wait' }),
    /at least one question/,
  );
  await assert.rejects(
    () => tool.execute({ questions: [ { text: '' } ], mode: 'wait' }),
    /text must be a non-empty string/,
  );
  await assert.rejects(
    () => tool.execute({ questions: [ { text: 'ok', options: [ 'y', 'n' ] } ], mode: 'wait' }),
    /must not carry options/,
  );

  assert.equal([ ...aeordb.files.keys() ].filter((path) => path.startsWith('/kikx/questions/')).length, 0);
});

test('AskUserTool emits one Question frame per question and links each to its doc', async () => {
  let aeordb = createClient();
  let questionsStore = createStore(aeordb, [ 'group_1', 'q_1', 'q_2' ]);
  let merged = [];
  let frameEngine = {
    idGenerator: (() => {
      let index = 0;
      return () => `frame_q_${++index}`;
    })(),
    merge(frames) {
      merged.push(...frames);
      return frames;
    },
  };
  let tool = createTool({ aeordb, questionsStore, frameEngine });

  await tool.execute({
    questions: [ { text: 'First?', summary: 'First frame question.' }, { text: 'Second?', summary: 'Second frame question.' } ],
    mode: 'wait',
  });

  // D-3: one frame per question, tied by groupID, in P1 without a registered renderer.
  assert.equal(merged.length, 2);
  assert.deepEqual(merged.map((frame) => frame.type), [ 'Question', 'Question' ]);
  assert.deepEqual(merged.map((frame) => frame.content.groupID), [ 'group_1', 'group_1' ]);
  assert.deepEqual(merged.map((frame) => frame.content.index), [ 1, 2 ]);
  assert.deepEqual(merged.map((frame) => frame.content.text), [ 'First?', 'Second?' ]);
  assert.equal(merged[0].authorType, 'agent');
  assert.equal(merged[0].authorID, 'agent_1');

  // Owner rule (annotated screenshot, 2026-12-08): the card's collapsed line is
  // frame.content.summary, so the bot's summary must survive all the way from
  // the tool call to the emitted frame. It did not: `summary` was missing from
  // the store's allow-lists, so this was null on every question and the card
  // silently fell back to slicing the question's first line.
  assert.deepEqual(
    merged.map((frame) => frame.content.summary),
    [ 'First frame question.', 'Second frame question.' ],
    'the emitted Question frame carries the bot-provided summary verbatim',
  );

  // Each question doc points back at its own frame.
  assert.equal(aeordb.files.get('/kikx/questions/q_1.json').frameID, 'frame_q_1');
  assert.equal(aeordb.files.get('/kikx/questions/q_2.json').frameID, 'frame_q_2');
});

test('AskUserTool still works when no frame engine is available', async () => {
  let aeordb = createClient();
  let questionsStore = createStore(aeordb, [ 'group_1', 'q_1' ]);
  let tool = createTool({ aeordb, questionsStore, frameEngine: null });

  let result = await tool.execute({ questions: [ { text: 'Anyone?', summary: 'Still asking if anyone is there.' } ], mode: 'wait' });

  // Emitting frames is best-effort: the question is persisted regardless.
  assert.equal(result.status, 'pending');
  assert.equal(aeordb.files.get('/kikx/questions/q_1.json').status, 'open');
  assert.equal(aeordb.files.get('/kikx/questions/q_1.json').frameID, null);
});

function createTool({ aeordb, questionsStore, frameEngine = undefined }) {
  return withDigest(new AskUserTool({
    agent: { id: 'agent_1', name: 'Zav' },
    session: { id: 'session_1' },
    frame: { id: 'frame_root', interactionID: 'interaction_1' },
    todoState: { focus: { itemID: 'todo_1', name: 'Ship ask-user' } },
    frameEngine,
    services: { aeordb, questionsStore },
    questionsStore,
  }), { services: { aeordb, questionsStore }, questionsStore, session: { id: 'session_1' } });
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
      if (!next)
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

// ask-user now demands proof that the agent looked first (see
// question-dedupe.mjs). These specs predate that gate and are about the ask
// itself, so they inject the current digest. The gate's own behaviour — absent,
// stale, and duplicate digests — is covered by question-dedupe-spec.mjs with a
// raw tool.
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

// --- owner rule: summary is BOT-PROVIDED and REQUIRED (annotation 2026-12-08) ---
//
// "The summary must be bot-provided, and is REQUIRED to call the tool...
//  must be SHORT." The transcript collapses to the summary; the wall of text
//  is only reachable through Details. A bot that cannot summarize cannot ask.

test('the schema REQUIRES a short bot-provided summary on every question', () => {
  const item = AskUserTool.inputSchema.properties.questions.items;
  assert.ok(item.required.includes('summaryOfQuestionItself'),
    'summaryOfQuestionItself is required — the tool cannot be called without one');
  const summary = item.properties.summaryOfQuestionItself;
  assert.ok(summary, 'summaryOfQuestionItself is a declared property (items are additionalProperties:false)');
  assert.equal(summary.type, 'string');
  assert.equal(summary.maxLength, 160, 'SHORT — hard cap in the schema');
  assert.match(summary.description || '', /one line|short/i,
    'the description tells the bot this is the collapsed transcript line');
});

test('calling the tool without a summary is rejected', async () => {
  let aeordb = createClient();
  let questionsStore = createStore(aeordb, []);
  let tool = createTool({ aeordb, questionsStore });
  await assert.rejects(
    () => tool.execute({ questions: [ { text: 'Should I land it?' } ], mode: 'wait' }),
    /summary/i,
    'no summary, no question',
  );
});

// Owner defect (live, 2026-12-09): summaries narrate the ASKING ("I will
// ask the user whether…") instead of summarizing the QUESTION itself, so
// the collapsed card line tells the reader nothing. The schema must say
// what to write — and the tool must refuse narration so the agent corrects.

test('the summary schema teaches WHAT to summarize and forbids narrating the ask', () => {
  const summary = AskUserTool.inputSchema.properties.questions.items.properties.summaryOfQuestionItself;
  const text = `${summary.description}`;
  assert.match(text, /question itself|the question|subject/i,
    'description must say: summarize the question, not the act');
  assert.match(text, /never narrate|not narrate|no ["“]?I (will|am)|don'?t narrate/i,
    'description must explicitly ban "I will ask…" narration');
  assert.match(text, /example|e\.g\.|like/i,
    'a good/bad example belongs in the prompt — that is what models respond to');
});

test('a summary that NARRATES the ask is rejected with corrective guidance', async () => {
  let aeordb = createClient();
  let questionsStore = createStore(aeordb, []);
  let tool = createTool({ aeordb, questionsStore });

  await assert.rejects(
    () => tool.execute({
      questions: [ { text: 'Land the five patches?', summary: 'I will ask the user whether to land the patches' } ],
      mode: 'wait',
    }),
    /summar(i|y)|question itself|narrat/i,
    'narration must be refused with a message naming the fix',
  );
});
