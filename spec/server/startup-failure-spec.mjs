'use strict';

// S5: a boot failure must be reported as a named startup stage failure (not
// "Kikx process uncaughtException"), still attempt graceful shutdown, and exit
// non-zero. Covers the pure runner used by src/server/index.mjs.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { runStartupMain, startupStage } from '../../src/server/startup.mjs';

test('a startup stage failure is logged with its stage, shuts down, and exits 1', async () => {
  let logs = [];
  let shutdownCalls = [];
  let exits = [];
  let original = new Error('database unreachable');

  let result = await runStartupMain({
    main: async () => {
      throw await startupStage('createServer', async () => { throw original; });
    },
    logger: { error: (...args) => logs.push(args) },
    shutdown: async (...args) => { shutdownCalls.push(args); },
    exit: (code) => exits.push(code),
  });

  assert.equal(result, null);
  assert.equal(logs.length, 1);
  assert.match(String(logs[0][0]), /Kikx failed to start at stage "createServer"/);
  assert.doesNotMatch(String(logs[0][0]), /uncaughtException/i);
  assert.equal(logs[0][1], original, 'the original error rides along');
  assert.deepEqual(shutdownCalls, [ [ 'startup', 1 ] ]);
  assert.deepEqual(exits, [ 1 ]);
});

test('a startup failure without a stage still names startup and exits non-zero', async () => {
  let logs = [];
  let exits = [];
  await runStartupMain({
    main: async () => { throw new Error('bare failure'); },
    logger: { error: (...args) => logs.push(args) },
    shutdown: async () => {},
    exit: (code) => exits.push(code),
  });

  assert.match(String(logs[0][0]), /Kikx failed to start at stage "unknown"/);
  assert.deepEqual(exits, [ 1 ]);
});

test('a shutdown failure during startup failure is logged and the process still exits 1', async () => {
  let logs = [];
  let exits = [];
  await runStartupMain({
    main: async () => { throw await startupStage('createConfigStore', async () => { throw new Error('bad env'); }); },
    logger: { error: (...args) => logs.push(args) },
    shutdown: async () => { throw new Error('close blew up'); },
    exit: (code) => exits.push(code),
  });

  assert.equal(logs.length, 2);
  assert.match(String(logs[0][0]), /Kikx failed to start at stage "createConfigStore"/);
  assert.match(String(logs[1][0]), /shutdown failed after startup failure/);
  assert.match(String(logs[1][1].message || logs[1][1]), /close blew up/);
  assert.deepEqual(exits, [ 1 ]);
});

test('startupStage preserves the original error and does not overwrite an existing stage', async () => {
  let original = new Error('inner');
  await assert.rejects(
    () => startupStage('createServer', async () => {
      throw await startupStage('connect database', async () => { throw original; });
    }),
    (error) => error === original && error.startupStage === 'connect database',
  );
});

test('the server entry point reports a boot failure as a named startup stage and exits 1', { timeout: 20000 }, async (t) => {
  let cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'kikx-startup-fail-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  let entry = fileURLToPath(new URL('../../src/server/index.mjs', import.meta.url));

  let result = await new Promise((resolve) => {
    let child = spawn(process.execPath, [ entry ], {
      cwd,
      env: {
        ...process.env,
        KIKX_CWD: cwd,
        ORG_AEOR_KIKX_DATABASE_DRIVER: 'no-such-driver',
      },
      stdio: [ 'ignore', 'pipe', 'pipe' ],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });

  assert.equal(result.signal, null, 'the process exits on its own, not killed by a timeout');
  assert.equal(result.code, 1, 'startup failure exits non-zero');
  assert.match(result.stderr, /Kikx failed to start at stage "createServer"/);
  assert.doesNotMatch(result.stderr, /Kikx process uncaughtException/);
  assert.doesNotMatch(result.stdout, /Kikx listening/);
});
