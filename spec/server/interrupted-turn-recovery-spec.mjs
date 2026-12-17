'use strict';

// Vision condition 5: "work survives interruption" — served proof across a real
// process and a real database file.
//
// The unit spec (spec/core/frame-runtime-spec.mjs) proves the recovery
// PREDICATES in isolation: call recoverStaleRuntimeFrames() on a runtime you
// built yourself, in one process. That cannot answer the question the Vision
// actually asks, which is narrower and harder:
//
//   a *new process* opening the durable store of an *old process* that died
//   mid-turn must find the unfinished turn and stop it out loud.
//
// So this spec separates the phases physically:
//
//   phase 1 (writer)  FrameStore over a real SQLiteConnection file. Writes the
//                     frame set a kill leaves behind: an owner turn whose agent
//                     response is still hidden + status:'streaming'. Then closes
//                     the connection. No recovery code runs in this process.
//
//   phase 2 (reader)  A *different* process (child_process.spawn, not a second
//                     runtime in this one) opens the same file through the real
//                     createServer(), which runs the shipped boot-recovery block
//                     at src/server/create-server.mjs:618-632, and answers
//                     GET /api/v1/sessions/:id/frames over HTTP.
//
// The assertions read what a user could see: the frames JSON the route serves.
//
// Why the visibility assertion is the discriminating one: an in-flight response
// is stored hidden:true, and the frames window excludes hidden frames. So before
// a boot the interrupted turn is INVISIBLE — the person sees a question and no
// answer, with nothing saying anything went wrong. That is the lossy
// interruption the Vision forbids. Recovery's job is to make it visible and name
// the interruption, and only then does the route carry it.
//
// Why the split matters as evidence: phase 2 cannot have inherited phase 1's
// memory. Anything it reports about the turn it read from the file and
// re-derived at boot. That is the difference between "the predicate returns
// true" and "the work survived the process".

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { SQLiteConnection } from '../../src/core/database/sqlite-connection.mjs';
import { FrameStore } from '../../src/core/aeordb/frame-store.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SESSION_ID = 'ses_interrupted';
const RECOVERY_NEUTRAL_CAUSE = 'Interrupted by system';
const ORIGINAL_TEXT = 'Partial answer that the server never finished writing';

// The trigger the agent was working from. Deliberately NOT hidden: recovery
// re-arms it (scheduledStatus:'pending') so the scheduled-frame queue can
// re-dispatch the turn on boot. A hidden trigger is skipped by
// frame-runtime-frames.mjs:146, which would make the resume half a silent no-op.
function ownerTrigger(id) {
  return {
    id,
    type: 'UserMessage',
    sessionID: SESSION_ID,
    interactionID: 'int_trigger',
    parentID: null,
    authorType: 'user',
    authorID: 'user_owner',
    authorDisplayName: 'Owner',
    hidden: false,
    deleted: false,
    createdAt: 1,
    updatedAt: 1,
    content: { text: 'Please summarise the docs directory.' },
  };
}

// The crash shape: an agent response the server never finished streaming.
// Matches isStaleAgentResponseFrame() in frame-runtime-recovery.mjs — hidden,
// not deleted, status 'streaming'. `hidden` is what makes it look in-flight
// rather than a finished message the user is already reading.
function staleAgentResponse(id, parentID) {
  return {
    id,
    type: 'AgentMessage',
    sessionID: SESSION_ID,
    interactionID: 'int_trigger',
    parentID,
    authorType: 'agent',
    authorID: 'agent_worker',
    authorDisplayName: 'Kikx-Node-Eng',
    hidden: true,
    deleted: false,
    createdAt: 2,
    updatedAt: 2,
    content: { text: ORIGINAL_TEXT, status: 'streaming', thinking: { status: 'pending' } },
  };
}

// Persist through FrameStore's own path helper + shipped serializer, so the
// bytes on disk are the bytes production writes.
async function writeFrames(store, frames) {
  for (let index = 0; index < frames.length; index++)
    await store.saveFrame(SESSION_ID, { ...frames[index], order: index + 1 });
}

