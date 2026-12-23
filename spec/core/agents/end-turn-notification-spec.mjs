'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildEndTurnNotice,
  notifyCoordinatorOfEndTurn,
} from '../../../src/core/agents/end-turn-notification.mjs';

function runtimeFor(sessions = []) {
  let byID = new Map(sessions.map((session) => [ session.id, session ]));
  // Vision §3.1.2: coordinator is agent-level. The fixture's per-session
  // coordinatorAgentID names become agent isCoordinator flags.
  let agents = new Map();
  for (let entry of sessions) {
    let coordinatorID = entry.coordinatorAgentID || null;
    for (let participantID of entry.participantAgentIDs || []) {
      let existing = agents.get(participantID);
      agents.set(participantID, {
        id: participantID,
        enabled: true,
        createdAt: existing?.createdAt ?? 1,
        isCoordinator: existing?.isCoordinator === true || participantID === coordinatorID,
      });
    }
    if (coordinatorID && !agents.has(coordinatorID))
      agents.set(coordinatorID, { id: coordinatorID, enabled: true, createdAt: 1, isCoordinator: true });
  }
  let agentManager = {
    async getAgent(agentID) { return agents.get(agentID) || null; },
  };
  return {
    services: { agentManager },
    async ensureSessionEntry(id) {
      return { session: byID.get(id) || null };
    },
    getSession(id) {
      return byID.get(id) || null;
    },
  };
}

function session(overrides = {}) {
  return {
    id: 'session',
    parentSessionID: null,
    participantAgentIDs: [],
    coordinatorAgentID: null,
    ...overrides,
  };
}

test('the end-turn notice names the bot, session, summary, and validation duty', () => {
  let text = buildEndTurnNotice({
    agentID: 'bot-a',
    sessionID: 'session-child',
    summary: 'Finished the parser fix.\n\n- Added a regression.\n- Ran the focused suite.',
  });

  assert.match(text, /Bot bot-a in session session-child has stopped/);
  assert.match(text, /finished with its work, or needs assistance/);
  assert.match(text, /Finished the parser fix/);
  assert.match(text, /Coordinator validation required/);
  assert.match(text, /prove that all of the bot's work is complete and that no gaps remain/);
  assert.match(text, /hypotheticals, unknowns, impossible cases, not-thought-of cases, and edge cases/);
  assert.match(text, /bulleted list of all checks you performed/);
});

test('a coordinator that is not the sender receives the notice in its own session', async () => {
  let sessions = [
    session({
      id: 'child',
      parentSessionID: 'parent',
      participantAgentIDs: [ 'child-bot' ],
      coordinatorAgentID: 'child-bot',
    }),
    session({
      id: 'parent',
      participantAgentIDs: [ 'parent-bot' ],
      coordinatorAgentID: 'parent-bot',
    }),
  ];
  let posts = [];
  let result = await notifyCoordinatorOfEndTurn({
    context: {
      agent: { id: 'child-bot' },
      session: sessions[0],
      frame: { id: 'end-frame' },
      services: { frameRuntime: runtimeFor(sessions) },
    },
    summary: 'Child work complete.',
    postMessage: async (input) => {
      posts.push(input);
      return { frame: { id: 'notice-frame' } };
    },
  });

  assert.equal(result.posted, true);
  assert.equal(result.coordinatorAgentID, 'parent-bot');
  assert.equal(result.coordinatorSessionID, 'parent');
  assert.equal(result.frameID, 'notice-frame');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].sessionID, 'parent');
  assert.equal(posts[0].targetAgentID, 'parent-bot');
  assert.equal(posts[0].sourceSessionID, 'child');
  assert.equal(posts[0].sourceFrameID, 'end-frame');
  assert.match(posts[0].text, /Bot child-bot in session child has stopped/);
  assert.match(posts[0].text, /Child work complete\./);
});

