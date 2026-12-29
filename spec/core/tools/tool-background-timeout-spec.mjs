'use strict';

// Owner ruling (2026-12-27): every potentially long-running tool behaves like
// ShellTool — after the foreground grace window it returns immediately with a
// "still running in the background" result, then records the real result and
// wakes the agent when it finishes. Exec/exec-script opt out because they
// already own the process-manager grace/async path.

import assert from 'node:assert/strict';
import test from 'node:test';

import { ToolExecutionService } from '../../../src/core/tools/tool-execution-service.mjs';
import { DatabaseSearchTool } from '../../../src/core/tools/database-tools.mjs';
import { scheduleToolBackgroundWake } from '../../../src/core/tools/tool-background.mjs';

function createFrameEngine() {
  let frames = new Map();
  let nextID = 0;
  let order = 0;
  return {
    idGenerator: () => `frame_${++nextID}`,
    get: (id) => frames.get(id) || null,
    frames: () => [ ...frames.values() ],
    toArray: () => [ ...frames.values() ],
    merge(inputs = []) {
      return inputs.map((input) => {
        let existing = input?.id ? frames.get(input.id) : null;
        let next = {
          ...(existing || {}),
          ...input,
          id: input.id || existing?.id || `frame_${++nextID}`,
          order: input.order ?? existing?.order ?? ++order,
          content: {
            ...(existing?.content || {}),
            ...(input.content || {}),
          },
        };
        frames.set(next.id, next);
        return next;
      });
    },
  };
}

function createStore() {
  return {
    async storeToolOutput({ toolName, result }) {
      return {
        id: 'OUT_BG',
        toolName,
        result,
        sizeBytes: 16,
        metadata: { id: 'OUT_BG', contentPreview: JSON.stringify(result), resultType: 'object', format: 'json' },
        paths: {},
      };
    },
    createAgentResult(stored) {
      return {
        type: 'ToolOutput',
        toolName: stored.toolName,
        toolOutputID: stored.id,
        stored: true,
        inline: true,
        sizeBytes: stored.sizeBytes,
        result: stored.result,
      };
    },
  };
}

function createHarness() {
  let frameEngine = createFrameEngine();
  let flushCount = 0;
  let processCalls = 0;
  let wakeID = 0;
  let tracked = [];
  let frameRuntime = {
    frameStore: { async flush() { flushCount++; } },
    scheduledFrames: { trackFrames(frames) { tracked.push(...frames); } },
    async processScheduledFrames() { processCalls++; },
    idGenerator: () => `wake_${++wakeID}`,
    clock: () => 123456,
    async ensureSessionEntry(sessionID) {
      return { session: { id: sessionID }, frameEngine };
    },
  };
  let context = {
    agent: { id: 'agent_1', name: 'Agent One' },
    session: { id: 'ses_1' },
    frame: { id: 'frm_trigger', sessionID: 'ses_1', interactionID: 'int_1', continuationDepth: 0 },
    responseFrameID: 'resp_1',
    frameEngine,
    services: { frameRuntime, clock: () => 999 },
  };
  return {
    context,
    frameEngine,
    get flushCount() { return flushCount; },
    get processCalls() { return processCalls; },
    get tracked() { return tracked; },
  };
}

async function waitFor(predicate, timeoutMs = 1000) {
  let started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs)
      throw new Error('timed out waiting for background tool completion');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('a tool exceeding the foreground timeout returns a pending background result, then records result and wakes the agent', async () => {
  let harness = createHarness();
  let release;
  let gate = new Promise((resolve) => { release = resolve; });
  class SlowTool {
    static frameType = 'SlowToolFrame';
    async execute() { return await gate; }
  }

  let service = new ToolExecutionService({ toolOutputStore: createStore(), backgroundTimeoutMs: 20 });
  let pending = await service.executeTool({
    toolName: 'slow-tool',
    ToolClass: SlowTool,
    input: { query: 'x' },
    context: harness.context,
  });

  assert.equal(pending.type, 'ToolBackground');
  assert.equal(pending.background, true);
  assert.equal(pending.pending, true);
  assert.equal(pending.toolName, 'slow-tool');
  assert.match(pending.message, /still running in the background/i);
  assert.match(pending.message, /notified when the tool completes/i);
  let call = harness.frameEngine.frames().find((frame) => frame.content?.phase === 'call');
  assert.ok(call, 'the call frame is recorded');
  assert.equal(call.content.status, 'running');
  assert.ok(call.startedProcessingAt != null);
  assert.equal(call.finishedProcessingAt ?? null, null);
  assert.equal(harness.frameEngine.frames().some((frame) => frame.content?.phase === 'result'), false,
    'the result frame waits for the real completion');

  release({ answer: 'background result' });
  await waitFor(() => harness.frameEngine.frames().some((frame) => frame.content?.phase === 'result'));

  let result = harness.frameEngine.frames().find((frame) => frame.content?.phase === 'result');
  assert.equal(result.content.status, 'success');
  assert.equal(result.content.toolOutputID, 'OUT_BG');
  let finishedCall = harness.frameEngine.frames().find((frame) => frame.content?.phase === 'call');
  assert.ok(finishedCall.finishedProcessingAt != null, 'the call frame is finished when the background work lands');

  let wake = harness.frameEngine.frames().find((frame) => frame.type === 'UserMessage' && frame.authorID === 'internal:tool-background');
  assert.ok(wake, 'a completion wake frame is scheduled');
  assert.equal(wake.hidden, true);
  assert.equal(wake.targetAgentID, 'agent_1');
  assert.equal(wake.scheduledStatus, 'pending');
  assert.match(wake.content.text, /Background tool "slow-tool" completed/);
  assert.match(wake.content.text, /background result/);
  assert.equal(wake.continuation.kind, 'tool-background-completion');
  assert.equal(harness.tracked.length, 1);
  assert.equal(harness.processCalls, 1);
});

