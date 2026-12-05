'use strict';

// Vision condition 5, the honest half: "work survives interruption" when the
// process doing the work is KILLED, not closed.
//
// THE GAP THIS CLOSES
// spec/server/interrupted-turn-recovery-spec.mjs proves the boot path across a
// real process and a real database file, but its writer *closes its connection
// cleanly*. That is not what a crash looks like: a clean close checkpoints the
// store, so that spec cannot distinguish "recovery works" from "the store was
// left tidy". It also hand-builds the crash shape with saveFrame instead of
// earning it from a real turn.
//
// This spec earns the shape:
//
//   process A  a real createServer on a real SQLite FILE. A real POST to
//              /api/v1/sessions/:id/messages routes through the real
//              FrameRuntime, the real AgentRouteFramePlugin and a provider that
//              hangs forever. The route persists the in-flight AgentMessage
//              (hidden:true, status:'streaming') before the provider streams
//              anything, so at the moment the parent sees PROVIDER_RUNNING the
//              turn is genuinely mid-flight on disk.
//
//   SIGKILL    process.kill(pid, 'SIGKILL') — no shutdown hooks, no close(),
//              no flush. This is the interruption a user experiences.
//
//   process B  a different process boots over the same file, so the shipped
//              boot-recovery block (create-server.mjs:618-632) runs and the
//              frames route is read over HTTP.
//
// WHY THE KILL IS A REAL TEST AND NOT THEATRE
// node:sqlite's DatabaseSync commits synchronously inside the statement, so a
// SIGKILL cannot leave a committed-then-lost write. That is what makes the
// assertion able to fail: if the frame were only in A's memory or in an
// unflushed buffer, the DB read after the kill would find nothing and the test
// would fail here rather than passing by accident.
//
// THE DISCRIMINATING ASSERTION is the visibility flip, the same one the Vision
// cares about: before the boot the interrupted turn is INVISIBLE to a person
// (hidden frames are excluded from the window) — a question with no answer and
// no explanation. After boot the same route must carry it, visible, status
// 'error', error.recovered true. Anything else is the lossy interruption the
// Vision forbids.
//
// Hermetic: pluginPaths: [] on both boots, so neither process discovers plugins
// from a sibling checkout. No model, no network, no auth.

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

const href = (relative) => JSON.stringify(new URL(relative, import.meta.url).href);

// Absolute module URLs, because the child scripts are written to a temp
// directory and their own import.meta.url cannot resolve '../../src/...'.
const MODULES = {
  sqlite: href('../../src/core/database/sqlite-connection.mjs'),
  frameStore: href('../../src/core/aeordb/frame-store.mjs'),
  frameRuntime: href('../../src/core/runtime/frame-runtime.mjs'),
  appContext: href('../../src/core/app/app-context.mjs'),
  createServer: href('../../src/server/create-server.mjs'),
  pluginsIndex: href('../../src/core/plugins/index.mjs'),
  commandRegistry: href('../../src/core/commands/index.mjs'),
  routingIndex: href('../../src/core/routing/index.mjs'),
  agentRouteFramePlugin: href('../../src/core/agents/agent-route-frame-plugin.mjs'),
};

function quietLogger() {
  let lines = [];
  let record = (level) => (message, extra) => {
    lines.push(`${level} ${String(message)}${extra ? ' ' + JSON.stringify(extra) : ''}`);
  };
  return {
    lines,
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    debug: () => {},
  };
}

const SHARED_SERVICES = `
const quietLogger = ${quietLogger.toString()};

function makeServices({ pluginRegistry, agentManager, commandRegistry, tokenUsage }) {
  return {
    providerRuns: [],
    tokenUsage,
    pluginRegistry,
    agentManager,
    commandRegistry,
    context: {
      require(name) {
        if (name === 'pluginRegistry') return pluginRegistry;
        if (name === 'agentManager') return agentManager;
        if (name === 'commandRegistry') return commandRegistry;
        if (name === 'tokenUsage') return tokenUsage;
        throw new Error('Unknown service: ' + name);
      },
    },
  };
}
`;

