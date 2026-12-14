'use strict';

// Negative controls for the exec-completion wake delivery defect (owner report,
// session aaa31337 / local reproduction). Three independent legs:
//
// 1. dispatch() awaited frameRouter.flush() with the DEFAULT background:true,
//    which joins every session's agent turns. While any agent turn runs the
//    queue's global _processing latch stays held, so every due wake behind it
//    starves. Fix contract: the wake commit must route with a FOREGROUND flush
//    (background:false) — the commit settles, the agent turn then runs on the
//    session chain on its own.
// 2. Behavioral proof of the same: a router whose flush only settles for
//    background:false (exactly what _isFlushReady does while a background
//    task/session chain is open) must still let a due wake reach 'fired'.
// 3. Boot resilience: ScheduledFrameQueue.start() swallowed load() errors and
//    armed with an EMPTY entries map, and never retried. One corrupt read at
//    boot (e.g. the pg_toast XX001 'invalid page in block 67878' failure this
//    box actually saw) permanently erased every persisted timer — including
//    frames stuck 'firing' — while recoverPendingWakes skips records with a
//    wakeFrameID. Fix contract: a failed load is retried by the worker until it
//    succeeds, and persisted frames (pending AND firing) reload.
//
// These specs are EXPECTED RED at 41eccc41 (pre-fix) and green after the fix.

import assert from 'node:assert/strict';
import test from 'node:test';

import { FrameRuntime } from '../../../src/core/runtime/frame-runtime.mjs';

function createFrameStore() {
  let sessions = new Map();
  let framesBySession = new Map();

  let bucketFor = (sessionID) => {
    if (!framesBySession.has(sessionID))
      framesBySession.set(sessionID, new Map());

    return framesBySession.get(sessionID);
  };

  return {
    frames(sessionID) {
      return Array.from(bucketFor(sessionID).values());
    },
    async saveSession(session) {
      sessions.set(session.id, clone(session));
    },
    async saveSessionManifest(session) {
      sessions.set(session.id, clone(session));
    },
    async loadSession(sessionID) {
      let session = sessions.get(sessionID);
      return session ? clone(session) : null;
    },
    async listSessions() {
      return Array.from(sessions.values()).map(clone);
    },
    async listFrames(sessionID) {
      return Array.from(bucketFor(sessionID).values()).map(clone);
    },
    async listScheduledFrames() {
      return [];
    },
    async flush() {},
    async ensureIndexConfigs() {},
    connect(frameEngine, options = {}) {
      let sessionID = options.sessionID;
      let handler = ({ frames }) => {
        let bucket = bucketFor(sessionID);
        for (let frame of frames || [])
          bucket.set(frame.id, clone(frame));
      };
      frameEngine.on('commit', handler);

      return () => frameEngine.off('commit', handler);
    },
  };
}

function createRuntime(store, options = {}) {
  let index = 0;
  return new FrameRuntime({
    frameStore: store,
    frameRouter: options.frameRouter || null,
    sessionRuntimeLimit: options.sessionRuntimeLimit ?? 2,
    scheduledFrameWorkerIntervalMS: options.scheduledFrameWorkerIntervalMS,
    clock: () => 1000 + index,
    idGenerator: () => `id_${++index}`,
    logger: quietLogger(),
  });
}

function quietLogger() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

async function seedWake(runtime, session) {
  let entry = await runtime.ensureSessionEntry(session.id);
  entry.frameEngine.merge([{
    id: 'wake_1',
    type: 'UserMessage',
    sessionID: session.id,
    authorType: 'system',
    authorID: 'internal:process-manager',
    targetAgentID: 'agent_1',
    scheduledAt: 1,
    scheduledStatus: 'pending',
    hidden: true,
    continuation: { kind: 'exec-wake-on-completion', processID: 'PROC1' },
    content: { text: 'process done' },
  }], { authorType: 'system', authorID: 'test' });
  await runtime.frameStore.flush();
  assert.equal(runtime.scheduledFrames.entries.has('wake_1'), true, 'the pending wake must be tracked');
}

