'use strict';

// Session-scope leaks (owner, 2026-12-19): the Inbox, the Agents and Teams
// panels, and the status bar are all views into "the current session and its
// child sessions", but four separate doors served GLOBAL data instead:
//
//   1. The Inbox fetch scoped by `selectedSessionID`, which navigation clears
//      to '' the moment a VIEW (the Inbox itself) opens on top of a session —
//      so the fetch silently widened to the whole workspace.
//   2. Live `question.*` SSE events were applied with NO scope gate, so a
//      question asked in any session landed in this tab's Inbox.
//   3. `buildAgentManagerBody` / `buildTeamManagerBody` defaulted their list
//      argument to the GLOBAL catalogue, and `repaintAgentManagerBody` (the
//      filter-pill repaint path) calls them without passing the scoped list —
//      every repaint re-rendered every agent/team in the workspace.
//   4. The status bar computed scope from `getCurrentSessionID`, which is null
//      under an open view (flipping the bar to workspace totals), counted only
//      the single session rather than its subtree, and bound the token cell to
//      the workspace-global tracker.
//
// These are NEGATIVE CONTROLS: each core assertion fails at the pre-fix HEAD
// and passes only once the doors are closed. Green-at-HEAD tests in this file
// are regression guards that must survive the fix (child sessions stay
// visible, in-scope updates still apply, the workspace root stays global).

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

// Vendor-absolute imports in the component graph resolve through this hook,
// and the DOM must exist before any component import — same order as the
// statusbar spec: register → installDom → dynamic imports.
register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { installDom } = await import('./support/mini-dom.mjs');
const { document: documentRef } = installDom();

const { applyRuntimeQuestionEvent, fetchQuestions } =
  await import('../../src/client/components/kikx-runtime-events.mjs');
const { buildStatusBar } = await import('../../src/client/components/kikx-shell-builders.mjs');
const { createNavigationStack, pushThread, pushView } =
  await import('../../src/client/state/navigation-stack.mjs');
const kikxState = await import('../../src/client/state/kikx-state.mjs');
const statusbarStats = await import('../../src/client/state/statusbar-stats.mjs');
const { buildAgentManagerBody, buildTeamManagerBody } =
  await import('../../src/client/components/kikx-modals.mjs');

// Three sessions, deliberately shaped so scope membership discriminates:
//
//   alpha (root)  agents a1,a2   teams t1,t2   messages 10
//     beta (child of alpha)  agents a1  teams t1  messages 4
//   delta (separate root)  agents a2,a4  teams t3  messages 2
//
// subtree(alpha) = { alpha, beta }. delta and agent a3 / team t3 sit outside it.
const SESSIONS = [
  { id: 'alpha', title: 'Alpha', parentSessionID: null, messageCount: 10, participantAgentIDs: [ 'a1', 'a2' ], teamIDs: [ 't1', 't2' ] },
  { id: 'beta', title: 'Beta', parentSessionID: 'alpha', messageCount: 4, participantAgentIDs: [ 'a1' ], teamIDs: [ 't1' ] },
  { id: 'delta', title: 'Delta', parentSessionID: null, messageCount: 2, participantAgentIDs: [ 'a2', 'a4' ], teamIDs: [ 't3' ] },
];

const AGENTS = [
  { id: 'a1', name: 'Agent One', pluginID: 'p' },
  { id: 'a2', name: 'Agent Two', pluginID: 'p' },
  { id: 'a3', name: 'Agent Three (unscoped)', pluginID: 'p' },
];

const TEAMS = [
  { id: 't1', name: 'Team One', members: [] },
  { id: 't2', name: 'Team Two', members: [] },
  { id: 't3', name: 'Team Three (unscoped)', members: [] },
];

