'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { CommandRegistry, registerInternalCommands } from '../../src/core/commands/index.mjs';
import { PluginRegistry } from '../../src/core/plugins/index.mjs';
import { FrameRouter } from '../../src/core/routing/index.mjs';
import { FrameRuntime } from '../../src/core/runtime/frame-runtime.mjs';

function createClient(options = {}) {
  let calls = [];
  return {
    calls,
    files: new Map(),
    async putFile(path, body) {
      calls.push({ method: 'putFile', path, body });
      this.files.set(path, body);

      if (options.failPut)
        throw new Error(options.failPut);

      return { path };
    },
    async getFile(path) {
      calls.push({ method: 'getFile', path });
      return this.files.get(path) || null;
    },
    async listDirectory(path, requestOptions) {
      calls.push({ method: 'listDirectory', path, options: requestOptions });
      let prefix = `${path.replace(/\/+$/g, '')}/`;
      let items = [];
      for (let filePath of this.files.keys()) {
        if (!filePath.startsWith(prefix))
          continue;

        if ((requestOptions?.glob === '*/session.json' || requestOptions?.glob === '**/session.json') && !/^\/kikx\/sessions\/[^/]+\/session\.json$/.test(filePath))
          continue;

        if (requestOptions?.glob === '**/frames/*.json' && !filePath.includes('/frames/'))
          continue;

        items.push({ path: filePath });
      }
      let offset = requestOptions?.offset || 0;
      let limit = requestOptions?.limit || items.length;
      return { items: items.slice(offset, offset + limit) };
    },
  };
}

function createRuntime(options = {}) {
  let ids = options.ids || [ 'ses_1', 'int_1', 'msg_1', 'commit_1' ];
  let index = 0;

  return new FrameRuntime({
    aeordb: options.aeordb || createClient(),
    clock: () => options.now || 1000,
    runnerID: options.runnerID || 'runtime',
    idGenerator: () => ids[index++],
  });
}

test('FrameRuntime creates sessions and writes AeorDB index configs', async () => {
  let aeordb = createClient();
  let runtime = createRuntime({ aeordb, ids: [ 'ses_1' ] });

  let session = await runtime.createSession({
    title: 'Scratch',
    organizationID: 'org_1',
    createdByUserID: 'usr_1',
  });

  assert.equal(session.id, 'ses_1');
  assert.equal(session.title, 'Scratch');
  assert.equal(session.messageCount, 0);
  assert.equal(session.createdByAgentID, null);
  assert.equal(session.parentSessionID, null);
  assert.equal(session.generation, 0);
  assert.equal(runtime.getSession('ses_1'), session);
  assert.deepEqual(aeordb.calls.map((call) => call.path), [
    '/kikx/sessions/.aeordb-config/indexes.json',
    '/kikx/sessions/ses_1/interactions/.aeordb-config/indexes.json',
    '/kikx/sessions/ses_1/values/.aeordb-config/indexes.json',
    '/kikx/sessions/ses_1/tool-log/.aeordb-config/indexes.json',
    '/kikx/sessions/ses_1/session.json',
  ]);
});

test('FrameRuntime defaults session titles to numbered names', async () => {
  let now = 1000;
  let runtime = new FrameRuntime({
    aeordb: createClient(),
    clock: () => now++,
    idGenerator: (() => {
      let ids = [ 'ses_1', 'ses_2' ];
      let index = 0;
      return () => ids[index++];
    })(),
  });

  let first = await runtime.createSession();
  let second = await runtime.createSession();

  assert.equal(first.title, 'Session 1');
  assert.equal(second.title, 'Session 2');
  assert.equal(first.createdAt, 1_000_000);
  assert.equal(second.createdAt, 1_001_000);
});

test('FrameRuntime records agent-created child session lineage', async () => {
  let aeordb = createClient();
  let runtime = createRuntime({ aeordb, ids: [ 'ses_child' ] });

  let session = await runtime.createSession({
    title: 'Child',
    createdByAgentID: 'agent_1',
    parentSessionID: 'ses_parent',
    generation: 1,
  });

  assert.equal(session.createdByAgentID, 'agent_1');
  assert.equal(session.parentSessionID, 'ses_parent');
  assert.equal(session.generation, 1);
  assert.equal(aeordb.files.get('/kikx/sessions/ses_child/session.json').generation, 1);
});

test('FrameRuntime renames sessions and persists the manifest', async () => {
  let aeordb = createClient();
  let runtime = createRuntime({ aeordb, ids: [ 'ses_1' ], now: 1000 });

  await runtime.createSession();
  runtime.clock = () => 2000;
  let session = await runtime.updateSession('ses_1', { title: 'Project Alpha' });

  assert.equal(session.title, 'Project Alpha');
  assert.equal(session.updatedAt, 2_000_000);
  assert.equal(session.updatedClock, '0000000002000000-000000-runtime');
  assert.equal(runtime.getSession('ses_1'), session);
  assert.equal(aeordb.calls.at(-1).path, '/kikx/sessions/ses_1/session.json');
  assert.equal(aeordb.calls.at(-1).body.title, 'Project Alpha');
});

test('FrameRuntime updates the explicit compaction-bot designation on the manifest (no session coordinator pointer)', async () => {
  let aeordb = createClient();
  let runtime = createRuntime({ aeordb, ids: [ 'ses_1' ], now: 1000 });

  await runtime.createSession({ title: 'Scratch', participantAgentIDs: [ 'agent_1', 'agent_2' ] });
  runtime.clock = () => 2000;
  let session = await runtime.updateSession('ses_1', {
    coordinatorAgentID: 'agent_2',
    compactionAgentID: 'agent_1',
  });

  assert.equal(session.title, 'Scratch');
  // Vision §3.1.2: the session-level coordinator pointer is retired; an input
  // coordinatorAgentID is ignored, never persisted.
  assert.equal(Object.hasOwn(session, 'coordinatorAgentID'), false);
  assert.equal(session.compactionAgentID, 'agent_1');
  assert.equal(session.updatedAt, 2_000_000);
  assert.equal(aeordb.calls.at(-1).path, '/kikx/sessions/ses_1/session.json');
  assert.equal(aeordb.calls.at(-1).body.title, 'Scratch');
  assert.equal(Object.hasOwn(aeordb.calls.at(-1).body, 'coordinatorAgentID'), false);
  assert.equal(aeordb.calls.at(-1).body.compactionAgentID, 'agent_1');
});

test('FrameRuntime rejects compaction designation for non-participants without mutating state', async () => {
  let aeordb = createClient();
  let runtime = createRuntime({ aeordb, ids: [ 'ses_1' ], now: 1000 });

  await runtime.createSession({ title: 'Scratch', participantAgentIDs: [ 'agent_1' ] });

  await assert.rejects(
    () => runtime.updateSession('ses_1', { compactionAgentID: 'agent_2' }),
    /compactionAgentID must be a session participant: agent_2/,
  );

  let session = runtime.getSession('ses_1');
  assert.equal(Object.hasOwn(session, 'coordinatorAgentID'), false);
  assert.equal(session.compactionAgentID, null);
});

test('FrameRuntime clears the compaction designation with an explicit null and preserves it across renames', async () => {
  let aeordb = createClient();
  let runtime = createRuntime({ aeordb, ids: [ 'ses_1' ], now: 1000 });

  await runtime.createSession({ title: 'Scratch', participantAgentIDs: [ 'agent_1', 'agent_2' ] });
  await runtime.updateSession('ses_1', { compactionAgentID: 'agent_2' });

  let cleared = await runtime.updateSession('ses_1', { compactionAgentID: null });
  assert.equal(cleared.compactionAgentID, null);

  await runtime.updateSession('ses_1', { compactionAgentID: 'agent_2' });
  let renamed = await runtime.updateSession('ses_1', { title: 'Renamed' });
  assert.equal(renamed.title, 'Renamed');
  assert.equal(renamed.compactionAgentID, 'agent_2');
  assert.equal(Object.hasOwn(renamed, 'coordinatorAgentID'), false);

  let manifest = await aeordb.getFile('/kikx/sessions/ses_1/session.json');
  assert.equal(manifest.compactionAgentID, 'agent_2');
  assert.equal(Object.hasOwn(manifest, 'coordinatorAgentID'), false);
  assert.equal(manifest.title, 'Renamed');
});

test('FrameRuntime lists sessions from AeorDB instead of active memory', async () => {
  let aeordb = createClient();
  aeordb.files.set('/kikx/sessions/ses_1/session.json', { id: 'ses_1', title: 'Persisted', updatedAt: 2_000_000 });
  let runtime = createRuntime({ aeordb, ids: [ 'active_1' ] });

  await runtime.createSession({ title: 'Active only' });
  let sessions = await runtime.listSessions({ limit: 25 });

  assert.deepEqual(sessions.map((session) => session.title), [ 'Persisted', 'Active only' ]);
  assert.ok(aeordb.calls.some((call) => call.method === 'listDirectory' && call.options.limit === 25));
});

test('FrameRuntime lazily opens persisted sessions for frames and messages', async () => {
  let aeordb = createClient();
  aeordb.files.set('/kikx/sessions/ses_1/session.json', { id: 'ses_1', title: 'Persisted', updatedAt: 1000 });
  aeordb.files.set('/kikx/sessions/ses_1/interactions/int_1/frames/0000000000000001-UserMessage-msg_1.json', {
    id: 'msg_1',
    type: 'UserMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    order: 1,
    content: { text: 'existing' },
    hidden: false,
  });
  let runtime = createRuntime({ aeordb, ids: [ 'int_2', 'msg_2', 'commit_2' ] });

  assert.deepEqual((await runtime.listFrames('ses_1')).map((frame) => frame.id), [ 'msg_1' ]);
  let result = await runtime.appendUserMessage('ses_1', { text: 'next' });

  assert.equal(result.frame.id, 'msg_2');
  assert.equal(result.commit.order, 2);
  assert.deepEqual((await runtime.listFrames('ses_1')).map((frame) => frame.id), [ 'msg_1', 'msg_2' ]);
});