async function withStore(dbPath, run) {
  let connection = new SQLiteConnection({ filename: dbPath });
  await connection.connect();
  try {
    let store = new FrameStore({ aeordb: connection, rootPath: '/kikx' });
    await store.saveSession({
      id: SESSION_ID,
      title: 'Interruption probe',
      participantAgentIDs: [ 'agent_worker' ],
      coordinatorAgentID: 'agent_zav',
      messageCount: 2,
      createdAt: 1,
      updatedAt: 2,
    });
    return await run(store);
  } finally {
    // Close the writer. Whatever the reader learns, it learns from the file.
    await connection.close();
  }
}

async function writeInterruptedTurn(dbPath) {
  await withStore(dbPath, (store) => writeFrames(store, [
    ownerTrigger('frame_trigger'),
    staleAgentResponse('frame_answer', 'frame_trigger'),
  ]));
}

async function writeCompletedTurn(dbPath) {
  await withStore(dbPath, (store) => writeFrames(store, [
    ownerTrigger('frame_trigger'),
    {
      ...staleAgentResponse('frame_answer', 'frame_trigger'),
      hidden: false,
      content: { text: 'Finished answer.', status: 'complete' },
    },
  ]));
}

// Phase 2 runs in its own process so nothing can survive in memory between the
// crash and the boot. It boots the real server, reports the recovery result the
// server itself returned, serves the frames over HTTP, then exits.
const READER_SOURCE = `
import { SQLiteConnection } from ${JSON.stringify(new URL('../../src/core/database/sqlite-connection.mjs', import.meta.url).href)};
import { FrameStore } from ${JSON.stringify(new URL('../../src/core/aeordb/frame-store.mjs', import.meta.url).href)};
import { FrameRuntime } from ${JSON.stringify(new URL('../../src/core/runtime/frame-runtime.mjs', import.meta.url).href)};
import { AppContext } from ${JSON.stringify(new URL('../../src/core/app/app-context.mjs', import.meta.url).href)};
import fs from 'node:fs';
import { createServer } from ${JSON.stringify(new URL('../../src/server/create-server.mjs', import.meta.url).href)};

// NOTE: with 'node -e CODE arg', the argument lands in argv[1], not argv[2].
// Reading argv[2] here silently opened an EMPTY database, scanned zero sessions
// and reported a clean "nothing to recover" — a false verdict, not an error.
let dbPath = process.argv[process.argv.length - 1];
if (!dbPath || !dbPath.endsWith('.sqlite') || !fs.existsSync(dbPath)) {
  process.stderr.write('reader: refusing to run without a real database file: ' + JSON.stringify(dbPath));
  process.exit(3);
}

let connection = new SQLiteConnection({ filename: dbPath });
await connection.connect();

let store = new FrameStore({ aeordb: connection, rootPath: '/kikx' });
let runtime = new FrameRuntime({
  frameStore: store,
  clock: () => 5000,
  idGenerator: () => 'gen_reader_' + Math.random().toString(16).slice(2),
  logger: { info() {}, warn() {}, error() {}, debug() {} },
});

let loggerLines = [];
let logger = {
  info: (m) => loggerLines.push(String(m)),
  warn: (m, extra) => loggerLines.push(String(m) + ' ' + JSON.stringify(extra || {})),
  error: (m, extra) => loggerLines.push('ERROR ' + String(m) + ' ' + String((extra && extra.message) || '')),
  debug: () => {},
};

let server = await createServer({
  context: new AppContext({ aeordb: connection, db: connection, frameStore: store, frameRuntime: runtime }),
  logger,
  // Hermetic: no operator plugin roots. Without this, a boot in this spec would
  // discover plugins from a sibling checkout on disk, which makes the unit lane
  // depend on what happens to be sitting next to it.
  pluginPaths: [],
});

// The boot recovery promise is the thing under test. Wait for the server's own
// readiness gate instead of sleeping, so a slow boot cannot be mistaken for a
// skipped recovery.
let context = server.kikxContext;
for (let attempt = 0; attempt < 400; attempt++) {
  if (context?.get?.('startupReady') === true)
    break;
  await new Promise((resolve) => setTimeout(resolve, 25));
}

let recovery = null;
try {
  recovery = await context.require('runtimeRecoveryPromise');
} catch (error) {
  recovery = { recovered: 0, error: String((error && error.message) || error) };
}

let address = await new Promise((resolve) => {
  server.listen(0, '127.0.0.1', () => resolve(server.address()));
});
let baseURL = 'http://' + address.address + ':' + address.port;

// The default window is exactly what a browser receives.
let response = await fetch(baseURL + '/api/v1/sessions/${SESSION_ID}/frames?limit=50');
let body = await response.json();

// The durable record, for everything a person's window cannot show.
//
// This used to request '?includeHidden=1' and call the result an archive view.
// That was a false verdict: the frames route has NO such parameter (grep
// includeHidden -> client-side predicates only), so the request returned the
// SAME visible window a second time and any assertion written against it was
// measuring one list twice. It survived because the only frame it was compared
// against happened to be visible anyway.
//
// Recovery's wake frames are hidden by design and sit on NEVER_SURFACED_AUTHORS
// (src/shared/coordination-visibility.mjs), so they will never appear in a
// person's window and the route can only ever answer "no" about them. The raw
// window is the right reader for "what did recovery actually write".
let rawWindow = await store.listFrameWindow('${SESSION_ID}', { raw: true, limit: 200 });
let rawFrames = rawWindow.frames || [];

process.stdout.write(JSON.stringify({
  startupReady: context?.get?.('startupReady') === true,
  recovery,
  status: response.status,
  bodyKeys: Object.keys(body || {}),
  frames: (body && body.data && body.data.frames) || [],
  rawFrames,
  recoveryWakeFrames: rawFrames.filter((frame) => frame.authorID === 'internal:runtime-recovery').map((frame) => frame.id),
  loggerLines,
}) + '\\n');

await new Promise((resolve) => server.close(resolve));
await connection.close();
process.exit(0);
`;

