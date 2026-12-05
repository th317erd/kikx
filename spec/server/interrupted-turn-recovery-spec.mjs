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
const RECOVERY_HEADLINE = 'Kikx recovered this agent response after a server restart';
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

// includeHidden is the archive view: it proves the frame is really there and
// not merely invisible, so "absent from the window" can never be mistaken for
// "recovery dropped it".
let hiddenResponse = await fetch(baseURL + '/api/v1/sessions/${SESSION_ID}/frames?limit=50&includeHidden=1');
let hiddenBody = await hiddenResponse.json();

process.stdout.write(JSON.stringify({
  startupReady: context?.get?.('startupReady') === true,
  recovery,
  status: response.status,
  bodyKeys: Object.keys(body || {}),
  frames: (body && body.data && body.data.frames) || [],
  includeHiddenFrames: (hiddenBody && hiddenBody.data && hiddenBody.data.frames) || [],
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
    assert.match(String(answer.content?.text || ''), new RegExp(RECOVERY_HEADLINE),
      'the frame must tell the user the response was interrupted by a restart');
    assert.equal(answer.state?.recovered, true,
      'the recovered state flag must be served, not just stored');

    // Recovery rewrote the frame rather than appending a second one: the
    // original id survives exactly once, so an interrupted turn is one message
    // in the thread, not a message plus a corpse.
    let withHidden = result.includeHiddenFrames.filter((frame) => frame.id === 'frame_answer');
    assert.equal(withHidden.length, 1,
      'the recovered answer must exist exactly once under its original id, not duplicated');

    // The work was not merely stopped, it was handed back to the queue. The
    // trigger is re-armed for re-dispatch; the queue may already have fired it
    // by the time we read, so pending/firing/fired all mean it was picked up.
    let trigger = result.includeHiddenFrames.find((frame) => frame.id === 'frame_trigger')
      || result.frames.find((frame) => frame.id === 'frame_trigger');
    assert.ok(trigger, 'the triggering user turn must still be served');
    assert.ok([ 'pending', 'firing', 'fired' ].includes(trigger.scheduledStatus),
      `the trigger must be re-armed by recovery (got scheduledStatus=${JSON.stringify(trigger.scheduledStatus)})`);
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