test('FrameRuntime hydrates persisted sessions beyond the old 250-frame window', async () => {
  let aeordb = createClient();
  aeordb.files.set('/kikx/sessions/ses_1/session.json', { id: 'ses_1', title: 'Persisted', updatedAt: 1000 });

  for (let index = 1; index <= 300; index++) {
    let padded = String(index).padStart(16, '0');
    aeordb.files.set(`/kikx/sessions/ses_1/interactions/int_${index}/frames/${padded}-UserMessage-msg_${index}.json`, {
      id: `msg_${index}`,
      type: 'UserMessage',
      sessionID: 'ses_1',
      interactionID: `int_${index}`,
      order: index,
      hidden: false,
      content: { text: `message ${index}` },
    });
  }

  let runtime = createRuntime({ aeordb });
  let frames = await runtime.listFrames('ses_1');

  assert.equal(frames.length, 300);
  assert.equal(frames[0].id, 'msg_1');
  assert.equal(frames.at(-1).id, 'msg_300');
  assert.deepEqual((await runtime.listFrames('ses_1', { limit: 3, offset: 250 })).map((frame) => frame.id), [
    'msg_251',
    'msg_252',
    'msg_253',
  ]);
});

test('FrameRuntime hydrates the newest frame window, not the oldest', async () => {
  let aeordb = createClient();
  aeordb.files.set('/kikx/sessions/ses_1/session.json', { id: 'ses_1', title: 'Persisted', updatedAt: 1000 });

  for (let index = 1; index <= 1205; index++) {
    let padded = String(index).padStart(16, '0');
    aeordb.files.set(`/kikx/sessions/ses_1/interactions/int_${index}/frames/${padded}-UserMessage-msg_${index}.json`, {
      id: `msg_${index}`,
      type: 'UserMessage',
      sessionID: 'ses_1',
      interactionID: `int_${index}`,
      order: index,
      hidden: false,
      content: { text: `message ${index}` },
    });
  }

  let runtime = createRuntime({ aeordb });
  let frames = await runtime.listFrames('ses_1');

  assert.equal(frames.length, 1000);
  assert.equal(frames[0].id, 'msg_206');
  assert.equal(frames.at(-1).id, 'msg_1205');

  let appended = await runtime.appendUserMessage('ses_1', { text: 'after tail' });
  assert.equal(appended.frame.order, 1206, 'new frames must follow the durable tail order');
});

test('FrameRuntime recovers stale streaming agent responses and running tool calls', async () => {
  let aeordb = createClient();
  aeordb.files.set('/kikx/sessions/ses_1/session.json', { id: 'ses_1', title: 'Kikx', updatedAt: 1000 });
  aeordb.files.set('/kikx/sessions/ses_1/interactions/int_1/frames/0000000000000001-UserMessage-msg_1.json', {
    id: 'msg_1',
    type: 'UserMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    order: 1,
    hidden: false,
    deleted: false,
    content: { text: 'read docs' },
  });
  aeordb.files.set('/kikx/sessions/ses_1/interactions/int_1/frames/0000000000000002-AgentMessage-agent_pending.json', {
    id: 'agent_pending',
    type: 'AgentMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    parentID: 'msg_1',
    authorType: 'agent',
    authorID: 'agent_1',
    order: 2,
    hidden: true,
    deleted: false,
    content: {
      text: '',
      status: 'streaming',
      thinking: { status: 'pending' },
    },
  });
  aeordb.files.set('/kikx/sessions/ses_1/interactions/int_1/frames/0000000000000003-ShellToolFrame-tool_call.json', {
    id: 'tool_call',
    type: 'ShellToolFrame',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    parentID: 'agent_pending',
    authorType: 'agent',
    authorID: 'agent_1',
    order: 3,
    hidden: false,
    deleted: false,
    content: {
      toolName: 'exec',
      phase: 'call',
      toolCallID: 'call_1',
      status: 'running',
      input: { command: 'read docs' },
    },
    state: { status: 'running' },
  });
  let runtime = createRuntime({ aeordb, ids: [ 'hydrate_commit', 'recovery_wake' ], now: 2000 });

  let result = await runtime.recoverStaleRuntimeFrames({ sessionLimit: 10 });
  let frames = await runtime.listFrames('ses_1');
  let agentFrame = frames.find((frame) => frame.id === 'agent_pending');
  let toolFrame = frames.find((frame) => frame.id === 'tool_call');

  assert.equal(result.recoveredAgentResponses, 1);
  assert.equal(result.recoveredToolCalls, 1);
  assert.equal(result.recoveredTurns, 1);
  let trigger = frames.find((frame) => frame.id === 'msg_1');
  assert.equal(trigger.scheduledStatus, undefined, 'a dedicated command-recovery wake replaces trigger replay');
  let wakeEntry = runtime.scheduledFrames.entries.get('recovery_wake');
  assert.ok(wakeEntry, 'the interrupted command gets a targeted recovery wake');
  assert.equal(wakeEntry.frame.targetAgentID, 'agent_1');
  assert.match(wakeEntry.frame.content.text, /read docs/);
  assert.equal(agentFrame.hidden, false);
  assert.equal(agentFrame.content.status, 'error');
  assert.equal(agentFrame.content.error.recovered, true);
  assert.doesNotMatch(String(agentFrame.content.text || ''), /server restart|recovered this agent response/i,
    'owner directive 2026-12-16: the recovery narrative is removed entirely');
  assert.match(String(agentFrame.content.error?.message || ''), /Interrupted by system/,
    'the neutral cause lives on error.message only');
  assert.doesNotMatch(agentFrame.content.text, /uncommitted|working tree|HEAD|dirty paths/i);
  assert.equal(toolFrame.content.status, 'failed');
  assert.equal(toolFrame.state.status, 'failed');
  assert.equal(toolFrame.content.error.recovered, true);
  assert.ok(aeordb.calls.some((call) => call.method === 'putFile' && call.path.includes('agent_pending.json')));
  assert.ok(aeordb.calls.some((call) => call.method === 'putFile' && call.path.includes('tool_call.json')));
});

test('FrameRuntime re-drives the trigger when only the agent stream was interrupted', async () => {
  let aeordb = createClient();
  aeordb.files.set('/kikx/sessions/ses_1/session.json', { id: 'ses_1', title: 'Kikx', updatedAt: 1000 });
  aeordb.files.set('/kikx/sessions/ses_1/interactions/int_1/frames/0000000000000001-UserMessage-msg_1.json', {
    id: 'msg_1',
    type: 'UserMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    order: 1,
    hidden: false,
    content: { text: 'continue' },
  });
  aeordb.files.set('/kikx/sessions/ses_1/interactions/int_1/frames/0000000000000002-AgentMessage-agent_pending.json', {
    id: 'agent_pending',
    type: 'AgentMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    parentID: 'msg_1',
    authorType: 'agent',
    authorID: 'agent_1',
    order: 2,
    hidden: true,
    content: { text: '', status: 'streaming' },
  });
  let runtime = createRuntime({ aeordb, ids: [ 'hydrate_commit', 'trigger_commit' ], now: 2000 });

  let result = await runtime.recoverStaleRuntimeFrames({ sessionLimit: 10 });
  let frames = await runtime.listFrames('ses_1');
  let trigger = frames.find((frame) => frame.id === 'msg_1');

  assert.equal(result.recoveredAgentResponses, 1);
  assert.equal(result.recoveredToolCalls, 0);
  assert.equal(result.recoveredTurns, 1);
  assert.equal(trigger.scheduledStatus, 'pending');
  assert.ok(runtime.scheduledFrames.entries.has('msg_1'), 'the original trigger is re-driven');
  assert.equal([ ...runtime.scheduledFrames.entries.values() ].some((entry) => entry.frame?.continuation?.kind === 'server-restart-recovery'), false);
});

test('FrameRuntime wakes the agent that owned an interrupted tool call', async () => {
  let aeordb = createClient();
  aeordb.files.set('/kikx/sessions/ses_1/session.json', { id: 'ses_1', title: 'Kikx', updatedAt: 1000 });
  aeordb.files.set('/kikx/sessions/ses_1/interactions/int_1/frames/0000000000000001-ShellToolFrame-tool_call.json', {
    id: 'tool_call',
    type: 'ShellToolFrame',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    authorType: 'agent',
    authorID: 'agent_1',
    order: 1,
    hidden: false,
    deleted: false,
    content: {
      toolName: 'exec',
      phase: 'call',
      toolCallID: 'call_1',
      status: 'running',
      input: { command: 'sleep 60' },
    },
    state: { status: 'running' },
  });
  let runtime = createRuntime({ aeordb, ids: [ 'hydrate_commit', 'recovery_wake' ], now: 2000 });

  let result = await runtime.recoverStaleRuntimeFrames({ sessionLimit: 10 });
  let wakeEntry = runtime.scheduledFrames.entries.get('recovery_wake');

  assert.equal(result.recoveredToolCalls, 1);
  assert.equal(result.recoveredTurns, 1);
  assert.ok(wakeEntry, 'the interrupted command schedules a durable wake');
  assert.equal(wakeEntry.frame.targetAgentID, 'agent_1');
  assert.equal(wakeEntry.frame.hidden, true);
  assert.equal(wakeEntry.frame.scheduledStatus, 'pending');
  assert.equal(wakeEntry.frame.continuation.kind, 'server-restart-recovery');
  assert.match(wakeEntry.frame.content.text, /treat the command as failed/);
  assert.match(wakeEntry.frame.content.text, /sleep 60/);

  let routed = [];
  runtime.frameRouter = {
    enqueue(_engine, commit) {
      routed.push(commit);
    },
    async flush() {},
  };
  await runtime.processScheduledFrames();
  assert.equal(routed.length, 1);
  assert.equal(routed[0].changes[0].frameID, 'recovery_wake');
  assert.equal(routed[0].scheduledDispatch, true);
});