// ---------------------------------------------------------------------------
// Process A: a live server holding a turn in flight until it is killed.
// ---------------------------------------------------------------------------
const SERVER_SOURCE = `
${SHARED_SERVICES}
import { SQLiteConnection } from ${MODULES.sqlite};
import { FrameStore } from ${MODULES.frameStore};
import { FrameRuntime } from ${MODULES.frameRuntime};
import { AppContext } from ${MODULES.appContext};
import { createServer } from ${MODULES.createServer};
import { AgentInterface, PluginRegistry } from ${MODULES.pluginsIndex};
import { CommandRegistry } from ${MODULES.commandRegistry};
import { FrameRouter } from ${MODULES.routingIndex};
import { AgentRouteFramePlugin } from ${MODULES.agentRouteFramePlugin};

// NOTE: with "node -e CODE arg", the argument lands in argv[1], NOT argv[2].
// Reading argv[2] here opened nothing and the server exited with "no database
// path" -- loudly, which is the only reason this was not a false verdict.
// (Backticks are forbidden in these child sources: they live inside a JS
// template literal here and would terminate it.)
let dbPath = process.argv[process.argv.length - 1];
if (!dbPath || dbPath === '-e') {
  process.stderr.write('server: no database path');
  process.exit(3);
}

// The turn must be IN FLIGHT when the kill lands. This provider announces that
// it has been entered — by which point the route has already persisted the
// hidden streaming AgentMessage — and then never finishes.
class HangingProvider extends AgentInterface {
  static pluginID = 'hanging-agent';
  async *run() {
    process.stdout.write('PROVIDER_RUNNING\\n');
    await new Promise(() => { /* never resolves, by design */ });
  }
}

let connection = new SQLiteConnection({ filename: dbPath });
await connection.connect();
let store = new FrameStore({ aeordb: connection, rootPath: '/kikx' });

let logger = quietLogger();
let pluginRegistry = new PluginRegistry({ logger });
pluginRegistry.registerAgentProvider('hanging-agent', HangingProvider);

let agents = new Map([ [ 'agent_1', {
  id: 'agent_1',
  name: 'Hanging Agent',
  pluginID: 'hanging-agent',
  config: { model: 'test-model' },
  secrets: { apiKey: 'sk-test' },
  enabled: true,
} ] ]);
let agentManager = {
  async getAgent(agentID) { return agents.get(agentID) || null; },
  async listAgents() { return [ ...agents.values() ]; },
};

let tokenUsage = {
  async addTokens(serviceKey, usage, options) {
    return { tokensUsed: usage.tokensUsed, createdAt: options?.updatedAt, updatedAt: options?.updatedAt };
  },
};
let commandRegistry = new CommandRegistry({ logger });
let router = new FrameRouter({ logger });
router.registerSelector('Type:UserMessage', AgentRouteFramePlugin, AgentRouteFramePlugin.pluginID);

let services = makeServices({ pluginRegistry, agentManager, commandRegistry, tokenUsage });
let generatedID = 0;
let runtime = new FrameRuntime({
  frameStore: store,
  frameRouter: router,
  services,
  clock: () => 1000,
  idGenerator: () => 'generated_' + (++generatedID),
  logger,
});
runtime.services = services;

let server = await createServer({
  context: new AppContext({ aeordb: connection, db: connection, frameStore: store, frameRuntime: runtime }),
  logger,
  pluginPaths: [],
});

let session = await runtime.createSession({
  title: 'Live interruption probe',
  participantAgentIDs: [ 'agent_1' ],
});

let address = await new Promise((resolve) => {
  server.listen(0, '127.0.0.1', () => resolve(server.address()));
});
process.stdout.write('READY ' + JSON.stringify({ port: address.port, sessionID: session.id }) + '\\n');
`;

// ---------------------------------------------------------------------------
// Process B: boots over the killed process's file and reads the route.
// ---------------------------------------------------------------------------
const BOOT_SOURCE = `
import { SQLiteConnection } from ${MODULES.sqlite};
import { FrameStore } from ${MODULES.frameStore};
import { FrameRuntime } from ${MODULES.frameRuntime};
import { AppContext } from ${MODULES.appContext};
import { createServer } from ${MODULES.createServer};
import fs from 'node:fs';

let dbPath = process.argv[process.argv.length - 1];
if (!dbPath || !dbPath.endsWith('.sqlite') || !fs.existsSync(dbPath)) {
  process.stderr.write('boot: refusing to run without a real database file: ' + JSON.stringify(dbPath));
  process.exit(3);
}

let connection = new SQLiteConnection({ filename: dbPath });
await connection.connect();
let store = new FrameStore({ aeordb: connection, rootPath: '/kikx' });
let runtime = new FrameRuntime({
  frameStore: store,
  clock: () => 5000,
  idGenerator: () => 'gen_boot_' + Math.random().toString(16).slice(2),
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
  pluginPaths: [],
});

let context = server.kikxContext;
for (let attempt = 0; attempt < 400; attempt++) {
  if (context?.get?.('startupReady') === true) break;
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

let sessionID = process.argv[process.argv.length - 2];
// The visible window: exactly what a person would be served.
let visible = await (await fetch(baseURL + '/api/v1/sessions/' + encodeURIComponent(sessionID) + '/frames?limit=50')).json();
// The raw window: the durable record, so "absent from the window" cannot be
// mistaken for "recovery dropped it".
let rawWindow = await store.listFrameWindow(sessionID, { raw: true, limit: 200 });
let rawFrames = rawWindow.frames || [];

process.stdout.write(JSON.stringify({
  startupReady: context?.get?.('startupReady') === true,
  recovery,
  frames: (visible && visible.data && visible.data.frames) || [],
  rawFrames,
  loggerLines,
}) + '\\n');
process.exit(0);
`;