function baseState(overrides = {}) {
  let state = {
    authToken: 'token',
    connectionStatus: 'Connected',
    connectionStatusKind: 'ready',
    navigationStack: createNavigationStack(),
    selectedSessionID: '',
    sessionIDs: SESSIONS.map((session) => session.id),
    sessionDetailsByID: Object.fromEntries(SESSIONS.map((session) => [ session.id, session ])),
    deletedSessionDetailsByID: {},
    questionsState: { questions: [], counts: { open: 0 }, loaded: false, loading: false, error: null },
    agentFilter: 'all',
    agentProviders: [],
    agentTagDefinitions: [],
    ...overrides,
  };
  kikxState.setAgents(AGENTS, state);
  kikxState.setTeams(TEAMS, state);
  return state;
}

// The real stack shape when a view sits on top of a session:
// [ root, alpha-thread, { sessionID: null, view } ].
function stackInAlphaWith(view) {
  return pushView(pushThread(createNavigationStack(), 'alpha'), view);
}

function fakeApp(state) {
  return {
    _state: state,
    _syncQuestionShell: () => true,
    _requestRender: () => {},
  };
}

function buildNodes(definition) {
  return [ definition ]
    .flat(Infinity)
    .map((item) => item.build(documentRef));
}

// --- 1+2. Inbox: live-event gate -----------------------------------------

test('a live question.asked from a SIBLING session never enters this Inbox', () => {
  let state = baseState({ navigationStack: stackInAlphaWith('inbox'), selectedSessionID: '' });
  applyRuntimeQuestionEvent(fakeApp(state), {
    type: 'question.asked',
    sessionID: 'delta',
    questions: [ {
      id: 'q-x',
      text: 'Sibling question?',
      status: 'open',
      mode: 'wait',
      sessionID: 'delta',
      agentID: 'a4',
      askedAt: 1,
    } ],
  });

  assert.equal(state.questionsState.questions.length, 0,
    'the owner sees inbox notifications for OUTSIDE sessions — the SSE ingest must gate on the scope subtree');
});

test('a live question.asked from a CHILD session never enters the parent Inbox (child is its own scope)', () => {
  // Owner incident 2026-12-23: while viewing Kikx2, a question from its child
  // session ("molly self-exclusion lab") popped the Inbox badge and appeared in
  // the Inbox. A child session has its own Inbox; it must not leak into the
  // parent's.
  let state = baseState({ navigationStack: stackInAlphaWith('inbox'), selectedSessionID: '' });
  applyRuntimeQuestionEvent(fakeApp(state), {
    type: 'question.asked',
    sessionID: 'beta',
    questions: [ {
      id: 'q-child',
      text: 'Child question?',
      status: 'open',
      mode: 'wait',
      sessionID: 'beta',
      agentID: 'a1',
      askedAt: 1,
    } ],
  });

  assert.equal(state.questionsState.questions.length, 0,
    'a child session question belongs to the child session Inbox, not the parent Inbox');
});

test('a live question.asked from the child session itself stays visible in that child session', () => {
  let state = baseState({
    navigationStack: pushView(pushThread(createNavigationStack(), 'beta'), 'inbox'),
    selectedSessionID: '',
  });
  applyRuntimeQuestionEvent(fakeApp(state), {
    type: 'question.asked',
    sessionID: 'beta',
    questions: [ {
      id: 'q-child',
      text: 'Child question?',
      status: 'open',
      mode: 'wait',
      sessionID: 'beta',
      agentID: 'a1',
      askedAt: 1,
    } ],
  });

  assert.equal(state.questionsState.questions.length, 1,
    'viewing beta itself must show beta questions');
});

test('a live question.asked from a session the client does not know is dropped when a scope is active', () => {
  // Sessions beyond the 50-row page cap have no record here. With an active
  // scope the render gate cannot place them in the subtree, and the scoped
  // fetch would never have listed them either — fail closed, like the fetch.
  let state = baseState({ navigationStack: stackInAlphaWith('inbox'), selectedSessionID: '' });
  applyRuntimeQuestionEvent(fakeApp(state), {
    type: 'question.asked',
    sessionID: 'ghost',
    questions: [ {
      id: 'q-ghost',
      text: 'Unknowable session?',
      status: 'open',
      mode: 'wait',
      sessionID: 'ghost',
      agentID: 'a4',
      askedAt: 1,
    } ],
  });

  assert.equal(state.questionsState.questions.length, 0);
});