test('FrameRuntime recovery pages past 500 sessions and releases idle runtimes', async () => {
  let aeordb = createClient();
  for (let index = 0; index < 501; index++) {
    let id = `ses_${String(index).padStart(4, '0')}`;
    aeordb.files.set(`/kikx/sessions/${id}/session.json`, { id, title: `Session ${id}`, updatedAt: index + 1 });
  }
  let target = 'ses_0500';
  aeordb.files.set(`/kikx/sessions/${target}/interactions/int_1/frames/0000000000000001-UserMessage-msg_go.json`, {
    id: 'msg_go',
    type: 'UserMessage',
    sessionID: target,
    interactionID: 'int_1',
    order: 1,
    hidden: false,
    content: { text: 'go' },
  });
  aeordb.files.set(`/kikx/sessions/${target}/interactions/int_1/frames/0000000000000002-AgentMessage-agent_pending.json`, {
    id: 'agent_pending',
    type: 'AgentMessage',
    sessionID: target,
    interactionID: 'int_1',
    parentID: 'msg_go',
    authorType: 'agent',
    authorID: 'agent_1',
    order: 2,
    hidden: true,
    content: { text: '', status: 'streaming' },
  });
  let runtime = createRuntime({ aeordb, ids: [ 'hydrate_commit', 'recovery_wake' ], now: 2000 });

  let result = await runtime.recoverStaleRuntimeFrames();

  assert.equal(result.sessionsScanned, 501);
  assert.equal(result.recoveredAgentResponses, 1);
  assert.equal(runtime.sessions.size, 0, 'idle recovered sessions are released instead of retained');
  let frames = await runtime.listFrames(target);
  let pending = frames.find((frame) => frame.id === 'agent_pending');
  assert.equal(pending.content.status, 'error');
});

test('FrameRuntime recovery continues past one failing session', async () => {
  let aeordb = createClient();
  aeordb.files.set('/kikx/sessions/ses_bad/session.json', { id: 'ses_bad', title: 'Bad', updatedAt: 1 });
  aeordb.files.set('/kikx/sessions/ses_good/session.json', { id: 'ses_good', title: 'Good', updatedAt: 2 });
  aeordb.files.set('/kikx/sessions/ses_good/interactions/int_1/frames/0000000000000001-UserMessage-msg_go.json', {
    id: 'msg_go',
    type: 'UserMessage',
    sessionID: 'ses_good',
    interactionID: 'int_1',
    order: 1,
    hidden: false,
    content: { text: 'go' },
  });
  aeordb.files.set('/kikx/sessions/ses_good/interactions/int_1/frames/0000000000000002-AgentMessage-agent_pending.json', {
    id: 'agent_pending',
    type: 'AgentMessage',
    sessionID: 'ses_good',
    interactionID: 'int_1',
    parentID: 'msg_go',
    authorType: 'agent',
    authorID: 'agent_1',
    order: 2,
    hidden: true,
    content: { text: '', status: 'streaming' },
  });
  let runtime = createRuntime({ aeordb, ids: [ 'hydrate_commit', 'trigger_commit' ], now: 2000 });
  let originalEnsure = runtime.ensureSessionEntry.bind(runtime);
  runtime.ensureSessionEntry = async (sessionID, options) => {
    if (sessionID === 'ses_bad')
      throw new Error('corrupt session manifest');
    return await originalEnsure(sessionID, options);
  };
  runtime.logger = { warn() {} };

  let result = await runtime.recoverStaleRuntimeFrames({ sessionLimit: 10 });

  assert.equal(result.failedSessions, 1);
  assert.equal(result.recoveredAgentResponses, 1);
  assert.equal(runtime.sessions.size, 0);
});

test('FrameRuntime waits for active agent runs during shutdown drain', async () => {
  let runtime = createRuntime({ ids: [ 'ses_1' ] });
  await runtime.createSession({ title: 'Drain' });
  runtime.markAgentRunStart('ses_1', 'agent_1');

  let drain = runtime.waitForAgentRuns({ timeoutMS: 500, intervalMS: 5 });
  setTimeout(() => runtime.markAgentRunEnd('ses_1', 'agent_1'), 20);
  let result = await drain;

  assert.equal(result.timedOut, false);
  assert.equal(result.remaining, 0);
  assert.equal(runtime.countActiveAgentRuns(), 0);

  runtime.markAgentRunStart('ses_1', 'agent_1');
  let timed = await runtime.waitForAgentRuns({ timeoutMS: 20, intervalMS: 5 });
  assert.equal(timed.timedOut, true);
  assert.equal(timed.remaining, 1);
  runtime.markAgentRunEnd('ses_1', 'agent_1');
});

test('FrameRuntime cancellation targets active agents and clears on run end', async () => {
  let runtime = createRuntime({ ids: [ 'ses_1' ] });
  await runtime.createSession({ title: 'Cancel' });
  runtime.markAgentRunStart('ses_1', 'agent_1');
  runtime.markAgentRunStart('ses_1', 'agent_2');

  assert.deepEqual(runtime.cancelAgentRuns('ses_1', 'agent_1'), [ 'agent_1' ]);
  assert.equal(runtime.hasAgentCancellation('ses_1', 'agent_1'), true);
  assert.equal(runtime.hasAgentCancellation('ses_1', 'agent_2'), false);

  runtime.markAgentRunEnd('ses_1', 'agent_1');
  assert.equal(runtime.hasAgentCancellation('ses_1', 'agent_1'), false);

  assert.deepEqual(runtime.cancelAgentRuns('ses_1'), [ 'agent_2' ]);
  assert.equal(runtime.hasAgentCancellation('ses_1', 'agent_2'), true);
});

test('FrameRuntime suspension state suspends agents until explicitly resumed', async () => {
  let runtime = createRuntime({ ids: [ 'ses_1' ] });
  await runtime.createSession({ title: 'Suspend' });
  runtime.suspendSession('ses_1', {
    agentIDs: [ 'coordinator', 'worker' ],
    coordinatorAgentID: 'coordinator',
  });

  assert.equal(runtime.isSessionSuspended('ses_1'), true);
  assert.equal(runtime.isAgentSuspended('ses_1', 'coordinator'), true);
  assert.equal(runtime.isAgentSuspended('ses_1', 'worker'), true);

  let warning = runtime.consumeAgentSuspensionWarning('ses_1', 'coordinator', { isCoordinator: true });
  assert.match(warning.message, /user just suspended this session/i);
  assert.deepEqual(warning.suspendedAgentIDs, [ 'worker' ]);

  runtime.resumeAgent('ses_1', 'coordinator');
  assert.equal(runtime.isAgentSuspended('ses_1', 'coordinator'), false);
  assert.equal(runtime.isAgentSuspended('ses_1', 'worker'), true);
  assert.equal(runtime.isSessionSuspended('ses_1'), true);

  runtime.resumeAgent('ses_1', 'worker');
  assert.equal(runtime.isSessionSuspended('ses_1'), false);

  // Resuming the last suspended agent clears the suspend, but that agent still
  // needs the recovery warning on the turn that follows.
  let pending = runtime.consumeAgentSuspensionWarning('ses_1', 'worker');
  assert.match(pending.message, /explicitly resumed by the coordinator/i);
  assert.equal(runtime.consumeAgentSuspensionWarning('ses_1', 'worker'), null);
});

test('FrameRuntime persists suspension and hidden resume frames across a restart', async () => {
  let aeordb = createClient();
  let runtime = createRuntime({
    aeordb,
    ids: [ 'ses_1', 'resume_1', 'resume_2' ],
  });
  await runtime.createSession({
    title: 'Suspended',
    participantAgentIDs: [ 'agent_1', 'agent_2' ],
    coordinatorAgentID: 'agent_1',
  });
  runtime.suspendSession('ses_1', {
    agentIDs: [ 'agent_1', 'agent_2' ],
    coordinatorAgentID: 'agent_1',
  });
  await runtime.persistSessionSuspension('ses_1');

  let resumeFrames = await runtime.recordAgentResumes('ses_1', [ 'agent_1' ], {
    reason: 'human-message',
    agentManager: {
      async getAgent(agentID) {
        return { id: agentID, name: agentID === 'agent_1' ? 'Coordinator' : 'Worker' };
      },
    },
  });
  assert.equal(resumeFrames.length, 1);
  assert.equal(resumeFrames[0].hidden, true);
  assert.equal(resumeFrames[0].authorID, 'internal:user-resume');
  assert.equal(resumeFrames[0].content.kind, 'agent-resume');
  assert.equal(runtime.isAgentSuspended('ses_1', 'agent_1'), false);
  assert.equal(runtime.isAgentSuspended('ses_1', 'agent_2'), true);

  let restarted = createRuntime({ aeordb, ids: [] });
  await restarted.ensureSessionEntry('ses_1');
  assert.equal(restarted.isSessionSuspended('ses_1'), true);
  assert.equal(restarted.isAgentSuspended('ses_1', 'agent_1'), false);
  assert.equal(restarted.isAgentSuspended('ses_1', 'agent_2'), true);

  let pending = restarted.consumeAgentSuspensionWarning('ses_1', 'agent_1', { isCoordinator: true });
  assert.match(pending.message, /user just suspended this session/i);
  assert.doesNotMatch(pending.message, /server restarted/i,
    'owner directive 2026-12-16: hydration is NOT a restart — the lie spiraled Miri on an instance with RestartCount=0');
  assert.match(pending.message, /PAUSED with SIGSTOP/,
    'the truthful story: the suspension paused commands with SIGSTOP');
  await restarted.persistSessionSuspension('ses_1');

  await restarted.recordAgentResumes('ses_1', [ 'agent_2' ], {
    reason: 'coordinator-resume',
    agentName: 'Worker',
  });
  assert.equal(restarted.isSessionSuspended('ses_1'), false);

  let afterLastResume = createRuntime({ aeordb, ids: [] });
  await afterLastResume.ensureSessionEntry('ses_1');
  assert.equal(afterLastResume.isSessionSuspended('ses_1'), false);
  let workerWarning = afterLastResume.consumeAgentSuspensionWarning('ses_1', 'agent_2');
  assert.match(workerWarning.message, /explicitly resumed by the coordinator/i);
  await afterLastResume.persistSessionSuspension('ses_1');

  let afterWarning = createRuntime({ aeordb, ids: [] });
  await afterWarning.ensureSessionEntry('ses_1');
  assert.equal(afterWarning.isSessionSuspended('ses_1'), false);
  assert.equal(afterWarning.consumeAgentSuspensionWarning('ses_1', 'agent_2'), null);
});