test('dispatch routes the wake commit with a foreground flush (background:false)', async () => {
  let store = createFrameStore();
  let flushCalls = [];
  let router = {
    connectTo() { return () => {}; },
    enqueue() {},
    flush(options) {
      flushCalls.push(options ?? null);
      return Promise.resolve();
    },
  };
  let runtime = createRuntime(store, { frameRouter: router });
  let session = await runtime.createSession({ title: 'Foreground flush' });
  await seedWake(runtime, session);

  let processed = await runtime.processScheduledFrames();

  assert.equal(processed.length, 1, 'the due wake must dispatch');
  let call = flushCalls.find((options) => options && typeof options === 'object');
  assert.ok(call, 'dispatch must call frameRouter.flush with an options object');
  assert.equal(call.background, false,
    'the wake commit must flush in the foreground; background:true joins every session\'s agent turns and starves the queue latch');
  let stored = store.frames(session.id).find((frame) => frame.id === 'wake_1');
  assert.equal(stored?.scheduledStatus, 'fired');
});

test('a due wake still reaches fired when only a foreground flush can settle (an agent turn is running)', async () => {
  let store = createFrameStore();
  // Production-shaped router: _isFlushReady does not settle while background
  // tasks or session chains are open — i.e. while ANY agent turn runs.
  let router = {
    enqueued: [],
    connectTo() { return () => {}; },
    enqueue(frameEngine, commit, session) {
      this.enqueued.push({ frameEngine, commit, session });
    },
    flush(options) {
      if (options?.background === false)
        return Promise.resolve();

      return new Promise(() => {}); // background flush hangs for the whole turn
    },
  };
  let runtime = createRuntime(store, { frameRouter: router });
  let session = await runtime.createSession({ title: 'Starvation' });
  await seedWake(runtime, session);

  let processing = runtime.processScheduledFrames();
  let result = await Promise.race([
    processing.then((fired) => ({ timedOut: false, fired })),
    new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), 500)),
  ]);

  assert.equal(result.timedOut, false,
    'dispatch must not wait on a background flush: the due wake never fired while an agent turn held the router open');
  assert.equal(result.fired.length, 1, 'the due wake must dispatch in this tick');
  let stored = store.frames(session.id).find((frame) => frame.id === 'wake_1');
  assert.equal(stored?.scheduledStatus, 'fired',
    'the wake status must reach the store, otherwise it stays pending/firing forever');
});

test('a failed boot load is retried so persisted timers (pending and firing) reload', async () => {
  let store = createFrameStore();
  // The real failure this box saw: one corrupt toast page kills the read.
  let attempts = 0;
  store.listScheduledFrames = async () => {
    attempts++;
    if (attempts === 1)
      throw new Error('invalid page in block 67878 of relation "base/17630/18175"');

    return [{
      id: 'wake_boot',
      type: 'UserMessage',
      sessionID: 'ses_boot',
      authorType: 'system',
      authorID: 'internal:process-manager',
      targetAgentID: 'agent_1',
      scheduledAt: 1,
      scheduledStatus: 'firing', // a dispatch that died mid-flight must recover
      hidden: true,
      continuation: { kind: 'exec-wake-on-completion', processID: 'PROC2' },
      content: { text: 'stuck' },
    }];
  };

  let runtime = createRuntime(store, { scheduledFrameWorkerIntervalMS: 25 });
  await runtime.startScheduledFrameWorker();

  let deadline = Date.now() + 1500;
  while (!runtime.scheduledFrames.entries.has('wake_boot') && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 25));

  runtime.stopScheduledFrameWorker();

  assert.ok(attempts >= 2, `load must be retried after a failure (attempts=${attempts})`);
  assert.equal(runtime.scheduledFrames.entries.has('wake_boot'), true,
    'a transient boot load failure must not permanently erase persisted timers');
  let persisted = runtime.scheduledFrames.entries.get('wake_boot');
  assert.equal(persisted.frame.scheduledStatus, 'firing',
    'a frame stuck firing must reload so the worker can recover it');
});