function runReader(dbPath) {
  return new Promise((resolve, reject) => {
    let child = spawn(process.execPath, [ '--input-type=module', '-e', READER_SOURCE, dbPath ], {
      cwd: ROOT,
      env: { ...process.env, KIKX_PLUGIN_PATHS: '' },
      stdio: [ 'ignore', 'pipe', 'pipe' ],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      let diagnostic = `stdout:\n${stdout}\nstderr:\n${stderr}`;
      if (code !== 0) {
        reject(new Error(`reader process exited ${code}\n${diagnostic}`));
        return;
      }

      let line = stdout.trim().split('\n').filter(Boolean).pop();
      try {
        resolve(JSON.parse(line));
      } catch {
        reject(new Error(`reader process printed no JSON verdict\n${diagnostic}`));
      }
    });
  });
}

// A command that was still running when the server died. Matches
// isStaleToolCallFrame(): phase 'call', running, started but never finished, and
// no result frame carrying the same toolCallID.
function staleToolCall(id, parentID) {
  return {
    id,
    type: 'ExecToolFrame',
    sessionID: SESSION_ID,
    interactionID: 'int_tool',
    parentID,
    authorType: 'agent',
    authorID: 'agent_worker',
    authorDisplayName: 'Kikx-Node-Eng',
    hidden: false,
    deleted: false,
    createdAt: 3,
    updatedAt: 3,
    startedProcessingAt: 3,
    finishedProcessingAt: null,
    content: {
      toolCallID: 'call_1',
      phase: 'call',
      status: 'running',
      input: { command: 'touch /tmp/kikx-side-effect-marker' },
    },
  };
}

async function writeInterruptedToolCall(dbPath) {
  await withStore(dbPath, (store) => writeFrames(store, [
    ownerTrigger('frame_trigger'),
    staleToolCall('frame_tool', 'frame_trigger'),
  ]));
}