test('legacy halt frames migrate using later user and agent activity', async () => {
  let aeordb = createClient();
  let runtime = createRuntime({ aeordb, ids: [ 'ses_1' ] });
  await runtime.createSession({
    title: 'Legacy suspension',
    participantAgentIDs: [ 'agent_1', 'agent_2' ],
    coordinatorAgentID: 'agent_1',
  });
  let entry = runtime.requireSessionEntry('ses_1');
  entry.frameEngine.merge([
    {
      id: 'legacy_halt_1',
      type: 'AgentMessage',
      sessionID: 'ses_1',
      interactionID: null,
      parentID: null,
      authorType: 'system',
      authorID: 'internal:user-halt',
      timestamp: 2000,
      createdAt: 2000,
      updatedAt: 2000,
      hidden: false,
      deleted: false,
      content: {
        text: 'User Halted the Session',
        status: 'error',
        haltedAgentIDs: [ 'agent_1', 'agent_2' ],
      },
    },
    {
      id: 'legacy_user_1',
      type: 'UserMessage',
      sessionID: 'ses_1',
      interactionID: 'int_1',
      parentID: null,
      authorType: 'user',
      authorID: 'usr_1',
      timestamp: 3000,
      createdAt: 3000,
      updatedAt: 3000,
      hidden: false,
      deleted: false,
      content: { text: 'what happened?' },
    },
    {
      id: 'legacy_agent_1',
      type: 'AgentMessage',
      sessionID: 'ses_1',
      interactionID: 'int_1',
      parentID: 'legacy_user_1',
      authorType: 'agent',
      authorID: 'agent_2',
      timestamp: 4000,
      createdAt: 4000,
      updatedAt: 4000,
      hidden: false,
      deleted: false,
      content: { text: 'worker reply', status: 'complete' },
    },
  ], { authorType: 'system', authorID: 'internal:test' });
  await runtime.frameStore.flush();
  runtime.sessions.delete('ses_1');

  let restarted = createRuntime({ aeordb, ids: [] });
  await restarted.ensureSessionEntry('ses_1');
  assert.equal(restarted.isSessionSuspended('ses_1'), false);
  assert.equal(restarted.isAgentSuspended('ses_1', 'agent_1'), false);
  assert.equal(restarted.isAgentSuspended('ses_1', 'agent_2'), false);
});

test('FrameRuntime appends user messages through FrameEngine and FrameStore', async () => {
  let aeordb = createClient();
  let runtime = createRuntime({ aeordb, ids: [ 'ses_1', 'int_1', 'msg_1', 'commit_1' ] });

  await runtime.createSession({ title: 'Scratch' });
  let result = await runtime.appendUserMessage('ses_1', {
    text: 'hello',
    userID: 'usr_1',
    authorDisplayName: 'Wyatt',
  });

  assert.equal(result.frame.id, 'msg_1');
  assert.equal(result.frame.type, 'UserMessage');
  assert.equal(result.frame.hidden, false);
  assert.equal(result.frame.authorDisplayName, 'Wyatt');
  assert.equal(result.frame.content.text, 'hello');
  assert.equal(result.commit.id, 'commit_1');
  assert.equal(result.commit.order, 1);
  assert.equal(result.session.messageCount, 1);
  assert.deepEqual((await runtime.listFrames('ses_1')).map((frame) => frame.id), [ 'msg_1' ]);
  assert.ok(aeordb.calls.some((call) => call.path === '/kikx/sessions/ses_1/commits/0000000000000001-commit_1.json'));
  assert.ok(aeordb.calls.some((call) => call.path === '/kikx/sessions/ses_1/interactions/int_1/frames/0000000000000001-UserMessage-msg_1.json'));
  let sessionSave = aeordb.calls.findLast((call) => call.path === '/kikx/sessions/ses_1/session.json');
  assert.equal(sessionSave.body.messageCount, 1);
});

test('FrameRuntime keeps session manifests synced for agent-authored frame commits', async () => {
  let aeordb = createClient();
  let runtime = createRuntime({ aeordb, ids: [ 'ses_1', 'commit_1' ], now: 1000 });

  await runtime.createSession({ title: 'Child' });
  let entry = runtime.requireSessionEntry('ses_1');
  entry.frameEngine.merge([{
    id: 'agent_msg_1',
    type: 'AgentMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    parentID: null,
    authorType: 'agent',
    authorID: 'agent_1',
    authorDisplayName: 'Agent One',
    timestamp: 2_000_000,
    createdAt: 2_000_000,
    updatedAt: 2_000_000,
    hidden: false,
    deleted: false,
    content: { text: 'hello from a child session' },
  }], {
    authorType: 'agent',
    authorID: 'agent_1',
  });

  await tick();
  await tick();

  let manifest = await aeordb.getFile('/kikx/sessions/ses_1/session.json');
  assert.equal(manifest.messageCount, 1);
  assert.equal(manifest.updatedAt, 2_000_000);
});

test('FrameRuntime repairs stale message counts when persisted frames are hydrated', async () => {
  let aeordb = createClient();
  aeordb.files.set('/kikx/sessions/ses_1/session.json', {
    id: 'ses_1',
    title: 'Persisted child',
    messageCount: 0,
    updatedAt: 1_000_000,
  });
  aeordb.files.set('/kikx/sessions/ses_1/interactions/int_1/frames/0000000000000001-AgentMessage-agent_msg_1.json', {
    id: 'agent_msg_1',
    type: 'AgentMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    authorType: 'agent',
    authorID: 'agent_1',
    timestamp: 2_000_000,
    createdAt: 2_000_000,
    updatedAt: 2_000_000,
    hidden: false,
    deleted: false,
    content: { text: 'persisted child frame' },
  });
  let runtime = createRuntime({ aeordb, ids: [ 'commit_1' ] });

  await runtime.ensureSessionEntry('ses_1');
  await tick();
  await tick();

  let manifest = await aeordb.getFile('/kikx/sessions/ses_1/session.json');
  assert.equal(manifest.messageCount, 1);
  assert.equal(manifest.updatedAt, 2_000_000);
});

test('FrameRuntime idempotently persists invited agent participants on session manifests', async () => {
  let aeordb = createClient();
  let runtime = createRuntime({ aeordb, ids: [ 'ses_1' ], now: 1000 });

  await runtime.createSession({ title: 'Scratch' });
  let first = await runtime.inviteAgentToSession('ses_1', {
    id: 'agent_1',
    name: 'Coder',
  }, { invitedAt: 2000 });
  let second = await runtime.inviteAgentToSession('ses_1', {
    id: 'agent_1',
    name: 'Coder',
  }, { invitedAt: 3000 });

  assert.equal(first.alreadyParticipant, false);
  assert.equal(second.alreadyParticipant, true);
  assert.deepEqual(second.session.participantAgentIDs, [ 'agent_1' ]);
  assert.equal(Object.hasOwn(second.session, 'coordinatorAgentID'), false);
  assert.equal(second.session.updatedAt, 3000);
  assert.equal(aeordb.calls.at(-1).path, '/kikx/sessions/ses_1/session.json');
  assert.deepEqual(aeordb.calls.at(-1).body.participantAgentIDs, [ 'agent_1' ]);
  assert.equal(Object.hasOwn(aeordb.calls.at(-1).body, 'coordinatorAgentID'), false);
});

test('FrameRuntime invites never crown a participant (no session coordinator pointer is written)', async () => {
  let aeordb = createClient();
  let runtime = createRuntime({ aeordb, ids: [ 'ses_1' ], now: 1000 });

  await runtime.createSession({ title: 'Scratch' });
  let first = await runtime.inviteAgentToSession('ses_1', {
    id: 'agent_1',
    name: 'Coder',
  }, { invitedAt: 2000 });
  let second = await runtime.inviteAgentToSession('ses_1', {
    id: 'agent_2',
    name: 'Reviewer',
  }, { invitedAt: 3000 });

  // Vision §3.1.2: coordinator resolution is agent-level; inviting writes no
  // session pointer and grants no role.
  assert.equal(Object.hasOwn(first.session, 'coordinatorAgentID'), false);
  assert.equal(Object.hasOwn(second.session, 'coordinatorAgentID'), false);
  assert.equal(first.promotedToCoordinator, undefined);
  assert.equal(second.promotedToCoordinator, undefined);
  assert.deepEqual(second.session.participantAgentIDs, [ 'agent_1', 'agent_2' ]);
});

test('FrameRuntime wakes an invited agent with a visible targeted SystemHandoff frame', async () => {
  let runtime = createRuntime({ ids: [ 'ses_1', 'wake_frame', 'wake_interaction' ], now: 1000 });
  await runtime.createSession({ title: 'Scratch' });

  let frame = await runtime.wakeAgentInSession('ses_1', {
    agentID: 'agent_1',
    agentName: 'Coder',
    text: 'Review the context before starting.',
  });

  assert.equal(frame.type, 'SystemHandoff');
  assert.equal(frame.hidden, false);
  assert.equal(frame.authorID, 'internal:session-invite');
  assert.equal(frame.content.handoffKind, 'invite');
  assert.equal(frame.targetAgentID, 'agent_1');
  assert.equal(frame.scheduledStatus, 'pending');
  assert.equal(frame.content.text, 'Review the context before starting.');
  assert.equal(frame.content.agentID, 'agent_1');
  assert.equal(runtime.sessions.get('ses_1').frameEngine.get?.(frame.id)?.targetAgentID, 'agent_1');
});

test('FrameRuntime createSession ignores a legacy coordinatorAgentID input (no session pointer)', async () => {
  let runtime = createRuntime({ ids: [ 'ses_1', 'ses_2', 'ses_3' ] });

  let empty = await runtime.createSession({
    title: 'Empty',
    participantAgentIDs: [],
    coordinatorAgentID: 'agent_missing',
  });
  let first = await runtime.createSession({
    title: 'First',
    participantAgentIDs: [ 'agent_1', 'agent_2' ],
  });
  let explicit = await runtime.createSession({
    title: 'Explicit',
    participantAgentIDs: [ 'agent_1', 'agent_2' ],
    coordinatorAgentID: 'agent_2',
  });

  // Vision §3.1.2: coordinator status lives on the agent record, not the
  // session; the legacy pointer input is dropped.
  assert.equal(Object.hasOwn(empty, 'coordinatorAgentID'), false);
  assert.equal(Object.hasOwn(first, 'coordinatorAgentID'), false);
  assert.equal(Object.hasOwn(explicit, 'coordinatorAgentID'), false);
  assert.deepEqual(explicit.participantAgentIDs, [ 'agent_1', 'agent_2' ]);
});