test('the nearest non-self coordinator is used even when the sender coordinates its own session', async () => {
  let sessions = [
    session({
      id: 'child',
      parentSessionID: 'parent',
      participantAgentIDs: [ 'child-bot' ],
      coordinatorAgentID: 'child-bot',
    }),
    session({
      id: 'parent',
      participantAgentIDs: [ 'other-coordinator' ],
      coordinatorAgentID: 'other-coordinator',
    }),
  ];
  let posts = [];
  let result = await notifyCoordinatorOfEndTurn({
    context: {
      agent: { id: 'child-bot' },
      session: sessions[0],
      services: { frameRuntime: runtimeFor(sessions) },
    },
    summary: 'Done.',
    postMessage: async (input) => {
      posts.push(input);
      return { frame: { id: 'f' } };
    },
  });

  assert.equal(result.posted, true);
  assert.equal(result.coordinatorAgentID, 'other-coordinator');
  assert.equal(posts[0].sessionID, 'parent');
});

test('a coordinator already present in the child session is notified there', async () => {
  let sessions = [
    session({
      id: 'child',
      parentSessionID: 'parent',
      participantAgentIDs: [ 'child-bot', 'supervisor' ],
      coordinatorAgentID: 'supervisor',
    }),
    session({
      id: 'parent',
      participantAgentIDs: [ 'parent-bot' ],
      coordinatorAgentID: 'parent-bot',
    }),
  ];
  let result = await notifyCoordinatorOfEndTurn({
    context: {
      agent: { id: 'child-bot' },
      session: sessions[0],
      services: { frameRuntime: runtimeFor(sessions) },
    },
    summary: 'Done.',
    postMessage: async () => ({ frame: { id: 'f' } }),
  });

  assert.equal(result.posted, true);
  assert.equal(result.coordinatorAgentID, 'supervisor');
  assert.equal(result.coordinatorSessionID, 'child');
});

test('a coordinator shared with the parent is notified inside the child session, never the parent', async () => {
  // Owner incident 2026-12-23: MiMo ended its turn in child session
  // "molly self-exclusion lab"; the shared coordinator Marie also participates
  // in Kikx2. Promoting the notice to the furthest ancestor session woke Marie
  // in Kikx2 and made her continue the child task in the parent session, so the
  // two sessions appeared merged. The nearest coordinator occurrence (child)
  // owns the worker's completion notice.
  let sessions = [
    session({
      id: 'child',
      parentSessionID: 'parent',
      participantAgentIDs: [ 'child-bot', 'same-bot' ],
      coordinatorAgentID: 'same-bot',
    }),
    session({
      id: 'parent',
      participantAgentIDs: [ 'same-bot' ],
      coordinatorAgentID: 'same-bot',
    }),
  ];
  let posts = [];
  let result = await notifyCoordinatorOfEndTurn({
    context: {
      agent: { id: 'child-bot' },
      session: sessions[0],
      services: { frameRuntime: runtimeFor(sessions) },
    },
    summary: 'Child work complete.',
    postMessage: async (input) => {
      posts.push(input);
      return { frame: { id: 'child-notice' } };
    },
  });

  assert.equal(result.posted, true);
  assert.equal(result.coordinatorAgentID, 'same-bot');
  assert.equal(result.coordinatorSessionID, 'child');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].sessionID, 'child');
  assert.equal(posts[0].targetAgentID, 'same-bot');
  assert.equal(posts[0].sourceSessionID, 'child');
  assert.equal(posts.some((post) => post.sessionID === 'parent'), false,
    'a child completion notice must never wake the shared coordinator in the parent session');
});

test('the highest coordinator does not message itself', async () => {
  let sessions = [
    session({
      id: 'child',
      parentSessionID: 'parent',
      participantAgentIDs: [ 'same-bot' ],
      coordinatorAgentID: 'same-bot',
    }),
    session({
      id: 'parent',
      participantAgentIDs: [ 'same-bot' ],
      coordinatorAgentID: 'same-bot',
    }),
  ];
  let posts = 0;
  let result = await notifyCoordinatorOfEndTurn({
    context: {
      agent: { id: 'same-bot' },
      session: sessions[0],
      services: { frameRuntime: runtimeFor(sessions) },
    },
    summary: 'Done.',
    postMessage: async () => {
      posts += 1;
      return { frame: { id: 'f' } };
    },
  });

  assert.equal(result.posted, false);
  assert.equal(result.reason, 'no-parent-coordinator');
  assert.equal(posts, 0);
});