test('a backgrounded tool failure records an error result and wakes the agent with the error', async () => {
  let harness = createHarness();
  let reject;
  let gate = new Promise((_resolve, rejectPromise) => { reject = rejectPromise; });
  class FailingSlowTool {
    static frameType = 'FailingSlowToolFrame';
    async execute() { return await gate; }
  }

  let service = new ToolExecutionService({ toolOutputStore: createStore(), backgroundTimeoutMs: 15 });
  let pending = await service.executeTool({
    toolName: 'failing-slow-tool',
    ToolClass: FailingSlowTool,
    input: {},
    context: harness.context,
  });
  assert.equal(pending.background, true);

  reject(new Error('background boom'));
  await waitFor(() => harness.frameEngine.frames().some((frame) => frame.content?.phase === 'result'));

  let result = harness.frameEngine.frames().find((frame) => frame.content?.phase === 'result');
  assert.equal(result.content.status, 'error');
  assert.match(result.content.message, /background boom/);
  let wake = harness.frameEngine.frames().find((frame) => frame.type === 'UserMessage' && frame.authorID === 'internal:tool-background');
  assert.ok(wake);
  assert.match(wake.content.text, /failed: background boom/);
});

test('a tool that completes inside the foreground timeout keeps the normal inline result path', async () => {
  let harness = createHarness();
  class FastTool {
    static frameType = 'FastToolFrame';
    async execute() { return { answer: 'quick' }; }
  }

  let service = new ToolExecutionService({ toolOutputStore: createStore(), backgroundTimeoutMs: 500 });
  let result = await service.executeTool({
    toolName: 'fast-tool',
    ToolClass: FastTool,
    input: {},
    context: harness.context,
  });

  assert.equal(result.type, 'ToolOutput');
  assert.equal(result.toolOutputID, 'OUT_BG');
  assert.equal(harness.processCalls, 0, 'no background wake for a fast tool');
  let resultFrame = harness.frameEngine.frames().find((frame) => frame.content?.phase === 'result');
  assert.equal(resultFrame.content.status, 'success');
});

test('a tool that manages its own async path is not backgrounded by the generic timeout', async () => {
  let harness = createHarness();
  let release;
  let gate = new Promise((resolve) => { release = resolve; });
  class ManagedAsyncTool {
    static frameType = 'ManagedAsyncToolFrame';
    static managesOwnAsync = true;
    async execute() { return await gate; }
  }

  let service = new ToolExecutionService({ toolOutputStore: createStore(), backgroundTimeoutMs: 10 });
  let pending = service.executeTool({
    toolName: 'managed-tool',
    ToolClass: ManagedAsyncTool,
    input: {},
    context: harness.context,
  });
  let state = await Promise.race([
    pending.then(() => 'settled'),
    new Promise((resolve) => setTimeout(() => resolve('waiting'), 45)),
  ]);
  assert.equal(state, 'waiting', 'managesOwnAsync tools wait for their own process-manager grace/result');
  release({ answer: 'managed' });
  let result = await pending;
  assert.equal(result.toolOutputID, 'OUT_BG');
  assert.equal(harness.processCalls, 0);
});