test('FrameRuntime routes user messages through the configured frame router', async () => {
  let routed = [];
  let aeordb = createClient();
  let runtime = new FrameRuntime({
    aeordb,
    clock: () => 1000,
    idGenerator: (() => {
      let ids = [ 'ses_1', 'int_1', 'msg_1', 'commit_1' ];
      let index = 0;
      return () => ids[index++];
    })(),
    frameRouter: {
      enqueueCommit(frameEngine, commit, session, options) {
        routed.push({ sessionID: session.id, commitID: commit.id, services: options.services });
      },
    },
    services: { commandRegistry: {} },
  });

  await runtime.createSession({ title: 'Scratch' });
  await runtime.appendUserMessage('ses_1', { text: 'hello' });
  // Persist-then-route: the router is driven after the commit is durably stored.
  await runtime.frameStore.flush();

  assert.equal(routed.length, 1);
  assert.equal(routed[0].sessionID, 'ses_1');
  assert.equal(routed[0].commitID, 'commit_1');
  assert.equal(routed[0].services.frameRuntime, runtime);
});

test('FrameRuntime saves user message counts without waiting for background agent work', async () => {
  let releaseBackground;
  let backgroundStarted = false;
  let backgroundTask = new Promise((resolve) => {
    releaseBackground = resolve;
  });
  let aeordb = createClient();
  let router = new FrameRouter({ logger: quietLogger() });

  class BackgroundPlugin {
    constructor(context = {}) {
      this.context = context;
    }

    async process(next) {
      backgroundStarted = true;
      router.runBackground(backgroundTask);
      await next(this.context);
    }
  }

  router.registerSelector('Type:UserMessage', BackgroundPlugin, 'background');
  let runtime = new FrameRuntime({
    aeordb,
    frameRouter: router,
    clock: () => 1000,
    idGenerator: createIDGenerator([ 'ses_1', 'int_1', 'msg_1', 'commit_1' ]),
  });

  await runtime.createSession({ title: 'Scratch' });
  let pending = runtime.appendUserMessage('ses_1', { text: 'hello' });
  await tick();
  await tick();

  assert.equal(backgroundStarted, true);
  assert.equal(await promiseState(pending), 'pending');
  assert.equal((await aeordb.getFile('/kikx/sessions/ses_1/session.json')).messageCount, 1);
  releaseBackground();

  let result = await pending;
  assert.equal(result.session.messageCount, 1);
  assert.equal((await aeordb.getFile('/kikx/sessions/ses_1/session.json')).messageCount, 1);
  await router.flush();
});

test('FrameRuntime defers frames with scheduledAt until the scheduled queue dispatches them', async () => {
  let routed = [];
  let now = 1000;
  let aeordb = createClient();
  let router = new FrameRouter({ logger: quietLogger() });

  class ObserverPlugin {
    constructor(context = {}) {
      this.context = context;
    }

    async process(next) {
      routed.push({
        frameID: this.context.newFrame.id,
        scheduledDispatch: this.context.commit.scheduledDispatch === true,
      });
      await next(this.context);
    }
  }

  router.registerSelector('Type:UserMessage', ObserverPlugin, 'observer');
  let runtime = new FrameRuntime({
    aeordb,
    frameRouter: router,
    clock: () => now,
    idGenerator: (() => {
      let ids = [ 'ses_1', 'commit_1', 'commit_2', 'commit_3' ];
      let index = 0;
      return () => ids[index++];
    })(),
  });

  await runtime.createSession({ title: 'Scratch' });
  let entry = runtime.requireSessionEntry('ses_1');
  entry.frameEngine.merge([{
    id: 'scheduled_msg_1',
    type: 'UserMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    authorType: 'system',
    authorID: 'test',
    scheduledAt: 2000,
    scheduledStatus: 'pending',
    hidden: false,
    content: { text: 'later' },
  }], {
    authorType: 'system',
    authorID: 'test',
  });
  await runtime.frameRouter.flush();

  assert.deepEqual(routed, []);

  now = 2000;
  let dispatched = await runtime.processScheduledFrames();
  await runtime.frameRouter.flush();
  await runtime.frameStore.flush();

  assert.deepEqual(routed, [{
    frameID: 'scheduled_msg_1',
    scheduledDispatch: true,
  }]);
  assert.equal(dispatched[0].id, 'scheduled_msg_1');
  assert.equal(entry.frameEngine.get('scheduled_msg_1').scheduledStatus, 'fired');
});

test('FrameRuntime reloads unfired scheduled frames from AeorDB before dispatch', async () => {
  let routed = [];
  let now = 2000;
  let aeordb = createClient();
  aeordb.files.set('/kikx/sessions/ses_1/session.json', { id: 'ses_1', title: 'Persisted', updatedAt: 1000 });
  aeordb.files.set('/kikx/sessions/ses_1/interactions/int_1/frames/0000000000000001-UserMessage-scheduled_msg_1.json', {
    id: 'scheduled_msg_1',
    type: 'UserMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    order: 1,
    authorType: 'system',
    authorID: 'test',
    scheduledAt: 1500,
    scheduledStatus: 'pending',
    hidden: false,
    content: { text: 'persisted later' },
  });
  let router = new FrameRouter({ logger: quietLogger() });

  class ObserverPlugin {
    constructor(context = {}) {
      this.context = context;
    }

    async process(next) {
      routed.push(this.context.newFrame.id);
      await next(this.context);
    }
  }

  router.registerSelector('Type:UserMessage', ObserverPlugin, 'observer');
  let runtime = new FrameRuntime({
    aeordb,
    frameRouter: router,
    clock: () => now,
    idGenerator: (() => {
      let ids = [ 'commit_1', 'commit_2' ];
      let index = 0;
      return () => ids[index++];
    })(),
  });

  await runtime.loadScheduledFrames();
  await runtime.processScheduledFrames();

  assert.deepEqual(routed, [ 'scheduled_msg_1' ]);
  assert.equal(runtime.requireSessionEntry('ses_1').frameEngine.get('scheduled_msg_1').scheduledStatus, 'fired');
});

test('FrameRuntime cancelAutonomousWakes cancels pending exec-wake and continuation frames only', async () => {
  let runtime = new FrameRuntime({
    aeordb: createClient(),
    clock: () => 1000,
    idGenerator: createIDGenerator([ 'ses_1', 'int_1' ]),
  });

  await runtime.createSession({ title: 'Scratch' });
  let entry = runtime.requireSessionEntry('ses_1');
  entry.frameEngine.merge([
    createScheduledAutonomousFrame({
      id: 'wake_1',
      sessionID: 'ses_1',
      continuation: { kind: 'exec-wake-on-completion', processID: 'PROC1' },
    }),
    createScheduledAutonomousFrame({
      id: 'cont_1',
      sessionID: 'ses_1',
      continuation: { kind: 'send' },
    }),
    createScheduledAutonomousFrame({
      id: 'manual_1',
      sessionID: 'ses_1',
      continuation: null,
    }),
  ], { authorType: 'system', authorID: 'test' });

  let cancelled = await runtime.cancelAutonomousWakes('ses_1');

  assert.equal(cancelled, 2);
  assert.equal(entry.frameEngine.get('wake_1').scheduledStatus, 'cancelled');
  assert.equal(entry.frameEngine.get('cont_1').scheduledStatus, 'cancelled');
  assert.equal(entry.frameEngine.get('manual_1').scheduledStatus, 'pending');
  assert.equal(runtime.scheduledFrames.entries.size, 1);
});

test('FrameRuntime cancelAutonomousWakes is a no-op when nothing is pending', async () => {
  let runtime = new FrameRuntime({
    aeordb: createClient(),
    clock: () => 1000,
    idGenerator: createIDGenerator([ 'ses_1' ]),
  });

  await runtime.createSession({ title: 'Scratch' });

  assert.equal(await runtime.cancelAutonomousWakes('ses_1'), 0);
});

test('FrameRuntime appendUserMessage cancels prior pending autonomous wakes', async () => {
  let runtime = new FrameRuntime({
    aeordb: createClient(),
    clock: () => 1000,
    idGenerator: createIDGenerator([ 'ses_1', 'int_1', 'msg_1', 'commit_1' ]),
  });

  await runtime.createSession({ title: 'Scratch' });
  let entry = runtime.requireSessionEntry('ses_1');
  entry.frameEngine.merge([ createScheduledAutonomousFrame({
    id: 'wake_1',
    sessionID: 'ses_1',
    continuation: { kind: 'exec-wake-on-completion', processID: 'PROC1' },
  }) ], { authorType: 'system', authorID: 'test' });

  await runtime.appendUserMessage('ses_1', { text: 'hello' });

  assert.equal(entry.frameEngine.get('wake_1').scheduledStatus, 'cancelled');
  assert.equal(runtime.scheduledFrames.entries.size, 0);
});

function createScheduledAutonomousFrame({ id, sessionID, continuation }) {
  return {
    id,
    type: 'UserMessage',
    sessionID,
    interactionID: 'int_1',
    authorType: 'system',
    authorID: 'internal:test',
    targetAgentID: 'agent_1',
    scheduledAt: 2000,
    scheduledStatus: 'pending',
    hidden: true,
    deleted: false,
    continuation,
    content: { text: 'scheduled', status: 'scheduled' },
  };
}

