'use strict';

// Owner Vision 2026-12-21 (R4): Updates go through the coordinator first.
// Subordinate Update frames (AgentProgress / EndTurn summaries) are stamped
// `coordinatorRouted`, hidden from the user's Inbox facet, and the coordinator
// receives a notice instructing it to summarize team progress into ONE
// consolidated update for the user.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildProgressUpdateNotice,
  markCoordinatorRoutedContent,
  notifyCoordinatorOfProgressUpdate,
  stampCoordinatorRoutedFrame,
} from '../../../src/core/agents/coordinator-update-routing.mjs';
import { recordAgentProgress } from '../../../src/core/plugins/agent-self-tools.mjs';
import {
  defaultFrameWindowFilters,
  frameFilterCategories,
  frameMatchesWindowFilters,
} from '../../../src/shared/frame-window-filters.mjs';

function createFixture() {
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
  let merged = [];
  let posted = [];
  let runtime = {
    services: { agentManager },
    getSession(id) { return sessions.get(id) || null; },
    async ensureSessionEntry(id) {
      return {
        session: sessions.get(id) || null,
        frameEngine: { merge(list) { posted.push(...list); return list; } },
      };
    },
    nextClockStamp() { return { at: 1000, clock: 'clock_1' }; },
    idGenerator() { return 'notice_frame_1'; },
    clock: () => 1000,
    frameStore: { async flush() {} },
    syncSessionManifestFromEngine() {},
  };
  let frameEngine = {
    idGenerator: (() => { let n = 0; return () => `progress_frame_${++n}`; })(),
    get: () => null,
    merge(list) { merged.push(...list); return list; },
  };
  return { sessions, agents, agentManager, runtime, merged, posted, frameEngine };
}

test('frameFilterCategories hides coordinator-routed updates from the Inbox facet only', () => {
  let routed = {
    id: 'f1',
    type: 'EndTurnToolFrame',
    authorType: 'agent',
    authorID: 'worker1',
    content: { text: 'done', summary: 'done', coordinatorRouted: true },
  };
  let direct = {
    id: 'f2',
    type: 'EndTurnToolFrame',
    authorType: 'agent',
    authorID: 'coord',
    content: { text: 'team summary', summary: 'team summary' },
  };
  assert.equal(frameFilterCategories(routed).includes('inbox'), false);
  assert.equal(frameFilterCategories(routed).includes('agent'), true, 'still visible in thread history under agent');
  assert.equal(frameFilterCategories(direct).includes('inbox'), true);

  let inboxFilters = {
    ...defaultFrameWindowFilters(),
    question: true,
    inbox: true,
    subsessions: true,
    agent: false,
    user: false,
    session: false,
    tools: false,
    commands: false,
    compaction: false,
    read: false,
    deleted: false,
  };
  assert.equal(frameMatchesWindowFilters(routed, inboxFilters), false, 'worker update hidden from Inbox');
  assert.equal(frameMatchesWindowFilters(direct, inboxFilters), true, 'coordinator update shown in Inbox');
  assert.equal(frameMatchesWindowFilters(routed, defaultFrameWindowFilters()), true, 'visible when agent frames are shown');
});

test('stampCoordinatorRoutedFrame stamps subordinate updates but never the coordinator own update', async () => {
  let { runtime, agentManager } = createFixture();
  let child = runtime.getSession('child');
  let root = runtime.getSession('root');

  let stamped = await stampCoordinatorRoutedFrame(
    { agent: { id: 'worker1' }, session: child, frameRuntime: runtime, services: { frameRuntime: runtime, agentManager } },
    { type: 'EndTurnToolFrame', authorID: 'worker1', sessionID: 'child', content: { text: 'done' } },
  );
  assert.equal(stamped.content.coordinatorRouted, true);
  assert.equal(stamped.content.coordinatorAgentID, 'coord');
  assert.equal(stamped.content.coordinatorSessionID, 'root');

  let own = await stampCoordinatorRoutedFrame(
    { agent: { id: 'coord' }, session: root, frameRuntime: runtime, services: { frameRuntime: runtime, agentManager } },
    { type: 'EndTurnToolFrame', authorID: 'coord', sessionID: 'root', content: { text: 'summary' } },
  );
  assert.equal(Object.hasOwn(own.content, 'coordinatorRouted'), false);

  let other = await stampCoordinatorRoutedFrame(
    { agent: { id: 'worker1' }, session: child, frameRuntime: runtime, services: { frameRuntime: runtime, agentManager } },
    { type: 'AgentMessage', authorID: 'worker1', sessionID: 'child', content: { text: 'hi' } },
  );
  assert.equal(Object.hasOwn(other.content, 'coordinatorRouted'), false, 'only Update frame types are stamped');
});