async function withScratchDatabase(run) {
  let dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kikx-interrupt-'));
  try {
    return await run(path.join(dir, 'kikx.sqlite'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('a turn interrupted mid-stream survives a real process boundary: a new process finds it and stops it out loud', async () => {
  await withScratchDatabase(async (dbPath) => {
    await writeInterruptedTurn(dbPath);

    let result = await runReader(dbPath);

    // Boot recovery first: if it never ran, everything below would be measuring
    // a plain restart and the frame assertions would be vacuous.
    assert.equal(result.startupReady, true, 'the restarted server must finish its boot');
    assert.equal(result.recovery?.recoveredAgentResponses, 1,
      'createServer boot recovery must report exactly one recovered agent response');
    assert.equal(result.recovery?.recoveredTurns, 1,
      'createServer boot recovery must report exactly one re-armed turn');
    assert.ok(result.loggerLines.some((line) => line.includes('Kikx recovered stale runtime frames')),
      'the server must announce the recovery in its own log, so an operator can see it happened');

    assert.equal(result.status, 200, 'the restarted server must serve the session it recovered');
    assert.deepEqual(result.bodyKeys, [ 'data' ],
      'the frames route answers in its documented envelope; a wrong shape here would make every frame assertion vacuous');

    // THE VISIBILITY FLIP is the discriminating assertion: the stale response
    // was stored hidden:true and the window excludes hidden frames, so before a
    // boot the user saw a question with no answer and no explanation.
    let answer = result.frames.find((frame) => frame.id === 'frame_answer');
    assert.ok(answer,
      'the recovered answer must appear in the visible frame window; while it was hidden the user could not see it at all');

    assert.equal(answer.hidden, false, 'the recovered response must be visible to the user');
    assert.notEqual(answer.content?.status, 'streaming',
      'the interrupted response must not still claim to be streaming: a dead stream that stays streaming leaves a spinner that never resolves');
    assert.equal(answer.content?.status, 'error',
      'the recovered response must be marked as an error, not silently dropped');
    assert.equal(answer.content?.error?.recovered, true,
      'the error must carry recovered:true so the cause is legible');
    assert.equal(answer.content?.error?.previousStatus, 'streaming',
      'the recovery must record what it interrupted');
    assert.doesNotMatch(String(answer.content?.text || ''), /server restart/i,
      'owner directive 2026-12-16: the server-restart narrative is removed entirely; the partial response is preserved');
    assert.match(String(answer.content?.error?.message || ''), new RegExp(RECOVERY_NEUTRAL_CAUSE),
      'the neutral cause lives on error.message only');
    assert.equal(answer.state?.recovered, true,
      'the recovered state flag must be served, not just stored');

    // Recovery rewrote the frame rather than appending a second one: the
    // original id survives exactly once, so an interrupted turn is one message
    // in the thread, not a message plus a corpse.
    let withHidden = result.rawFrames.filter((frame) => frame.id === 'frame_answer');
    assert.equal(withHidden.length, 1,
      'the recovered answer must exist exactly once under its original id, not duplicated');

    // The work was not merely stopped, it was handed back to the queue. The
    // trigger is re-armed for re-dispatch; the queue may already have fired it
    // by the time we read, so pending/firing/fired all mean it was picked up.
    let trigger = result.rawFrames.find((frame) => frame.id === 'frame_trigger')
      || result.frames.find((frame) => frame.id === 'frame_trigger');
    assert.ok(trigger, 'the triggering user turn must still be served');
    // 'fired' is what frame-store-scheduled.mjs:37 and scheduled-frame-queue.mjs:113
    // EXCLUDE from dispatch, so accepting it proves nothing: this assertion passed
    // with the re-arm hard-coded to 'fired', i.e. the turn marked done and dropped.
    // markFrameStatus stamps scheduledFiringAt/scheduledFiredAt and recovery's re-arm
    // merge never does, so the stamp is what shows the queue actually picked it up.
    assert.equal(trigger.scheduledStatus, 'fired',
      `the re-armed trigger must actually have been dispatched (got ${JSON.stringify(trigger.scheduledStatus)})`);
    assert.ok(trigger.scheduledFiredAt > 0,
      `the queue must have dispatched the re-armed turn, not merely flagged it (got ${JSON.stringify(trigger.scheduledFiredAt)})`);
    assert.ok(trigger.scheduledFiringAt > 0,
      `the queue must have recorded when it picked the turn up (got ${JSON.stringify(trigger.scheduledFiringAt)})`);
  });
});

test('a completed turn is left alone: recovery only touches streams that were still open', async () => {
  await withScratchDatabase(async (dbPath) => {
    // Same database shape, but the agent response finished normally. This is the
    // negative half of the pair: if recovery rewrote finished answers, every
    // restart would rewrite user-visible history.
    await writeCompletedTurn(dbPath);

    let result = await runReader(dbPath);

    let answer = result.frames.find((frame) => frame.id === 'frame_answer');
    assert.ok(answer, 'a completed, visible answer must still be served to the user');
    assert.equal(answer.content?.status, 'complete', 'a finished answer must never be rewritten as an error');
    assert.equal(answer.content?.error?.recovered, undefined, 'a finished answer must carry no recovery marker');
    assert.equal(result.recovery?.recoveredAgentResponses, 0,
      'boot recovery must not claim work on a turn that had already finished');
  });
});

test('recovery is idempotent across repeated boots: a second boot recovers nothing and appends no second wake', async () => {
  await withScratchDatabase(async (dbPath) => {
    await writeInterruptedToolCall(dbPath);

    // ---- boot 1: the restart that finds the orphaned command.
    let first = await runReader(dbPath);
    assert.equal(first.recovery?.recoveredToolCalls, 1,
      'the first boot must recover the command that was still running');
    assert.equal(first.recovery?.recoveredTurns, 1,
      'the first boot must hand exactly one wake back to the agent');
    assert.equal(first.recoveryWakeFrames.length, 1,
      `the first boot must append exactly one recovery wake (got ${JSON.stringify(first.recoveryWakeFrames)})`);

    let recoveredTool = first.rawFrames.find((frame) => frame.id === 'frame_tool');
    assert.ok(recoveredTool, 'the failed command must still be in the record');
    assert.equal(recoveredTool.content?.status, 'failed',
      'the orphaned command must be marked failed, so the agent does not believe it succeeded');
    assert.equal(recoveredTool.content?.recovered, true,
      'the failed command must say it was recovered, not merely failed');

    // ---- boot 2: a crash loop, or an operator restarting twice, reopens the
    // same database. This is the assertion that makes "recovery re-drives the
    // turn" safe: the wake is a durable append, so if it re-appended on every
    // boot the agent would be woken again about a command already reconciled,
    // and a non-idempotent command would run a second time.
    let second = await runReader(dbPath);

    // A boot that skips recovery (no listDirectory, or a crashed promise) also
    // reports recovered:0. Without this assertion the zeros below are vacuous:
    // they would pass against a recovery that never ran.
    assert.equal(second.recovery?.sessionsScanned, 1,
      `the second boot must actually scan the session, or its zeros mean nothing (got ${JSON.stringify(second.recovery)})`);

    assert.equal(second.recovery?.recoveredToolCalls, 0,
      'a second boot must not re-recover a command that is already marked failed');
    assert.equal(second.recovery?.recoveredAgentResponses, 0,
      'a second boot must not claim agent work it already did');
    assert.equal(second.recovery?.recoveredTurns, 0,
      'a second boot must not re-arm or re-wake anything');
    assert.equal(second.recovery?.recovered, 0,
      'a second boot must report nothing recovered at all');

    assert.equal(second.recoveryWakeFrames.length, 1,
      `a second boot must not append a second wake: the agent would be woken about the same command again (got ${JSON.stringify(second.recoveryWakeFrames)})`);
    assert.equal(second.rawFrames.filter((frame) => frame.id === 'frame_tool').length, 1,
      'the recovered command must exist exactly once, not once per boot');
  });
});

// ---------------------------------------------------------------------------
// DUPLICATE WORK. This is the one way "work survives interruption" can be worse
// than the interruption it repairs, so it gets its own pin.
//
// The window is real, not hypothetical. recordToolResultFrame() writes the
// result frame FIRST and only then calls markToolCallFinished()
// (src/core/tools/tool-execution-service.mjs:436-458). A process that dies
// between those two writes leaves BOTH:
//   * a durable result frame carrying toolCallID 'call_1', status 'success'
//   * a call frame still at phase 'call', status 'running', finishedProcessingAt:null
// and that second shape is exactly what isStaleToolCallFrame() tests for.
//
// The only thing distinguishing "already ran" from "died mid-run" is
// collectToolResultIDs(): isStaleToolCallFrame() requires
// !toolResultIDs.has(toolCallID). If that guard were wrong or absent, recovery
// would rewrite completed work as failed and wake the agent with "treat the
// command as failed and continue" — and a non-idempotent command would run a
// second time. So this test is the negative half of the wake assertion above:
// same shape, plus a result, and recovery must do NOTHING.
// ---------------------------------------------------------------------------
function finishedToolResult(id, parentID) {
  return {
    id,
    type: 'ExecToolFrame',
    sessionID: SESSION_ID,
    interactionID: 'int_tool',
    parentID,
    authorType: 'tool',
    authorID: 'exec',
    authorDisplayName: 'exec',
    hidden: false,
    deleted: false,
    createdAt: 4,
    updatedAt: 4,
    startedProcessingAt: 4,
    finishedProcessingAt: 4,
    content: {
      toolName: 'exec',
      phase: 'result',
      toolCallID: 'call_1',
      toolCallFrameID: parentID,
      status: 'success',
      input: { command: 'touch /tmp/kikx-side-effect-marker' },
      preview: 'marker written',
      finishedAt: 4,
    },
    state: { status: 'success' },
  };
}

async function writeToolCallWithResult(dbPath) {
  await withStore(dbPath, (store) => writeFrames(store, [
    ownerTrigger('frame_trigger'),
    staleToolCall('frame_tool', 'frame_trigger'),
    finishedToolResult('frame_tool_result', 'frame_tool'),
  ]));
}

test('recovery does not redo completed work: a call frame left at running with a result is not stale', async () => {
  await withScratchDatabase(async (dbPath) => {
    await writeToolCallWithResult(dbPath);

    let result = await runReader(dbPath);

    // Guard against a vacuous zero: a boot that never scanned reports the same
    // recoveredToolCalls:0 as one that scanned and correctly declined.
    assert.equal(result.startupReady, true, 'the restarted server must finish its boot');
    assert.equal(result.recovery?.sessionsScanned, 1,
      `the boot must actually scan the session, or the zeros below prove nothing (got ${JSON.stringify(result.recovery)})`);

    // The discriminating assertion. The command already has its result on disk,
    // so recovery must not claim it: claiming it means flipping real output to
    // "failed" and telling the agent to re-run a command that already ran.
    assert.equal(result.recovery?.recoveredToolCalls, 0,
      `a command with a durable result must not be recovered as lost (got ${JSON.stringify(result.recovery)})`);
    assert.equal(result.recovery?.recoveredTurns, 0,
      'no wake may be handed back for work that already finished');
    assert.equal(result.recoveryWakeFrames.length, 0,
      `recovery must not append a "treat the command as failed" wake for a completed command (got ${JSON.stringify(result.recoveryWakeFrames)})`);

    // The record itself must be untouched, in both frames. Asserting only the
    // counter would let a version that rewrote the frame pass while the agent
    // still saw a failed command in its context.
    let call = result.rawFrames.find((frame) => frame.id === 'frame_tool');
    assert.ok(call, 'the call frame must still be in the record');
    assert.notEqual(call.content?.status, 'failed',
      'completed work must never be rewritten as a failed command');
    assert.equal(call.content?.recovered, undefined,
      'a completed command must carry no recovery marker');

    let output = result.rawFrames.find((frame) => frame.id === 'frame_tool_result');
    assert.ok(output, 'the result frame must survive the boot');
    assert.equal(output.content?.status, 'success',
      'the result of a command that really ran must survive a restart intact');

    // And no duplicate turn was dispatched: the trigger must still be exactly as
    // the crash left it. A re-armed trigger would mean the agent was asked to
    // do the whole step again.
    let trigger = result.rawFrames.find((frame) => frame.id === 'frame_trigger');
    assert.ok(trigger, 'the triggering turn must still be in the record');
    assert.equal(trigger.scheduledFiredAt, undefined,
      `no duplicate turn may be dispatched for already-completed work (got scheduledFiredAt=${JSON.stringify(trigger.scheduledFiredAt)})`);
  });
});