test('FrameRuntime reloads persisted scheduled frames across a restart instead of discarding them', async () => {
  let now = 10_000_000_000_000;
  let aeordb = createClient();

  // First runtime: create a session and persist a pending autonomous wake.
  let seed = new FrameRuntime({
    aeordb,
    clock: () => now,
    idGenerator: createIDGenerator([ 'ses_1', 'int_1' ]),
  });
  await seed.createSession({ title: 'Scratch' });
  let seedEntry = seed.requireSessionEntry('ses_1');
  seedEntry.frameEngine.merge([{
    ...createScheduledAutonomousFrame({ id: 'wake_1', sessionID: 'ses_1', continuation: { kind: 'exec-wake-on-completion' } }),
    scheduledAt: now,
  }], { authorType: 'system', authorID: 'test' });
  await seed.frameStore.flush();

  // Second runtime (fresh process over the same store): booting the worker must
  // load the persisted timer back into memory — durable state is never discarded
  // for being old.
  let runtime = new FrameRuntime({
    aeordb,
    clock: () => now,
    idGenerator: createIDGenerator([ 'ses_2', 'int_2' ]),
    scheduledFrameWorkerIntervalMS: 1000000,
  });
  await runtime.startScheduledFrameWorker();
  runtime.stopScheduledFrameWorker();

  assert.equal(runtime.scheduledFrames.entries.has('wake_1'), true);
  let entry = await runtime.ensureSessionEntry('ses_1');
  assert.equal(entry.frameEngine.get('wake_1').scheduledStatus, 'pending');
});


test('FrameRuntime does not route a silent SystemNotice commit but still surfaces it', async () => {
  let routed = [];
  let events = [];
  let aeordb = createClient();
  let router = new FrameRouter({ logger: quietLogger() });

  class NoticeObserver {
    constructor(context = {}) {
      this.context = context;
    }

    process(next) {
      routed.push(this.context.newFrame.id);
      next(this.context);
    }
  }

  router.registerSelector('Type:SystemNotice', NoticeObserver, 'notice-observer');
  let runtime = new FrameRuntime({
    aeordb,
    frameRouter: router,
    clock: () => 1000,
    idGenerator: createIDGenerator([ 'ses_1' ]),
  });
  runtime.on('event', (event) => events.push(event.type));

  await runtime.createSession({ title: 'Scratch' });
  let entry = runtime.requireSessionEntry('ses_1');
  entry.frameEngine.merge([{
    id: 'notice_1',
    type: 'SystemNotice',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    authorType: 'system',
    authorID: 'internal:autonomous-chain',
    hidden: false,
    deleted: false,
    content: { text: 'Autonomous run paused — reply to continue.' },
  }], {
    authorType: 'system',
    authorID: 'internal/autonomous-chain',
    silent: true,
  });
  await runtime.frameStore.flush();
  await runtime.frameRouter.flush();

  // Silent commit: the router never sees it, so it cannot re-trigger agents.
  assert.deepEqual(routed, []);
  // It is still a normal frame runtime event, so clients receive it.
  assert.ok(events.includes('frame.added'));
  assert.equal(entry.frameEngine.get('notice_1').hidden, false);

  // Control: the same type committed non-silently does reach the router.
  entry.frameEngine.merge([{
    id: 'notice_2',
    type: 'SystemNotice',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    authorType: 'system',
    authorID: 'internal:autonomous-chain',
    hidden: false,
    deleted: false,
    content: { text: 'routed' },
  }], { authorType: 'system', authorID: 'internal:autonomous-chain' });
  await runtime.frameStore.flush();
  await runtime.frameRouter.flush();

  assert.deepEqual(routed, [ 'notice_2' ]);
});

test('FrameRuntime emits runtime events for persistent and phantom frames', async () => {
  let events = [];
  let aeordb = createClient();
  let runtime = new FrameRuntime({
    aeordb,
    clock: () => 1000,
    idGenerator: (() => {
      let ids = [ 'ses_1', 'int_1', 'msg_1', 'commit_1', 'phantom_1', 'agent_1', 'commit_2' ];
      let index = 0;
      return () => ids[index++];
    })(),
  });
  runtime.on('event', (event) => events.push(event));

  await runtime.createSession({ title: 'Scratch' });
  await runtime.appendUserMessage('ses_1', { text: 'hello', userID: 'usr_1' });
  let entry = runtime.requireSessionEntry('ses_1');
  entry.frameEngine.merge([{
    id: 'phantom_1',
    type: 'AgentThinking',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    parentID: 'msg_1',
    phantom: true,
    content: { text: 'thinking' },
  }]);
  entry.frameEngine.merge([{
    id: 'agent_1',
    type: 'AgentMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    parentID: 'msg_1',
    hidden: false,
    content: { text: 'hello back' },
  }]);

  assert.deepEqual(events.map((event) => event.type), [
    'session.saved',
    'frame.added',
    'commit',
    'session.saved',
    'frame.phantom',
    'frame.added',
    'commit',
  ]);
  assert.equal(events[1].sessionID, 'ses_1');
  assert.equal(events[1].frame.type, 'UserMessage');
  assert.equal(events[4].frame.type, 'AgentThinking');
  assert.equal(events[4].frame.phantom, true);
  assert.equal(events[5].frame.type, 'AgentMessage');
});

test('FrameRuntime routes /invite through internal command before lower priority agent routes', async () => {
  let result = await routeInviteMessage('/invite Coder', 'Coder');

  assert.deepEqual(result.agentRoutes, []);
  assert.deepEqual(result.session.participantAgentIDs, [ 'agent_1' ]);
  assert.equal(Object.hasOwn(result.session, 'coordinatorAgentID'), false);
  assert.deepEqual(result.frames.map((frame) => frame.type), [ 'UserMessage', 'CommandResult' ]);
  assert.equal(result.frames[1].content.text, 'Coder joined this session.');
});

test('FrameRuntime appendUserMessage waits for routed command frames to persist before returning', async () => {
  let result = await routeInviteMessage('/invite Coder', 'Coder', { skipPostAppendWait: true });

  assert.deepEqual(result.frames.map((frame) => frame.type), [ 'UserMessage', 'CommandResult' ]);
  assert.ok(result.savedFramePaths.some((path) => path.includes('-CommandResult-')));
});

test('FrameRuntime routes normal messages to participants invited in the same active session', async () => {
  let aeordb = createClient();
  let pluginRegistry = new PluginRegistry({ logger: quietLogger() });
  let commandRegistry = new CommandRegistry({ logger: quietLogger() });
  let router = new FrameRouter({ logger: quietLogger() });
  let observed = [];
  let runtime;

  class ParticipantObserverPlugin {
    constructor(context = {}) {
      this.context = context;
    }

    async process(next) {
      if (!this.context.newFrame.content.text.startsWith('/')) {
        observed.push({
          text: this.context.newFrame.content.text,
          participantAgentIDs: this.context.session.participantAgentIDs?.slice() || [],
        });
      }
      await next(this.context);
    }
  }

  let agentManager = {
    async resolveAgent(reference) {
      assert.equal(reference, 'Coder');
      return { id: 'agent_1', name: 'Coder' };
    },
  };
  let context = {
    require(name) {
      if (name === 'agentManager')
        return agentManager;

      if (name === 'frameRuntime')
        return runtime;

      if (name === 'commandRegistry')
        return commandRegistry;

      throw new Error(`Unknown service: ${name}`);
    },
  };

  registerInternalCommands({ pluginRegistry, commandRegistry });
  pluginRegistry.registerSelector('Type:UserMessage', ParticipantObserverPlugin, 'participant-observer');
  router.loadFromRegistry(pluginRegistry);

  let ids = [ 'ses_1', 'int_1', 'invite_1', 'commit_1', 'cmd_1', 'commit_2', 'int_2', 'msg_1', 'commit_3' ];
  runtime = new FrameRuntime({
    aeordb,
    frameRouter: router,
    services: { context },
    clock: () => 1000,
    idGenerator: () => ids.shift(),
  });

  await runtime.createSession({ title: 'Scratch' });
  await runtime.appendUserMessage('ses_1', { text: '/invite Coder', userID: 'usr_1' });
  await runtime.appendUserMessage('ses_1', { text: 'hello', userID: 'usr_1' });

  assert.deepEqual(observed, [{
    text: 'hello',
    participantAgentIDs: [ 'agent_1' ],
  }]);
});

test('FrameRuntime supports spaced and quoted agent names in /invite', async () => {
  assert.equal((await routeInviteMessage('/invite Agent With Spaces', 'Agent With Spaces')).frames[1].content.status, 'ok');
  assert.equal((await routeInviteMessage('/invite "Agent With Spaces"', 'Agent With Spaces')).frames[1].content.status, 'ok');
  assert.equal((await routeInviteMessage("/invite 'Agent With Spaces'", 'Agent With Spaces')).frames[1].content.status, 'ok');
  assert.equal((await routeInviteMessage('/invite Mr. Bennett', 'Mr. Bennett')).frames[1].content.status, 'ok');
  assert.equal((await routeInviteMessage('/invite "Mr. Bennett"', 'Mr. Bennett')).frames[1].content.status, 'ok');
  assert.equal((await routeInviteMessage("/invite 'Mr. Bennett'", 'Mr. Bennett')).frames[1].content.status, 'ok');
});

test('FrameRuntime expands /invite team references into agent and user session participants', async () => {
  let aeordb = createClient();
  let pluginRegistry = new PluginRegistry({ logger: quietLogger() });
  let commandRegistry = new CommandRegistry({ logger: quietLogger() });
  let router = new FrameRouter({ logger: quietLogger() });
  let runtime;
  let agentManager = {
    async resolveAgent(reference) {
      assert.equal(reference, 'Builders');
      let error = new Error(`Agent not found: ${reference}`);
      error.status = 404;
      throw error;
    },
    async getAgent(agentID) {
      assert.equal(agentID, 'agent_1');
      return { id: 'agent_1', name: 'Iron-Hand' };
    },
  };
  let teamManager = {
    async resolveTeam(reference) {
      assert.equal(reference, 'Builders');
      return {
        id: 'team_1',
        name: 'Builders',
        members: [
          { type: 'agent', actorID: 'agent_1', name: 'Iron-Hand' },
          { type: 'user', actorID: 'usr_1', name: 'Wyatt' },
        ],
      };
    },
  };
  let context = {
    require(name) {
      if (name === 'agentManager')
        return agentManager;

      if (name === 'teamManager')
        return teamManager;

      if (name === 'frameRuntime')
        return runtime;

      if (name === 'commandRegistry')
        return commandRegistry;

      throw new Error(`Unknown service: ${name}`);
    },
  };

  registerInternalCommands({ pluginRegistry, commandRegistry });
  router.loadFromRegistry(pluginRegistry);
  runtime = new FrameRuntime({
    aeordb,
    frameRouter: router,
    services: { context },
    clock: () => 1000,
    idGenerator: createIDGenerator([ 'ses_1', 'int_1', 'msg_1', 'commit_1', 'cmd_1', 'commit_2' ]),
  });

  await runtime.createSession({ title: 'Scratch' });
  await runtime.appendUserMessage('ses_1', { text: '/invite Builders', userID: 'usr_1' });
  await tick();
  await tick();
  await runtime.frameStore.flush();

  let session = await aeordb.getFile('/kikx/sessions/ses_1/session.json');
  let frames = await runtime.listFrames('ses_1');

  assert.deepEqual(session.participantAgentIDs, [ 'agent_1' ]);
  assert.deepEqual(session.participantUserIDs, [ 'usr_1' ]);
  assert.equal(frames[1].content.text, 'Team Builders joined this session (1 agent, 1 user).');
  assert.deepEqual(frames[1].content.data.invitedAgents, [{ actorID: 'agent_1', type: 'agent', name: 'Iron-Hand' }]);
  assert.deepEqual(frames[1].content.data.invitedUsers, [{ actorID: 'usr_1', type: 'user', name: 'Wyatt' }]);
});