test('a subordinate progress update is stamped coordinator-routed and notifies the coordinator to summarize', async () => {
  let { runtime, agentManager, merged, posted, frameEngine } = createFixture();
  let child = runtime.getSession('child');
  let context = {
    agent: { id: 'worker1', name: 'Worker One' },
    session: child,
    frame: { id: 'call_1', interactionID: 'int_1' },
    frameEngine,
    frameRuntime: runtime,
    agentManager,
    services: { frameRuntime: runtime, agentManager, frameEngine },
  };

  let result = await recordAgentProgress({
    text: 'Working the parser item; half way through.',
    summary: 'Parser halfway',
    mood: 1,
    moodWord: 'Focused',
  }, context);
  assert.equal(result.content.visible, true);

  let progressFrame = merged.find((frame) => frame.type === 'AgentProgress');
  assert.ok(progressFrame);
  assert.equal(progressFrame.content.coordinatorRouted, true);
  assert.equal(progressFrame.content.coordinatorAgentID, 'coord');
  assert.equal(progressFrame.content.coordinatorSessionID, 'root');

  let notice = posted.find((frame) => frame.type === 'AgentMessage' && String(frame.content?.text || '').includes('posted a progress update'));
  assert.ok(notice, 'coordinator progress notice posted');
  assert.equal(notice.targetAgentID, 'coord');
  assert.equal(notice.sessionID, 'root');
  assert.match(notice.content.text, /Bot worker1 in session child posted a progress update/);
  assert.match(notice.content.text, /Parser halfway/);
  assert.match(notice.content.text, /do not relay the raw worker update to the user/i);
  assert.match(notice.content.text, /ONE consolidated update for the user/);
});

test('a coordinator progress update is NOT routed and posts no notice', async () => {
  let { runtime, agentManager, merged, posted, frameEngine } = createFixture();
  let root = runtime.getSession('root');
  let context = {
    agent: { id: 'coord', name: 'Coordinator' },
    session: root,
    frameEngine,
    frameRuntime: runtime,
    agentManager,
    services: { frameRuntime: runtime, agentManager, frameEngine },
  };
  await recordAgentProgress({ text: 'Team summary: one item in flight.', summary: 'Team status', mood: 1, moodWord: 'Focused' }, context);
  let progressFrame = merged.find((frame) => frame.type === 'AgentProgress');
  assert.equal(Object.hasOwn(progressFrame.content, 'coordinatorRouted'), false);
  assert.equal(posted.length, 0);
});

test('the progress notice text names the bot, update, and consolidation duty', () => {
  let text = buildProgressUpdateNotice({
    agentID: 'worker1',
    sessionID: 'child',
    summary: 'Parser halfway',
    text: 'Working the parser item.',
  });
  assert.match(text, /Bot worker1 in session child posted a progress update/);
  assert.match(text, /Parser halfway/);
  assert.match(text, /Working the parser item\./);
  assert.match(text, /do not relay the raw worker update to the user/i);
  assert.match(text, /ONE consolidated update for the user/);
});

test('notifyCoordinatorOfProgressUpdate posts to the resolved coordinator', async () => {
  let { runtime, agentManager } = createFixture();
  let posts = [];
  let result = await notifyCoordinatorOfProgressUpdate({
    context: { agent: { id: 'worker1' }, session: runtime.getSession('child') },
    agentID: 'worker1',
    sessionID: 'child',
    text: 'Still working',
    summary: 'Progress',
    runtime,
    agentManager,
    postMessage: async (input) => { posts.push(input); return { frame: { id: 'f1' } }; },
  });
  assert.equal(result.posted, true);
  assert.equal(result.coordinatorAgentID, 'coord');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].sessionID, 'root');
  assert.equal(posts[0].targetAgentID, 'coord');
  assert.match(posts[0].text, /ONE consolidated update for the user/);
});

test('markCoordinatorRoutedContent keeps content when no target', () => {
  let content = { text: 'x' };
  assert.equal(markCoordinatorRoutedContent(content, null), content);
});