function spawnChild(source, args, options = {}) {
  return spawn(process.execPath, [ '-e', source, ...args ], {
    cwd: ROOT,
    stdio: [ 'ignore', 'pipe', 'pipe' ],
    env: { ...process.env, KIKX_PLUGIN_PATHS: '' },
    ...options,
  });
}

function waitForLine(child, matcher, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let settled = false;
    let timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`timed out after ${timeoutMs}ms waiting for ${matcher}; stdout so far: ${buffer.slice(0, 2000)}`));
    }, timeoutMs);
    let onData = (chunk) => {
      buffer += String(chunk);
      for (let line of buffer.split('\n')) {
        let match = matcher.exec(line);
        if (!match || settled) continue;
        settled = true;
        clearTimeout(timer);
        child.stdout.off('data', onData);
        resolve({ match, buffer });
      }
    };
    child.stdout.on('data', onData);
    child.once('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`child exited before ${matcher} (code=${code} signal=${signal}); stdout: ${buffer.slice(0, 2000)}`));
    });
  });
}

function waitForExit(child) {
  return new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
}

async function runBoot(dbPath, sessionID) {
  // Argument order matches BOOT_SOURCE: last arg is the database, the one before
  // it is the session to read.
  let child = spawnChild(BOOT_SOURCE, [ sessionID, dbPath ]);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += String(chunk); });
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  let { code, signal } = await waitForExit(child);
  if (code !== 0)
    throw new Error(`boot process failed (code=${code} signal=${signal}): ${stderr.slice(-1500)}`);

  let line = stdout.trim().split('\n').filter((entry) => entry.startsWith('{')).pop();
  if (!line)
    throw new Error(`boot process produced no JSON; stdout: ${stdout.slice(0, 2000)} stderr: ${stderr.slice(0, 1000)}`);
  return JSON.parse(line);
}

// Reads the store directly, with no server and no recovery — proof of what the
// killed process actually left on disk.
async function readRawFrames(dbPath, sessionID) {
  assert.ok(sessionID, 'the killed process must have told us which session it used');
  let connection = new SQLiteConnection({ filename: dbPath });
  await connection.connect();
  try {
    let store = new FrameStore({ aeordb: connection, rootPath: '/kikx' });
    let window = await store.listFrameWindow(sessionID, { raw: true, limit: 200 });
    // The default window is what a person is served: hidden frames excluded.
    let visible = await store.listFrameWindow(sessionID, { limit: 200 });
    return { sessionID, frames: window.frames || [], visibleFrames: visible.frames || [] };
  } finally {
    await connection.close();
  }
}

