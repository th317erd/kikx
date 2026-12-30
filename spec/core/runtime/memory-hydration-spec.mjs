'use strict';

// Owner memory contract (2026-12-27): a live session runtime keeps ONLY the
// latest boundary compaction frame plus the frames following it. Pre-boundary
// history (including tool call args/result payloads) is removed from memory
// once the compaction boundary becomes active; durable rows remain.

import assert from 'node:assert/strict';
import test from 'node:test';

import { FrameEngine } from '../../../src/core/frames/index.mjs';
import { FrameStore } from '../../../src/core/aeordb/frame-store.mjs';
import { FrameRuntime } from '../../../src/core/runtime/frame-runtime.mjs';

function createClient() {
  let files = new Map();
  return {
    files,
    async putFile(path, body) {
      files.set(path, JSON.parse(JSON.stringify(body)));
      return { path };
    },
    async getFile(path) {
      if (!files.has(path))
        throw Object.assign(new Error(`Not found: ${path}`), { status: 404 });
      return JSON.parse(JSON.stringify(files.get(path)));
    },
    async fetchFiles(paths) {
      let output = {};
      for (let path of paths) {
        if (!files.has(path))
          throw Object.assign(new Error(`Not found: ${path}`), { status: 404 });
        output[path] = { path, content: JSON.stringify(files.get(path)) };
      }
      return output;
    },
    async listDirectory(path, options = {}) {
      let prefix = `${String(path).replace(/\/+$/g, '')}/`;
      let items = [ ...files.keys() ]
        .filter((filePath) => filePath.startsWith(prefix))
        .filter((filePath) => {
          if (options.glob === '**/frames/*.json')
            return filePath.includes('/frames/') && filePath.endsWith('.json');
          if (options.glob === '**/frames/*-CompactionFrame-*.json')
            return filePath.includes('/frames/') && filePath.includes('-CompactionFrame-');
          if (options.glob === '**/session.json')
            return filePath.endsWith('/session.json');
          return true;
        })
        .filter((filePath) => {
          if (!options.minBasename)
            return true;
          let name = filePath.split('/').pop() || '';
          return name >= options.minBasename;
        })
        .map((filePath) => ({ path: filePath }));
      let nameOf = (item) => item.path.split('/').pop() || '';
      items.sort((left, right) => {
        let a = nameOf(left);
        let b = nameOf(right);
        return options.descending ? b.localeCompare(a) : a.localeCompare(b);
      });
      let total = items.length;
      let offset = options.offset || 0;
      let limit = options.limit || items.length;
      let page = items.slice(offset, offset + limit);
      return {
        items: page,
        ...(options.includeTotal === false ? {} : { total }),
      };
    },
    async listSessions() { return []; },
    async listScheduledFrames() { return []; },
    async flush() {},
    async ensureIndexConfigs() {},
    connect() { return () => {}; },
  };
}

function frame(order, id, type = 'UserMessage', extra = {}) {
  return {
    id,
    type,
    sessionID: 'ses_1',
    interactionID: 'int_1',
    authorType: type === 'UserMessage' ? 'user' : 'system',
    authorID: type === 'UserMessage' ? 'user_1' : 'internal:test',
    order,
    timestamp: order,
    createdAt: order,
    updatedAt: order,
    hidden: false,
    deleted: false,
    content: { text: `${type} ${id}` },
    ...extra,
  };
}

function compactionFrame(order, id, boundaryOrder, status = 'complete') {
  return frame(order, id, 'CompactionFrame', {
    content: { status, summary: 'memory', boundaryOrder },
    compaction: { boundaryOrder, frameIDs: [] },
  });
}

function seedBoundarySession(client) {
  let sessionsPath = '/kikx/sessions/ses_1/session.json';
  client.files.set(sessionsPath, {
    id: 'ses_1',
    title: 'Memory',
    messageCount: 99,
    participantAgentIDs: [ 'agent_1' ],
    updatedAt: 1,
  });
  let interaction = '/kikx/sessions/ses_1/interactions/int_1/frames';
  for (let order = 1; order <= 10; order++) {
    let id = `old_${order}`;
    let type = order === 2 ? 'ShellToolFrame' : 'UserMessage';
    let content = order === 2
      ? { toolName: 'exec', phase: 'call', toolCallID: 'call_1', input: { command: 'x'.repeat(4000) }, preview: 'y'.repeat(8000) }
      : { text: `old message ${order}` };
    client.files.set(
      `${interaction}/${String(order).padStart(16, '0')}-${type}-${id}.json`,
      { ...frame(order, id, type), content },
    );
  }
  // An older boundary must not win over the newer one.
  let oldCompaction = compactionFrame(4, 'compact_old', 3);
  client.files.set(
    `${interaction}/${String(4).padStart(16, '0')}-CompactionFrame-compact_old.json`,
    oldCompaction,
  );
  let latestCompaction = compactionFrame(11, 'compact_latest', 10);
  client.files.set(
    `${interaction}/${String(11).padStart(16, '0')}-CompactionFrame-compact_latest.json`,
    latestCompaction,
  );
  for (let order = 12; order <= 15; order++) {
    let id = `new_${order}`;
    client.files.set(
      `${interaction}/${String(order).padStart(16, '0')}-UserMessage-${id}.json`,
      frame(order, id),
    );
  }
  return { oldCompaction, latestCompaction };
}