test('a skipped background wake warns with a named reason when runtime or identity is missing', async () => {
  let warnings = [];
  let logger = { warn(message) { warnings.push(message); } };
  let wakeCalls = 0;
  let frameRuntime = {
    async ensureSessionEntry() {
      wakeCalls++;
      return { session: { id: 'ses_1' }, frameEngine: { merge: (frames) => frames } };
    },
    idGenerator: () => 'wake_1',
    clock: () => 1,
  };

  assert.equal(await scheduleToolBackgroundWake({
    toolName: 'slow-tool',
    context: {},
    logger,
  }), null);
  assert.equal(await scheduleToolBackgroundWake({
    toolName: 'slow-tool',
    context: { frameRuntime, session: { id: 'ses_1' } },
    logger,
  }), null);
  assert.equal(await scheduleToolBackgroundWake({
    toolName: 'slow-tool',
    context: { frameRuntime, agent: { id: 'agent_1' } },
    logger,
  }), null);
  assert.equal(await scheduleToolBackgroundWake({
    toolName: 'slow-tool',
    context: { frameRuntime },
    logger,
  }), null);

  assert.equal(wakeCalls, 0, 'no session entry is requested without identity');
  assert.equal(warnings.length, 4);
  assert.match(warnings[0], /slow-tool/);
  assert.match(warnings[0], /no-frame-runtime/);
  assert.match(warnings[1], /no-agent-or-session/);
  assert.match(warnings[1], /sessionID=ses_1/);
  assert.match(warnings[1], /agentID=none/);
  assert.match(warnings[2], /no-agent-or-session/);
  assert.match(warnings[2], /sessionID=none/);
  assert.match(warnings[2], /agentID=agent_1/);
  assert.match(warnings[3], /no-agent-or-session/);
});

test('a background wake skipped for a session entry without a frame engine warns', async () => {
  let warnings = [];
  let logger = { warn(message) { warnings.push(message); } };
  let frameRuntime = {
    async ensureSessionEntry() {
      return { session: { id: 'ses_1' }, frameEngine: null };
    },
  };

  let result = await scheduleToolBackgroundWake({
    toolName: 'slow-tool',
    context: {
      frameRuntime,
      agent: { id: 'agent_1' },
      session: { id: 'ses_1' },
      frame: { id: 'frm_1', sessionID: 'ses_1' },
    },
    logger,
  });

  assert.equal(result, null);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /slow-tool/);
  assert.match(warnings[0], /no-session-entry/);
  assert.match(warnings[0], /sessionID=ses_1/);
});

test('a chain-limit wake skip keeps its warning and reason', async () => {
  let warnings = [];
  let logger = { warn(message) { warnings.push(message); } };
  let frameRuntime = {
    async ensureSessionEntry() {
      throw new Error('should not request a session entry past the chain limit');
    },
  };

  let result = await scheduleToolBackgroundWake({
    toolName: 'slow-tool',
    context: {
      frameRuntime,
      agent: { id: 'agent_1' },
      session: { id: 'ses_1' },
      frame: { id: 'frm_1', sessionID: 'ses_1', continuationDepth: 64 },
    },
    logger,
  });

  assert.equal(result, null);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /slow-tool/);
  assert.match(warnings[0], /chain-limit/);
});

test('a valid background wake schedules without warnings', async () => {
  let warnings = [];
  let merged = [];
  let frameRuntime = {
    async ensureSessionEntry() {
      return {
        session: { id: 'ses_1' },
        frameEngine: {
          merge(frames) {
            merged.push(...frames);
            return frames;
          },
        },
      };
    },
    idGenerator: () => 'wake_1',
    clock: () => 123,
    frameStore: { async flush() {} },
    scheduledFrames: { trackFrames() {} },
    async processScheduledFrames() {},
  };

  let wake = await scheduleToolBackgroundWake({
    toolName: 'slow-tool',
    context: {
      frameRuntime,
      agent: { id: 'agent_1' },
      session: { id: 'ses_1' },
      frame: { id: 'frm_1', sessionID: 'ses_1' },
    },
    storedOutput: { metadata: { id: 'OUT_1' } },
    agentResult: { result: 'done' },
    logger: { warn(message) { warnings.push(message); } },
  });

  assert.ok(wake);
  assert.equal(wake.id, 'wake_1');
  assert.equal(merged.length, 1);
  assert.equal(warnings.length, 0);
});

test('DatabaseSearchTool returns pagination fields by default and supports offset pages', async () => {
  let calls = [];
  let aeordb = {
    async searchFiles(search) {
      calls.push(search);
      return {
        results: [ { path: '/kikx/doc.json', content_hash: 'h1', matches: [] } ],
        total_count: 50,
        has_more: true,
      };
    },
  };
  let tool = new DatabaseSearchTool({ services: { aeordb } });
  let result = await tool.execute({ query: 'needle' });

  assert.equal(calls[0].limit, 20, 'default page size is 20');
  assert.equal(calls[0].offset, 0, 'default offset is 0');
  assert.equal(result.limit, 20);
  assert.equal(result.offset, 0);
  assert.equal(result.has_more, true);
  assert.equal(result.next_offset, 1);
  assert.match(result.pagination, /one page at a time/);

  await tool.execute({ query: 'needle', limit: 10, offset: 20 });
  assert.equal(calls[1].limit, 10);
  assert.equal(calls[1].offset, 20);
});