async function withScratchDatabase(run) {
  let dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kikx-live-interrupt-'));
  try {
    return await run(path.join(dir, 'kikx.sqlite'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('a turn whose server was SIGKILLed mid-flight comes back visible after the restart', async () => {
  await withScratchDatabase(async (dbPath) => {
    let server = spawnChild(SERVER_SOURCE, [ dbPath ]);
    let serverErr = '';
    server.stderr.on('data', (chunk) => { serverErr += String(chunk); });
    let killed = false;

    try {
      // ---- the live server is up and has a session to post into.
      let { match } = await waitForLine(server, /^READY (\{.*\})$/m).catch((error) => {
        throw new Error(`${error.message}\nserver stderr: ${serverErr.slice(-1500)}`);
      });
      let ready = JSON.parse(match[1]);
      assert.ok(ready.port > 0, 'the live server must report its port');
      assert.ok(ready.sessionID, 'the live server must report the session it created');

      // ---- a REAL user message, through the REAL route, to a provider that
      // hangs. The 201 comes back before the provider runs (flushRouter:false),
      // so we must not read the frame until the provider announces itself.
      let response = await fetch(`http://127.0.0.1:${ready.port}/api/v1/sessions/${encodeURIComponent(ready.sessionID)}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Summarise the docs directory.', userID: 'usr_owner' }),
      });
      assert.equal(response.status, 201, 'the production route must accept the message');

      // ---- the turn is now genuinely in flight: the response frame exists and
      // the provider is parked inside run().
      await waitForLine(server, /^PROVIDER_RUNNING$/m).catch((error) => {
        throw new Error(`${error.message}\nserver stderr: ${serverErr.slice(-1500)}`);
      });

      // ---- the interruption a user experiences: no shutdown hooks, no close().
      server.kill('SIGKILL');
      let exited = await waitForExit(server);
      killed = true;
      assert.equal(exited.signal, 'SIGKILL',
        `the server must die by SIGKILL, not exit on its own (code=${exited.code} signal=${exited.signal}); if it exited cleanly this test proves nothing`);

      // ---- what the kill left on disk, read with no server at all.
      let afterKill = await readRawFrames(dbPath, ready.sessionID);
      let streaming = afterKill.frames.filter((frame) => frame.type === 'AgentMessage'
        && (frame.content?.status === 'streaming' || frame.state?.status === 'streaming'));
      assert.equal(streaming.length, 1,
        `the SIGKILLed process must leave exactly one in-flight answer on disk, or there is nothing for recovery to find (got ${streaming.length} of ${afterKill.frames.length} frames)`);
      assert.equal(streaming[0].hidden, true,
        'the in-flight answer must still be hidden, which is why a person sees nothing before the boot');

      // The other half of the same fact, measured rather than inferred: through
      // the DEFAULT window the interrupted answer is not served at all. That is
      // the lossy interruption: a question, no answer, nothing saying why.
      let visibleBefore = afterKill.visibleFrames.filter((frame) => frame.type === 'AgentMessage');
      assert.equal(visibleBefore.length, 0,
        'before the restart the interrupted answer must be INVISIBLE to a person, or the visibility flip proves nothing');

      // ---- the restart. Nothing from the killed process survives except the file.
      let booted = await runBoot(dbPath, afterKill.sessionID);

      assert.equal(booted.startupReady, true, 'the boot must reach startupReady, or recovery may never have run');

      // ---- THE DISCRIMINATING ASSERTION, stated as the person experiences it:
      // the frame the SIGKILL left invisible is now visible and explains itself.
      // This is asserted BEFORE the internal counters on purpose. A counter is
      // the implementation saying it did something; this is the user seeing it.
      let answer = booted.frames.find((frame) => frame.id === streaming[0].id);
      assert.ok(answer,
        'the interrupted answer must be served by the frames route after the restart — before it, the turn was invisible');
      assert.notEqual(answer.hidden, true, 'the recovered answer must be visible, not still hidden');
      assert.equal(answer.content?.status, 'error',
        `a turn that died must be shown as failed, not as a finished answer (got ${answer.content?.status})`);
      assert.equal(booted.recovery?.recoveredAgentResponses, 1,
        `boot must report the interrupted agent response it recovered (got ${JSON.stringify(booted.recovery)})`);
      assert.equal(booted.recovery?.recoveredTurns, 1,
        `boot must hand the interrupted turn back, not merely mark it failed (got ${JSON.stringify(booted.recovery)})`);
      assert.equal(answer.content?.error?.recovered, true,
        'the answer must say it was recovered, so the person knows the work was interrupted rather than answered');
      assert.ok(String(answer.content?.text || '').length > 0,
        'the recovered answer must carry a human-readable explanation, not an empty body');

      // ---- the work was handed back, not silently dropped.
      let trigger = booted.rawFrames.find((frame) => frame.type === 'UserMessage') || null;
      assert.ok(trigger, 'the triggering user turn must still be in the record');
      // 'fired' is the state frame-store-scheduled.mjs:37 and scheduled-frame-queue.mjs:113
      // EXCLUDE from dispatch, so a set that admits it proves nothing: an old test here
      // accepted {pending,firing,fired} and passed with the re-arm hard-coded to 'fired'.
      assert.equal(trigger.scheduledStatus, 'fired',
        `the re-armed trigger must actually have been dispatched (got ${trigger.scheduledStatus})`);
      // The queue stamps `scheduledFiredAt` only in markFrameStatus, which recovery's
      // re-arm merge never sets. The killed process's clock is 1000 and the boot's is
      // 5000, so this value can only come from process B picking the turn back up.
      assert.equal(trigger.scheduledFiredAt, 5000,
        `the RESTART must have dispatched the re-armed turn, not merely flagged it (got ${trigger.scheduledFiredAt})`);
      assert.equal(trigger.scheduledFiringAt, 5000,
        `the dispatched turn must have been picked up after the boot, not before it (got ${trigger.scheduledFiringAt})`);
      assert.ok(booted.loggerLines.some((line) => /recovered stale runtime frames/i.test(line)),
        'the boot must say out loud that it recovered work, so an operator can see it happened');
    } finally {
      if (!killed && !server.killed) {
        server.kill('SIGKILL');
      }
    }
  });
});