test('FrameStore.listRuntimeFrames loads only the latest compaction frame and following frames', async () => {
  let client = createClient();
  seedBoundarySession(client);
  let store = new FrameStore({ aeordb: client, rootPath: '/kikx' });

  let result = await store.listRuntimeFrames('ses_1', { limit: 1000 });
  assert.equal(result.bounded, true);
  assert.equal(result.boundaryFrameID, 'compact_latest');
  assert.deepEqual(result.frames.map((item) => item.id), [
    'compact_latest',
    'new_12',
    'new_13',
    'new_14',
    'new_15',
  ]);
  assert.equal(result.frames.some((item) => item.id.startsWith('old_')), false,
    'pre-boundary tool args/results and messages are not hydrated');
});

test('FrameEngine.pruneToLatestCompactionBoundary drops pre-boundary frames and their history', () => {
  let engine = new FrameEngine({ clock: () => 1000, idGenerator: () => 'commit' });
  let frames = [];
  for (let order = 1; order <= 10; order++) {
    let type = order === 2 ? 'ShellToolFrame' : 'UserMessage';
    let content = order === 2
      ? { toolName: 'exec', phase: 'result', toolCallID: 'call_1', input: { command: 'x'.repeat(4000) }, preview: 'y'.repeat(8000) }
      : { text: `old ${order}` };
    frames.push({ ...frame(order, order === 2 ? 'old_tool' : `old_${order}`, type), content });
  }
  frames.push(compactionFrame(11, 'compact_latest', 10));
  for (let order = 12; order <= 15; order++)
    frames.push(frame(order, `new_${order}`));

  engine.hydrate(frames);
  engine.merge([{ ...frames.find((item) => item.id === 'new_12'), updatedAt: 120 }], { authorType: 'system', authorID: 'test' });
  let removed = engine.pruneToLatestCompactionBoundary();
  assert.equal(removed, 10);
  assert.deepEqual(engine.toArray().map((item) => item.id), [
    'compact_latest',
    'new_12',
    'new_13',
    'new_14',
    'new_15',
  ]);
  assert.equal(engine.get('old_tool'), undefined, 'finished tool args/results leave memory at the boundary');
  assert.equal(engine.getVersionHistory('old_tool').length, 0);
  assert.equal(engine.getLatestCommit()?.order > 0, true, 'the commit watermark survives pruning');
});

test('FrameRuntime hydrates a compaction window and never lowers the manifest messageCount from it', async () => {
  let client = createClient();
  seedBoundarySession(client);
  let store = new FrameStore({ aeordb: client, rootPath: '/kikx' });
  let runtime = new FrameRuntime({
    frameStore: store,
    clock: () => 5000,
    idGenerator: (() => { let n = 0; return () => `id_${++n}`; })(),
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });

  let entry = await runtime.ensureSessionEntry('ses_1');
  assert.equal(entry.framesHydrationMode, 'compaction-window');
  assert.deepEqual(entry.frameEngine.toArray().map((item) => item.id), [
    'compact_latest',
    'new_12',
    'new_13',
    'new_14',
    'new_15',
  ]);
  assert.equal(entry.session.messageCount, 99, 'a partial compaction window must not lower the manifest count');
  await store.flush();
});

test('FrameStore.listLatestFrames uses a descending page query without a count probe or OFFSET', async () => {
  let calls = [];
  let client = {
    async listDirectory(path, options = {}) {
      calls.push({ path, options });
      return {
        items: [
          { path: '/kikx/sessions/s1/interactions/i/frames/0000000000000003-UserMessage-f3.json' },
          { path: '/kikx/sessions/s1/interactions/i/frames/0000000000000002-UserMessage-f2.json' },
        ],
      };
    },
    async fetchFiles(paths) {
      let output = {};
      for (let path of paths) {
        let order = Number(path.split('/').pop().slice(0, 16));
        output[path] = { path, content: JSON.stringify(frame(order, `f${order}`)) };
      }
      return output;
    },
  };
  let store = new FrameStore({ aeordb: client, rootPath: '/kikx' });
  let frames = await store.listLatestFrames('s1', { limit: 2 });
  assert.deepEqual(frames.map((item) => item.id), [ 'f2', 'f3' ]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.descending, true);
  assert.equal(calls[0].options.includeTotal, false);
  assert.equal(calls[0].options.offset, 0);
});