test('a chain with no coordinator posts nothing', async () => {
  let sessions = [
    session({ id: 'child', parentSessionID: 'parent', participantAgentIDs: [ 'child-bot' ] }),
    session({ id: 'parent', participantAgentIDs: [ 'parent-bot' ] }),
  ];
  let result = await notifyCoordinatorOfEndTurn({
    context: {
      agent: { id: 'child-bot' },
      session: sessions[0],
      services: { frameRuntime: runtimeFor(sessions) },
    },
    summary: 'Done.',
    postMessage: async () => ({ frame: { id: 'f' } }),
  });

  assert.equal(result.posted, false);
  assert.equal(result.reason, 'no-parent-coordinator');
});

test('a silent end-turn does not notify', async () => {
  let result = await notifyCoordinatorOfEndTurn({
    context: { agent: { id: 'bot' }, session: { id: 'session' } },
    summary: '',
    details: '',
    postMessage: async () => ({ frame: { id: 'f' } }),
  });

  assert.equal(result.posted, false);
  assert.equal(result.reason, 'missing-context');
});

test('details are used as the notice body when the summary is empty', async () => {
  let sessions = [
    session({ id: 'child', parentSessionID: 'parent', participantAgentIDs: [ 'child-bot' ], coordinatorAgentID: 'child-bot' }),
    session({ id: 'parent', participantAgentIDs: [ 'parent-bot' ], coordinatorAgentID: 'parent-bot' }),
  ];
  let posts = [];
  let result = await notifyCoordinatorOfEndTurn({
    context: {
      agent: { id: 'child-bot' },
      session: sessions[0],
      services: { frameRuntime: runtimeFor(sessions) },
    },
    summary: '',
    details: 'Detailed proof of completion.',
    postMessage: async (input) => {
      posts.push(input);
      return { frame: { id: 'f' } };
    },
  });

  assert.equal(result.posted, true);
  assert.match(posts[0].text, /Detailed proof of completion\./);
});

test('an exit reason appears in the notice body', async () => {
  let text = buildEndTurnNotice({
    agentID: 'bot-a',
    sessionID: 'session-child',
    summary: 'Work paused.',
    reason: 'blocked-on-upstream',
  });

  assert.match(text, /Exit reason: blocked-on-upstream/);
  assert.match(text, /Work paused\./);
});

test('the notice carries no exit-reason line when none was given', () => {
  let text = buildEndTurnNotice({
    agentID: 'bot-a',
    sessionID: 'session-child',
    summary: 'Work done.',
  });

  assert.doesNotMatch(text, /Exit reason/);
});

test('a silent end-turn with only an exit reason still notifies the coordinator', async () => {
  let sessions = [
    session({ id: 'child', parentSessionID: 'parent', participantAgentIDs: [ 'child-bot' ], coordinatorAgentID: 'child-bot' }),
    session({ id: 'parent', participantAgentIDs: [ 'parent-bot' ], coordinatorAgentID: 'parent-bot' }),
  ];
  let posts = [];
  let result = await notifyCoordinatorOfEndTurn({
    context: {
      agent: { id: 'child-bot' },
      session: sessions[0],
      services: { frameRuntime: runtimeFor(sessions) },
    },
    summary: '',
    details: '',
    reason: 'budget-gate',
    postMessage: async (input) => {
      posts.push(input);
      return { frame: { id: 'f' } };
    },
  });

  assert.equal(result.posted, true);
  assert.equal(result.coordinatorAgentID, 'parent-bot');
  assert.match(posts[0].text, /Exit reason: budget-gate/);
  assert.match(posts[0].text, /without a visible summary/);
});

test('a silent end-turn without a reason still does not notify', async () => {
  let result = await notifyCoordinatorOfEndTurn({
    context: { agent: { id: 'bot' }, session: { id: 'session' } },
    summary: '',
    details: '',
    reason: '',
    postMessage: async () => ({ frame: { id: 'f' } }),
  });

  assert.equal(result.posted, false);
  assert.equal(result.reason, 'missing-context');
});