test('FrameRuntime reports ambiguous /invite targets when agent and team names collide', async () => {
  let aeordb = createClient();
  let pluginRegistry = new PluginRegistry({ logger: quietLogger() });
  let commandRegistry = new CommandRegistry({ logger: quietLogger() });
  let router = new FrameRouter({ logger: quietLogger() });
  let runtime;
  let context = {
    require(name) {
      if (name === 'agentManager') {
        return {
          async resolveAgent(reference) {
            return { id: 'agent_1', name: reference };
          },
        };
      }

      if (name === 'teamManager') {
        return {
          async resolveTeam(reference) {
            return { id: 'team_1', name: reference, members: [] };
          },
        };
      }

      if (name === 'frameRuntime')
        return runtime;

      if (name === 'commandRegistry')
        return commandRegistry;

      throw new Error(`Unknown service: ${name}`);
    },
  };

  registerInternalCommands({ pluginRegistry, commandRegistry });
  router.loadFromRegistry(pluginRegistry);
  runtime = new FrameRuntime({
    aeordb,
    frameRouter: router,
    services: { context },
    clock: () => 1000,
    idGenerator: createIDGenerator([ 'ses_1', 'int_1', 'msg_1', 'commit_1', 'cmd_1', 'commit_2' ]),
  });

  await runtime.createSession({ title: 'Scratch' });
  await runtime.appendUserMessage('ses_1', { text: '/invite Builders', userID: 'usr_1' });
  await tick();
  await tick();
  await runtime.frameStore.flush();

  let frames = await runtime.listFrames('ses_1');

  assert.equal(frames[1].content.status, 'error');
  assert.match(frames[1].content.text, /Ambiguous invite target/);
});

test('FrameRuntime reports malformed quoted /invite arguments as command errors', async () => {
  let result = await routeInviteMessage('/invite "Agent With Spaces', null);

  assert.deepEqual(result.agentRoutes, []);
  assert.equal(result.frames[1].type, 'CommandResult');
  assert.equal(result.frames[1].content.status, 'error');
  assert.match(result.frames[1].content.text, /Usage: \/invite/);
});

test('FrameRuntime routes /compact to manual compaction without a generic command result', async () => {
  let aeordb = createClient();
  let pluginRegistry = new PluginRegistry({ logger: quietLogger() });
  let commandRegistry = new CommandRegistry({ logger: quietLogger() });
  let router = new FrameRouter({ logger: quietLogger() });
  let compactionCalls = [];
  let runtime;
  let context = {
    require(name) {
      if (name === 'commandRegistry')
        return commandRegistry;

      if (name === 'frameRuntime')
        return runtime;

      if (name === 'compactionService') {
        return {
          startManualCompaction(input) {
            compactionCalls.push({
              sessionID: input.session.id,
              triggerFrameID: input.triggerFrame.id,
            });
            input.frameEngine.merge([{
              id: 'manual_compaction_1',
              type: 'CompactionFrame',
              sessionID: input.session.id,
              interactionID: 'compact_1',
              parentID: input.triggerFrame.id,
              authorType: 'system',
              authorID: 'internal:compaction',
              hidden: false,
              deleted: false,
              content: {
                kind: 'compaction_frame',
                status: 'running',
                text: 'Compacting session context...',
              },
            }], {
              authorType: 'system',
              authorID: 'internal:compaction',
            });
            return Promise.resolve();
          },
        };
      }

      throw new Error(`Unknown service: ${name}`);
    },
  };

  registerInternalCommands({ pluginRegistry, commandRegistry });
  router.loadFromRegistry(pluginRegistry);
  runtime = new FrameRuntime({
    aeordb,
    frameRouter: router,
    services: { context },
    clock: () => 1000,
    idGenerator: createIDGenerator([ 'ses_1', 'int_1', 'msg_1', 'commit_1', 'manual_commit_1' ]),
  });

  await runtime.createSession({ title: 'Scratch' });
  await runtime.appendUserMessage('ses_1', { text: '/compact', userID: 'usr_1' });
  await runtime.frameRouter.flush();
  await runtime.frameStore.flush();

  let frames = await runtime.listFrames('ses_1');
  assert.deepEqual(compactionCalls, [{ sessionID: 'ses_1', triggerFrameID: 'msg_1' }]);
  assert.deepEqual(frames.map((frame) => frame.type), [ 'UserMessage', 'CompactionFrame' ]);
  assert.equal(frames[1].content.status, 'running');
});

async function routeInviteMessage(text, expectedReference, options = {}) {
  let aeordb = createClient();
  let pluginRegistry = new PluginRegistry({ logger: quietLogger() });
  let commandRegistry = new CommandRegistry({ logger: quietLogger() });
  let router = new FrameRouter({ logger: quietLogger() });
  let agentRoutes = [];

  class AgentRoutePlugin {
    constructor(context = {}) {
      this.context = context;
    }

    async process(next) {
      agentRoutes.push(this.context.newFrame.id);
      await next(this.context);
    }
  }

  let agentManager = {
    async resolveAgent(reference) {
      assert.equal(reference, expectedReference);
      return { id: 'agent_1', name: expectedReference };
    },
  };
  let ids = [ 'ses_1', 'int_1', 'msg_1', 'commit_1', 'cmd_1', 'commit_2' ];
  let runtime;
  let context = {
    require(name) {
      if (name === 'agentManager')
        return agentManager;

      if (name === 'frameRuntime')
        return runtime;

      if (name === 'commandRegistry')
        return commandRegistry;

      throw new Error(`Unknown service: ${name}`);
    },
  };

  registerInternalCommands({ pluginRegistry, commandRegistry });
  pluginRegistry.registerSelector('Type:UserMessage', AgentRoutePlugin, 'agent');
  router.loadFromRegistry(pluginRegistry);

  runtime = new FrameRuntime({
    aeordb,
    frameRouter: router,
    services: { context },
    clock: () => 1000,
    idGenerator: () => ids.shift(),
  });

  await runtime.createSession({ title: 'Scratch' });
  await runtime.appendUserMessage('ses_1', { text, userID: 'usr_1' });
  if (!options.skipPostAppendWait) {
    await tick();
    await tick();
    await runtime.frameStore.flush();
  }

  let session = await aeordb.getFile('/kikx/sessions/ses_1/session.json');
  let frames = await runtime.listFrames('ses_1');

  return {
    agentRoutes,
    frames,
    session,
    savedFramePaths: aeordb.calls
      .filter((call) => call.method === 'putFile' && call.path.includes('/frames/'))
      .map((call) => call.path),
  };
}

test('FrameRuntime rejects invalid session and message inputs', async () => {
  let runtime = createRuntime();

  await assert.rejects(
    () => runtime.createSession({ title: '' }),
    /title must be a non-empty string/,
  );

  await runtime.createSession({ title: 'Scratch' });

  await assert.rejects(
    () => runtime.appendUserMessage('missing', { text: 'hello' }),
    /Unknown session/,
  );

  await assert.rejects(
    () => runtime.appendUserMessage('ses_1', { text: '   ' }),
    /text must be a non-empty string/,
  );

  await assert.rejects(
    () => runtime.updateSession('missing', { title: 'New title' }),
    /Unknown session/,
  );

  await assert.rejects(
    () => runtime.updateSession('ses_1', { title: '   ' }),
    /title must be a non-empty string/,
  );
});

test('FrameRuntime delegates listFrameWindow to the frame store without hydrating an engine', async () => {
  let calls = [];
  let windowResult = {
    frames: [ { id: 'msg_9', type: 'UserMessage', order: 9 } ],
    total: 42,
    hasMore: true,
    oldestOrder: 9,
    newestOrder: 12,
  };
  let frameStore = {
    async listFrameWindow(sessionID, options) {
      calls.push({ sessionID, options });
      return windowResult;
    },
  };
  let runtime = new FrameRuntime({ frameStore, clock: () => 1000 });

  let result = await runtime.listFrameWindow('ses_1', { limit: 4, before: 13 });

  assert.equal(result, windowResult);
  assert.deepEqual(calls, [ { sessionID: 'ses_1', options: { limit: 4, before: 13 } } ]);
  assert.equal(runtime.sessions.size, 0);
});

test('FrameRuntime surfaces AeorDB persistence failures', async () => {
  let aeordb = createClient({ failPut: 'disk is gone' });
  let runtime = createRuntime({ aeordb, ids: [ 'ses_1' ] });

  await assert.rejects(
    () => runtime.createSession({ title: 'Scratch' }),
    /disk is gone/,
  );
});

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function promiseState(promise) {
  return await Promise.race([
    promise.then(() => 'resolved', () => 'rejected'),
    tick().then(() => 'pending'),
  ]);
}

function createIDGenerator(ids = []) {
  let values = ids.slice();
  let index = 0;
  return () => values.shift() || `generated_${++index}`;
}