test('FrameStore.saveCommit writes frames, commit and refs in one batch when supported', async () => {
  let calls = [];
  let files = new Map();
  let aeordb = {
    calls,
    async batch(operations) {
      calls.push({ method: 'batch', operations });
      return { applied: operations.length };
    },
    async putFile(path, body) {
      calls.push({ method: 'putFile', path, body });
      files.set(path, body);
    },
  };
  let store = new FrameStore({ aeordb, rootPath: '/kikx' });
  let engine = new FrameEngine({ clock: () => 1000, idGenerator: () => 'commit_1' });
  engine.merge([ frame(1, 'f1') ], { authorType: 'user', authorID: 'user_1' });
  await store.saveCommit('s1', engine.getLatestCommit(), engine.toArray(), engine);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'batch');
  assert.equal(calls[0].operations.length, 3, 'frame + commit + heads/main ref');
  assert.deepEqual(calls[0].operations.map((op) => op.type), [ 'put', 'put', 'put' ]);
  assert.equal(calls[0].operations.some((op) => op.path.endsWith('/refs/heads%2Fmain.json')), true);
});

test('completed frames and finished tool frames flush heavy payloads from memory', async () => {
  let { stripFrameMemoryPayload } = await import('../../../src/core/frames/frame-memory.mjs');
  let { FrameEngine: Engine } = await import('../../../src/core/frames/index.mjs');

  let completed = {
    ...frame(20, 'agent_done', 'AgentMessage'),
    hidden: false,
    content: {
      status: 'complete',
      text: 'done',
      thinking: { text: 'x'.repeat(1000), status: 'complete' },
      toolResults: [ { toolName: 'exec', result: { output: 'y'.repeat(1000) } } ],
    },
  };
  let stripped = stripFrameMemoryPayload(completed);
  assert.equal('thinking' in stripped.content, false);
  assert.equal('toolResults' in stripped.content, false);
  assert.equal(stripped.content.text, 'done');

  let streaming = {
    ...frame(21, 'agent_live', 'AgentMessage'),
    hidden: false,
    content: { status: 'streaming', text: 'partial', thinking: { text: 'thinking', status: 'streaming' }, toolResults: [] },
  };
  let live = stripFrameMemoryPayload(streaming);
  assert.ok(live.content.thinking, 'a live streaming response keeps its thinking text for recovery');
  assert.equal('toolResults' in live.content, false);

  let finishedTool = {
    ...frame(22, 'tool_done', 'ShellToolFrame'),
    content: { toolName: 'exec', phase: 'result', status: 'success', toolCallID: 'c1', input: { command: 'x'.repeat(4000) }, preview: 'y'.repeat(8000), toolOutputID: 'OUT1' },
    finishedProcessingAt: 22,
  };
  let slimTool = stripFrameMemoryPayload(finishedTool);
  assert.equal('input' in slimTool.content, false);
  assert.equal('preview' in slimTool.content, false);
  assert.equal(slimTool.content.toolOutputID, 'OUT1');

  let runningTool = {
    ...frame(23, 'tool_running', 'ShellToolFrame'),
    content: { toolName: 'exec', phase: 'call', status: 'running', toolCallID: 'c2', input: { command: 'long-running' } },
  };
  assert.deepEqual(stripFrameMemoryPayload(runningTool).content.input, { command: 'long-running' },
    'an unfinished tool call keeps its input so boot recovery can reissue it');

  let engine = new Engine({ clock: () => 1000, idGenerator: () => 'commit_1' });
  engine.merge([ completed ], { authorType: 'agent', authorID: 'agent_1' });
  assert.ok(engine.get('agent_done').content.thinking, 'the pre-flush in-memory frame still carries its payload');
  engine.flushFrameMemoryPayloads([ 'agent_done' ]);
  assert.equal('thinking' in engine.get('agent_done').content, false);
  assert.equal('thinking' in engine.getVersionHistory('agent_done')[0].content, false);
});

test('dev-watch polls at the owner-approved five-second interval', async () => {
  let { WATCH_POLL_INTERVAL_MS } = await import('../../../scripts/dev-watch.mjs');
  assert.equal(WATCH_POLL_INTERVAL_MS, 5000);
});
