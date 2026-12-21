'use strict';

// Owner Vision 2026-12-21 (R4): Questions go through the coordinator first.
// A question asked by a subordinate is routed to the nearest coordinator
// (routedCoordinatorAgentID + coordinatorTriage pending); the user's Inbox
// hides it until the coordinator answers or escalates it with
// question-escalate.

import assert from 'node:assert/strict';
import test from 'node:test';

import { AskUserTool } from '../../../src/core/tools/ask-user-tool.mjs';
import { QuestionListTool, QuestionEscalateTool } from '../../../src/core/tools/index.mjs';
import { buildQuestionTriageNotice } from '../../../src/core/tools/ask-user-tool.mjs';
import { QuestionsStore } from '../../../src/core/questions/index.mjs';
import { handleQuestionRoutes } from '../../../src/server/routes/question-routes.mjs';

function createClient() {
  return {
    files: new Map(),
    async getFile(path) {
      if (!this.files.has(path)) { let error = new Error('Not found'); error.status = 404; throw error; }
      return JSON.parse(JSON.stringify(this.files.get(path)));
    },
    async putFile(path, body) { this.files.set(path, JSON.parse(JSON.stringify(body))); return { path }; },
    async deleteFile(path) { this.files.delete(path); },
    async list(path, options = {}) {
      let prefix = path.endsWith('/') ? path : `${path}/`;
      let items = [];
      for (let key of this.files.keys()) {
        if (!key.startsWith(prefix)) continue;
        let rest = key.slice(prefix.length);
        if (!options.recursive && rest.includes('/')) continue;
        items.push({ path: key });
      }
      return { items, total: items.length, hasMore: false };
    },
    async listDirectory(path) { return await this.list(path, { recursive: true }); },
  };
}

function setup() {
  let db = createClient();
  let idQueue = [ 'group_1', 'q_1', 'group_2', 'q_2', 'group_3', 'q_3' ];
  let store = new QuestionsStore({
    aeordb: db,
    clock: (() => { let now = 1000; return () => now++; })(),
    idGenerator: () => idQueue.shift() || `id_${idQueue.length}`,
  });
  let sessions = new Map([
    [ 'root', { id: 'root', parentSessionID: null, participantAgentIDs: [ 'coord' ] } ],
    [ 'child', { id: 'child', parentSessionID: 'root', participantAgentIDs: [ 'worker1' ] } ],
  ]);
  let agents = new Map([
    [ 'coord', { id: 'coord', name: 'Coordinator', isCoordinator: true, enabled: true, createdAt: 1 } ],
    [ 'worker1', { id: 'worker1', name: 'Worker One', isCoordinator: false, enabled: true, createdAt: 2 } ],
  ]);
  let agentManager = {
    async getAgent(id) { return agents.get(id) || null; },
    async resolveAgent(ref) { return agents.get(ref) || null; },
  };
  let postedFrames = [];
  let runtime = {
    services: { agentManager },
    getSession(id) { return sessions.get(id) || null; },
    async ensureSessionEntry(id) {
      return {
        session: sessions.get(id) || null,
        frameEngine: { merge(list) { postedFrames.push(...list); return list; } },
      };
    },
    nextClockStamp() { return { at: 1000, clock: 'clock_1' }; },
    idGenerator() { return 'notice_frame_1'; },
    clock: () => 1000,
    frameStore: { async flush() {} },
    syncSessionManifestFromEngine() {},
    emitRuntimeEvent() {},
  };
  return { db, store, sessions, agents, agentManager, runtime, postedFrames };
}

function createAskContext({ store, runtime, agentManager, agentID, sessionID, postedFrames }) {
  let merged = [];
  let frameEngine = {
    idGenerator: (() => { let n = 0; return () => `frame_${++n}`; })(),
    merge(frames) { merged.push(...frames); return frames; },
  };
  return {
    agent: { id: agentID, name: agentID === 'coord' ? 'Coordinator' : 'Worker One' },
    session: runtime.getSession(sessionID),
    frame: { id: 'ask_call_1', interactionID: 'int_1' },
    frameEngine,
    questionsStore: store,
    agentManager,
    frameRuntime: runtime,
    services: { questionsStore: store, agentManager, frameRuntime: runtime, frameEngine },
    _merged: merged,
  };
}

async function ask(tool, context) {
  let lister = new QuestionListTool(context);
  let listed = await lister.execute({});
  return await tool.execute({
    questions: [ { text: 'Which port should we use?', summaryOfQuestionItself: 'Which port should we use?' } ],
    mode: 'wait',
    observedQuestionDigest: listed.openDigest,
  });
}