test('an update to a row ALREADY in the model still applies (regression guard)', () => {
  let state = baseState({ navigationStack: stackInAlphaWith('inbox'), selectedSessionID: '' });
  let app = fakeApp(state);

  applyRuntimeQuestionEvent(app, {
    type: 'question.asked',
    sessionID: 'alpha',
    questions: [ {
      id: 'q1', text: 'Land it?', status: 'open', mode: 'wait',
      sessionID: 'alpha', agentID: 'a1', askedAt: 1,
    } ],
  });
  applyRuntimeQuestionEvent(app, {
    type: 'question.answered',
    question: {
      id: 'q1', text: 'Land it?', status: 'answered', sessionID: 'alpha',
      answer: 'yes', answerSource: 'user', settledAt: 1, answeredAt: 1,
    },
  });

  assert.equal(state.questionsState.questions.length, 1);
  assert.equal(state.questionsState.questions[0].status, 'answered');
});

// --- 1. Inbox: fetch scope ------------------------------------------------

test('the Inbox fetch is scoped to the exact session UNDER an open view, not selectedSessionID or descendants', async () => {
  let urls = [];
  let state = baseState({ navigationStack: stackInAlphaWith('inbox'), selectedSessionID: '' });
  let app = {
    _state: state,
    _getJSON: async (url) => {
      urls.push(url);
      return { data: { questions: [], counts: { open: 0 } } };
    },
    _syncQuestionShell: () => true,
    _requestRender: () => {},
  };

  await fetchQuestions(app);

  assert.ok(urls.length > 0, 'the fetch must run');
  assert.ok(urls[0].includes('sessionID=alpha'),
    `expected an exact-session fetch while alpha is under the open Inbox; got ${urls[0]}`);
  assert.ok(!urls[0].includes('rootSessionID='),
    `a child-session question must not be pulled into the parent's Inbox; got ${urls[0]}`);
});

test('at the workspace root the fetch stays global (regression guard)', async () => {
  let urls = [];
  let state = baseState();
  let app = {
    _state: state,
    _getJSON: async (url) => {
      urls.push(url);
      return { data: { questions: [], counts: { open: 0 } } };
    },
    _syncQuestionShell: () => true,
    _requestRender: () => {},
  };

  await fetchQuestions(app);

  assert.ok(urls.length > 0 && !urls[0].includes('rootSessionID='),
    `no scope exists at the root, so no scope param may appear; got ${urls[0]}`);
});

// --- 4. Status bar: tokens + scope-under-view ----------------------------

test('the status-bar token cell can be computed for the current subtree', () => {
  let statusbarTokensUsed = statusbarStats.statusbarTokensUsed;
  assert.equal(typeof statusbarTokensUsed, 'function',
    'statusbarTokensUsed must exist — owner (2026-12-19): token usage shows ONLY the current session and its children');

  let usageBySession = {
    alpha: { svc: { tokensUsed: 50 } },
    beta: { svc: { tokensUsed: 30 } },
    delta: { svc: { tokensUsed: 70 } },
  };

  assert.equal(statusbarTokensUsed({
    scopeSessionID: 'alpha',
    sessions: SESSIONS,
    tokenUsageBySession: usageBySession,
    totalTokensUsed: 150,
  }), 80, 'alpha + beta = the subtree; delta belongs to another root');

  assert.equal(statusbarTokensUsed({
    scopeSessionID: null,
    sessions: SESSIONS,
    tokenUsageBySession: usageBySession,
    totalTokensUsed: 150,
  }), 150, 'workspace scope keeps the global total');
});