function quietLogger() {
  return {
    error() {},
    warn() {},
    log() {},
  };
}

test('FrameRuntime persists composer drafts and searches user message history', async () => {
  let aeordb = createClient();
  let runtime = createRuntime({
    aeordb,
    ids: [ 'ses_1', ...Array.from({ length: 80 }, (_value, index) => `generated_${index}`) ],
  });
  await runtime.createSession({ title: 'Composer history' });

  let first = await runtime.appendUserMessage('ses_1', { text: 'first private note', userID: 'usr_1' });
  await runtime.appendUserMessage('ses_1', { text: 'second public note', userID: 'usr_1' });
  await runtime.upsertComposerDraft('ses_1', {
    userID: 'usr_1',
    draftID: 'draft_one',
    text: 'unfinished draft',
  });

  let history = await runtime.listComposerHistory('ses_1', { userID: 'usr_1', limit: 10 });
  assert.deepEqual(history.entries.map((entry) => entry.text), [
    'first private note',
    'second public note',
    'unfinished draft',
  ]);
  assert.equal(history.entries.at(-1).kind, 'draft');

  let filtered = await runtime.listComposerHistory('ses_1', { userID: 'usr_1', query: 'private', limit: 10 });
  assert.deepEqual(filtered.entries.map((entry) => entry.text), [ 'first private note' ]);

  let drafts = await runtime.listComposerDrafts('ses_1', { userID: 'usr_1' });
  assert.deepEqual(drafts.drafts.map((draft) => draft.text), [ 'unfinished draft' ]);

  await runtime.upsertComposerDraft('ses_1', {
    userID: 'usr_1',
    draftID: 'draft_one',
    text: 'updated unfinished draft',
  });
  history = await runtime.listComposerHistory('ses_1', { userID: 'usr_1', limit: 10 });
  assert.equal(history.entries.at(-1).text, 'updated unfinished draft');

  await runtime.deleteComposerDraft('ses_1', { userID: 'usr_1', draftID: 'draft_one' });
  history = await runtime.listComposerHistory('ses_1', { userID: 'usr_1', limit: 10 });
  assert.equal(history.entries.some((entry) => entry.kind === 'draft'), false);

  await runtime.redactUserMessageFrame('ses_1', {
    userID: 'usr_1',
    frameID: first.frame.id,
  });
  history = await runtime.listComposerHistory('ses_1', { userID: 'usr_1', limit: 10 });
  assert.deepEqual(history.entries.map((entry) => entry.text), [ 'second public note' ]);
  let raw = await runtime.listRawFrameWindow('ses_1', { limit: 100 });
  let redactedFrame = raw.frames.find((frame) => frame.id === first.frame.id);
  assert.equal(redactedFrame.hidden, true);
  assert.equal(redactedFrame.deleted, true);
  assert.match(redactedFrame.content.text, /^<REDACTED BY usr_1 AT /);
});

test('appendUserMessage clears the composer draft it commits', async () => {
  let aeordb = createClient();
  let runtime = createRuntime({
    aeordb,
    ids: [ 'ses_1', ...Array.from({ length: 20 }, (_value, index) => `id_${index}`) ],
  });
  await runtime.createSession({ title: 'Committed draft' });
  await runtime.upsertComposerDraft('ses_1', {
    userID: 'usr_1',
    draftID: 'draft_commit',
    text: 'this is about to be sent',
  });

  await runtime.appendUserMessage('ses_1', {
    text: 'this is about to be sent',
    userID: 'usr_1',
    draftID: 'draft_commit',
  });

  let drafts = await runtime.listComposerDrafts('ses_1', { userID: 'usr_1' });
  assert.deepEqual(drafts.drafts, [], 'the committed draft must not come back after a reload');

  let history = await runtime.listComposerHistory('ses_1', { userID: 'usr_1', limit: 10 });
  assert.deepEqual(history.entries.map((entry) => entry.text), [ 'this is about to be sent' ]);
  assert.equal(history.entries[0].kind, 'message');
});

test('appendUserMessage is idempotent by clientMessageID so a retried send is not duplicated', async () => {
  let aeordb = createClient();
  let runtime = createRuntime({
    aeordb,
    ids: [ 'ses_1', ...Array.from({ length: 40 }, (_value, index) => `idem_${index}`) ],
  });
  await runtime.createSession({ title: 'Idempotent send' });
  await runtime.upsertComposerDraft('ses_1', {
    userID: 'usr_1',
    draftID: 'draft_retry',
    text: 'sent once',
  });

  let first = await runtime.appendUserMessage('ses_1', {
    text: 'sent once',
    userID: 'usr_1',
    draftID: 'draft_retry',
    clientMessageID: 'client_retry_1',
  });

  // A second POST with the same clientMessageID (retry after a lost response)
  // returns the committed frame and does not append another message.
  let second = await runtime.appendUserMessage('ses_1', {
    text: 'sent once',
    userID: 'usr_1',
    draftID: 'draft_retry',
    clientMessageID: 'client_retry_1',
    retry: true,
  });

  assert.equal(second.duplicate, true);
  assert.equal(second.frame.id, first.frame.id);
  assert.equal(second.frame.id, 'user-message-client_retry_1');
  assert.equal(second.wakePending, false);
  assert.equal(second.frame.content.clientMessageID, 'client_retry_1');

  let raw = await runtime.listRawFrameWindow('ses_1', { limit: 100, raw: true });
  let messages = raw.frames.filter((frame) => frame.type === 'UserMessage');
  assert.equal(messages.length, 1, 'only one UserMessage frame may exist for one clientMessageID');
  let drafts = await runtime.listComposerDrafts('ses_1', { userID: 'usr_1' });
  assert.deepEqual(drafts.drafts, [], 'the retried commit still clears its composer draft');
});

test('appendUserMessage never waits for the router from inside a routing pass', async () => {
  let aeordb = createClient();
  let runtime = createRuntime({
    aeordb,
    ids: [ 'ses_1', ...Array.from({ length: 20 }, (_value, index) => `id_${index}`) ],
  });
  await runtime.createSession({ title: 'Scheduled delivery deadlock' });
  let flushCalls = 0;
  runtime.frameRouter = {
    async flush() { flushCalls += 1; },
  };

  let result = await runtime.appendUserMessage('ses_1', {
    text: 'default answer delivered from a scheduled frame',
    userID: 'usr_1',
    flushRouter: false,
  });

  assert.equal(result.frame.type, 'UserMessage');
  assert.equal(flushCalls, 0, 'waiting on the current routing pass would deadlock the session');
});

test('FrameRuntime removes participants and writes an audit frame (no coordinator promotion)', async () => {
  let aeordb = createClient();
  let runtime = createRuntime({ aeordb, ids: [ 'ses_1', 'audit_1', 'audit_2', 'audit_3' ], now: 1000 });
  await runtime.createSession({
    title: 'Participants',
    participantAgentIDs: [ 'agent_1', 'agent_2', 'agent_3' ],
  });

  let removed = await runtime.removeAgentFromSession('ses_1', 'agent_1', {
    removedByAgentID: 'user_coordinator',
    removedAgentName: 'Coordinator One',
  });
  assert.deepEqual(removed.session.participantAgentIDs, [ 'agent_2', 'agent_3' ]);
  assert.equal(Object.hasOwn(removed, 'coordinatorAgentID'), false);
  assert.equal(removed.auditFrame.type, 'SystemNotice');
  assert.equal(removed.auditFrame.content.participantRemoval.removedAgentID, 'agent_1');
  assert.equal(Object.hasOwn(removed.auditFrame.content.participantRemoval, 'coordinatorAgentID'), false);

  await runtime.removeAgentFromSession('ses_1', 'agent_2');
  await assert.rejects(
    () => runtime.removeAgentFromSession('ses_1', 'agent_3'),
    /last participant/,
  );
  let entry = runtime.requireSessionEntry('ses_1');
  let audits = entry.frameEngine.toArray().filter((frame) => frame.type === 'SystemNotice');
  assert.equal(audits.length, 2);
  assert.deepEqual(entry.session.participantAgentIDs, [ 'agent_3' ]);
  assert.equal(Object.hasOwn(entry.session, 'coordinatorAgentID'), false);
});


test('FrameRuntime re-drives a hidden scheduled trigger when its agent stream was interrupted', async () => {
  let aeordb = createClient();
  aeordb.files.set('/kikx/sessions/ses_1/session.json', { id: 'ses_1', title: 'Kikx', updatedAt: 1000 });
  aeordb.files.set('/kikx/sessions/ses_1/interactions/int_1/frames/0000000000000001-UserMessage-msg_wake.json', {
    id: 'msg_wake',
    type: 'UserMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    order: 1,
    hidden: true,
    deleted: false,
    targetAgentID: 'agent_1',
    scheduledAt: 1000,
    scheduledStatus: 'fired',
    authorType: 'system',
    authorID: 'internal:pending-tool-recovery',
    content: { text: 'Kikx resumed pending tool call(s) after a restart.', status: 'scheduled' },
  });
  aeordb.files.set('/kikx/sessions/ses_1/interactions/int_1/frames/0000000000000002-AgentMessage-agent_pending.json', {
    id: 'agent_pending',
    type: 'AgentMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    order: 2,
    parentID: 'msg_wake',
    authorType: 'agent',
    authorID: 'agent_1',
    hidden: true,
    deleted: false,
    content: { text: '', status: 'streaming' },
  });
  let runtime = createRuntime({ aeordb, ids: [ 'hydrate_commit', 'trigger_commit' ], now: 2000 });

  let result = await runtime.recoverStaleRuntimeFrames({ sessionLimit: 10 });
  let frames = await runtime.listFrames('ses_1');
  let trigger = frames.find((frame) => frame.id === 'msg_wake');

  assert.equal(result.recoveredAgentResponses, 1);
  assert.equal(result.recoveredTurns, 1);
  assert.equal(trigger.scheduledStatus, 'pending');
  assert.equal(trigger.scheduledAt, 2000);
  assert.equal(trigger.hidden, true);
  assert.equal(trigger.targetAgentID, 'agent_1');
  assert.ok(runtime.scheduledFrames.entries.has('msg_wake'), 'the hidden scheduled wake is queued for dispatch');
});