test('a subordinate question is routed to the nearest coordinator, hidden from the user Inbox until escalated', async () => {
  let { store, runtime, agentManager, postedFrames } = setup();
  let context = createAskContext({ store, runtime, agentManager, agentID: 'worker1', sessionID: 'child', postedFrames });
  let tool = new AskUserTool(context);
  let result = await ask(tool, context);

  let question = result.questions[0];
  assert.equal(question.routedCoordinatorAgentID, 'coord');
  assert.equal(question.coordinatorTriage, 'pending');

  let doc = JSON.parse(JSON.stringify(await store.getQuestion(question.id)));
  assert.equal(doc.routedCoordinatorAgentID, 'coord');
  assert.equal(doc.routedCoordinatorSessionID, 'root');
  assert.equal(doc.coordinatorTriage, 'pending');

  // A triage notice reached the coordinator's session for its decision.
  let notice = postedFrames.find((frame) => frame.type === 'AgentMessage' && String(frame.content?.text || '').includes('asked 1 question'));
  assert.ok(notice, 'coordinator triage notice posted');
  assert.equal(notice.targetAgentID, 'coord');
  assert.match(notice.content.text, /question-answer/);
  assert.match(notice.content.text, /question-escalate/);
  assert.match(notice.content.text, /Which port should we use\?/);
  assert.match(notice.content.text, /do not let a question stall/i);

  // The user's Inbox hides it while triage is pending; bots still see it.
  let hidden = await store.listOpen({ hideCoordinatorPending: true });
  assert.equal(hidden.summaries.some((entry) => entry.id === question.id), false);
  let allOpen = await store.listOpen();
  assert.equal(allOpen.summaries.some((entry) => entry.id === question.id), true);

  let lister = new QuestionListTool(context);
  let botView = await lister.execute({});
  assert.equal(botView.questions.some((entry) => entry.id === question.id), true, 'bot question-list still sees pending triage');
});

test('question-escalate makes a routed question visible in the user Inbox; workers may not escalate', async () => {
  let { store, runtime, agentManager, postedFrames } = setup();
  let askContext = createAskContext({ store, runtime, agentManager, agentID: 'worker1', sessionID: 'child', postedFrames });
  let asked = await ask(new AskUserTool(askContext), askContext);
  let id = asked.questions[0].id;

  let workerEscalate = new QuestionEscalateTool({
    isCoordinator: false,
    agent: { id: 'worker1' },
    questionsStore: store,
    services: { questionsStore: store },
  });
  await assert.rejects(
    () => workerEscalate.execute({ question_id: id }),
    /coordinator-only/,
  );

  let coordinatorContext = {
    isCoordinator: true,
    agent: { id: 'coord', name: 'Coordinator' },
    questionsStore: store,
    services: { questionsStore: store },
  };
  let escalated = await new QuestionEscalateTool(coordinatorContext).execute({ question_id: id });
  assert.equal(escalated.escalated, true);
  assert.equal(escalated.question.coordinatorTriage, 'escalated');
  assert.ok(escalated.question.escalatedAt);

  let visible = await store.listOpen({ hideCoordinatorPending: true });
  assert.equal(visible.summaries.some((entry) => entry.id === id), true, 'escalated question is user-visible');
});

test('the questions HTTP route hides coordinator-pending questions unless includeCoordinatorPending=1', async () => {
  let { store, runtime, agentManager, postedFrames } = setup();
  let askContext = createAskContext({ store, runtime, agentManager, agentID: 'worker1', sessionID: 'child', postedFrames });
  let asked = await ask(new AskUserTool(askContext), askContext);

  async function fetchQuestions(search) {
    let state = { status: 0, body: null };
    let response = {
      writeHead(code) { state.status = code; },
      end(text) { state.body = text ? JSON.parse(text) : null; },
    };
    await handleQuestionRoutes({
      request: { method: 'GET' },
      response,
      url: new URL(`http://localhost/api/v1/questions${search}`),
      context: { require: (name) => { if (name === 'questionsStore') return store; throw new Error(name); } },
    });
    return JSON.parse(JSON.stringify(state.body.data));
  }

  let hidden = await fetchQuestions('?sessionID=child');
  assert.equal(hidden.questions.some((q) => q.id === asked.questions[0].id), false);
  let included = await fetchQuestions('?sessionID=child&includeCoordinatorPending=1');
  assert.equal(included.questions.some((q) => q.id === asked.questions[0].id), true);
});

test('a coordinator asking in its own session is NOT routed (visible to the user directly)', async () => {
  let { store, runtime, agentManager, postedFrames } = setup();
  let context = createAskContext({ store, runtime, agentManager, agentID: 'coord', sessionID: 'root', postedFrames });
  let result = await ask(new AskUserTool(context), context);
  let question = result.questions[0];
  assert.equal(question.routedCoordinatorAgentID, null);
  assert.equal(question.coordinatorTriage, null);

  let visible = await store.listOpen({ hideCoordinatorPending: true });
  assert.equal(visible.summaries.some((entry) => entry.id === question.id), true);
});

test('the triage notice text tells the coordinator to answer or escalate', () => {
  let text = buildQuestionTriageNotice({
    agentID: 'worker1',
    sessionID: 'child',
    questions: [ { id: 'q_1', summary: 'Which port?', text: 'Which port should we use?' } ],
  });
  assert.match(text, /Bot worker1 in session child asked 1 question\(s\) for the user\./);
  assert.match(text, /coordinatorTriage is pending/);
  assert.match(text, /question-answer/);
  assert.match(text, /question-escalate/);
  assert.match(text, /- \[q_1\] Which port\?: Which port should we use\?/);
});