test('the status bar stays scoped to the session under an open view (no flip to workspace totals)', () => {
  let state = baseState({
    navigationStack: stackInAlphaWith('inbox'),
    selectedSessionID: '',
    questionsState: {
      questions: [ { id: 'q1', sessionID: 'alpha', status: 'open' } ],
      counts: { open: 1 },
      loaded: true, loading: false, error: null,
    },
  });

  let element = buildStatusBar({ _state: state, _toggleDebugMode() {} }).build(documentRef);
  let values = Array.from(element.querySelectorAll('.kikx-statusbar__stat-value'))
    .map((node) => node.textContent);

  // subtree(alpha) = { alpha, beta }: SESSIONS cell = 1 descendant (beta),
  // 1 open question (q1), 14 messages (10+4), 2 agents ({a1,a2}).
  // Workspace totals here would be 3 / 1 / 16 / 3 — the reported leak.
  assert.deepEqual(values, [ '1', '1', '14', '2' ],
    'opening a view on top of a session must not widen the bar to workspace totals');
});

test('the Inbox badge counts only the current session, never a child or sibling row still in the model', async () => {
  let { buildInboxSidebarEntry } = await import('../../src/client/components/kikx-inbox-view.mjs');
  let state = baseState({
    navigationStack: pushThread(createNavigationStack(), 'alpha'),
    selectedSessionID: 'alpha',
    questionsState: {
      questions: [
        { id: 'q-alpha', sessionID: 'alpha', status: 'open', mode: 'wait', text: 'Alpha?', agentID: 'a1', priority: 'normal', askedAt: 1, readAt: null, acknowledgedAt: 0 },
        { id: 'q-child', sessionID: 'beta', status: 'open', mode: 'wait', text: 'Child?', agentID: 'a1', priority: 'normal', askedAt: 2, readAt: null, acknowledgedAt: 0 },
        { id: 'q-other', sessionID: 'delta', status: 'open', mode: 'wait', text: 'Other?', agentID: 'a2', priority: 'normal', askedAt: 3, readAt: null, acknowledgedAt: 0 },
      ],
      counts: { open: 3 },
      loaded: true, loading: false, error: null,
    },
  });
  let entry = buildInboxSidebarEntry({ _state: state });
  let badge = entry.querySelector?.('.kikx-sidebar__inbox-badge');
  assert.equal(badge?.textContent, '1', 'only the current session question is counted in the badge');
});

// --- 2+3. Agents / Teams panel bodies ------------------------------------

test('the Agents panel body defaults to the session scope, not the global catalogue', () => {
  let state = baseState({ navigationStack: stackInAlphaWith('agents'), selectedSessionID: '' });
  // The body returns MULTIPLE top-level nodes (filter row + list), so search
  // across the whole build — not just the first element.
  let nodes = buildNodes(buildAgentManagerBody({ _state: state }));

  let rows = nodes.flatMap((node) => [ ...node.querySelectorAll('.kikx-agent-list__item') ]);
  assert.equal(rows.length, 2,
    'alpha scope = effective ids {a1, a2}; agent a3 is unscoped and must not render by default');
  let text = rows.map((row) => row.textContent).join('\n');
  assert.ok(!text.includes('Agent Three'),
    'the global catalogue leaked through the builder default (and through repaintAgentManagerBody, which passes no list)');
});

test('the Teams panel body defaults to the session scope, not the global catalogue', () => {
  let state = baseState({ navigationStack: stackInAlphaWith('teams'), selectedSessionID: '' });
  let nodes = buildNodes(buildTeamManagerBody({ _state: state }));

  let rows = nodes.flatMap((node) => [ ...node.querySelectorAll('li') ]);
  assert.equal(rows.length, 2,
    'alpha scope = team ids {t1, t2}; team t3 belongs to another root and must not render by default');
  let text = rows.map((row) => row.textContent).join('\n');
  assert.ok(!text.includes('Team Three'));
});
