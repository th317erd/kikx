'use strict';

import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { LocalCommandExecutionService } from '../../../src/core/tools/local-command-execution-service.mjs';
import { buildCompletionResult } from '../../../src/core/tools/process-manager-results.mjs';
import { readCombined, readFileRange, readWholeFile } from '../../../src/core/tools/process-manager-reading.mjs';

// Async exec captures child output to files under /tmp/kikx-processes, and nothing
// caps how large those files grow. Two readers then pull from them:
//   * exec-read with a byte window (default 128 KB), which promised a window but
//     materialised the whole file as one string first;
//   * the completion path, which reads the whole stdout file into memory with no
//     bound at all.
// These tests pin peak memory to the requested window rather than the file size.

const MB = 1024 * 1024;

// Leak fix (system-stability report, 2026-12-08): every scratch dir is
// tracked and force-removed after the run, not only in each test's finally —
// a killed/timed-out test otherwise orphaned up to 512 MB in tmpfs.
const SCRATCH = [];

async function tempDir(prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  SCRATCH.push(dir);
  return dir;
}

after(async () => {
  await Promise.all(SCRATCH.splice(0).map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});

// A sparse file: the size is real to stat/read, but no blocks are allocated, so
// creating a 512 MB file is instant and costs no disk. Reading it whole would
// allocate 512 MB; reading a window must not.
async function createSparseFile(dir, name, sizeBytes) {
  let filePath = path.join(dir, name);
  let handle = await fsp.open(filePath, 'w');
  try {
    await handle.truncate(sizeBytes);
  } finally {
    await handle.close();
  }
  return filePath;
}

async function createTextFile(dir, name, text) {
  let filePath = path.join(dir, name);
  await fsp.writeFile(filePath, text);
  return filePath;
}

test('a byte-window read of a huge capture does not materialise the whole file', async () => {
  let dir = await tempDir('kikx-window-');
  try {
    let bigPath = await createSparseFile(dir, 'stdout.txt', 512 * MB);
    let { size } = await fsp.stat(bigPath);
    assert.equal(size, 512 * MB, 'the sparse file must really be 512 MB on disk');

    let before = process.memoryUsage().rss;
    let windowed = await readFileRange(bigPath, { start: 0, hasEnd: true, end: 128 * 1024 });
    let after = process.memoryUsage().rss;

    assert.equal(windowed.length, 128 * 1024, 'a window read returns exactly the requested window');
    let growthMB = (after - before) / MB;
    assert.ok(
      growthMB < 128,
      `a 128 KB window of a 512 MB capture must not allocate the file (RSS grew ${growthMB.toFixed(1)} MB)`
    );
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('a windowed read still returns correct bytes, clamps past EOF, and treats a missing file as empty', async () => {
  let dir = await tempDir('kikx-window-correct-');
  try {
    let textPath = await createTextFile(dir, 'stdout.txt', 'abcdefghij');
    assert.equal(await readFileRange(textPath, { start: 2, hasEnd: true, end: 6 }), 'cdef');
    assert.equal(await readFileRange(textPath, { start: 8, hasEnd: true, end: 99 }), 'ij', 'end clamps to EOF');
    assert.equal(await readFileRange(textPath, { start: 99, hasEnd: true, end: 120 }), '', 'past EOF is empty');
    assert.equal(await readFileRange(textPath, { start: 0, hasEnd: false, maxBytes: 3 }), 'abc');
    assert.equal(await readFileRange(path.join(dir, 'absent.txt'), { start: 0, hasEnd: true, end: 4 }), '');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('a combined window over stdout and stderr reads only the requested window', async () => {
  let dir = await tempDir('kikx-window-combined-');
  try {
    let bigPath = await createSparseFile(dir, 'stdout.txt', 512 * MB);
    let errPath = await createTextFile(dir, 'stderr.txt', 'boom');

    let before = process.memoryUsage().rss;
    let head = await readCombined({ stdoutPath: bigPath, stderrPath: errPath }, { start: 0, hasEnd: true, end: 64 });
    let after = process.memoryUsage().rss;

    assert.equal(head.length, 64);
    let growthMB = (after - before) / MB;
    assert.ok(
      growthMB < 128,
      `a 64 byte combined window must not read a 512 MB capture (RSS grew ${growthMB.toFixed(1)} MB)`
    );

    // The tail must still land on stderr, which is where the combined view puts it.
    let total = 512 * MB + Buffer.byteLength('\n--- stderr ---\n') + 4;
    let tail = await readCombined(
      { stdoutPath: bigPath, stderrPath: errPath },
      { start: total - 4, hasEnd: true, end: total }
    );
    assert.equal(tail, 'boom');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('the small-file path is unchanged, so the bound is not a silent truncation', async () => {
  let dir = await tempDir('kikx-window-small-');
  try {
    let complete = 'line one\nline two\n';
    let textPath = await createTextFile(dir, 'stdout.txt', complete);
    assert.equal(await readWholeFile(textPath), complete);
    assert.equal(await readFileRange(textPath, { start: 0, hasEnd: false }), complete);
    assert.equal(
      await readCombined({ stdoutPath: textPath, stderrPath: null }, { start: 0, hasEnd: false }),
      complete
    );
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('the completion result caps what it holds in memory and reports the true size', async () => {
  let dir = await tempDir('kikx-completion-cap-');
  try {
    let cap = 1 * MB;
    let bigPath = path.join(dir, 'stdout.txt');
    let bigHandle = await fsp.open(bigPath, 'w');
    try {
      // 4 MB of real (non-sparse) bytes, so the content itself is checkable.
      let chunk = Buffer.alloc(64 * 1024, 'x');
      for (let written = 0; written < 4 * MB; written += chunk.length)
        await bigHandle.write(chunk);
    } finally {
      await bigHandle.close();
    }

    let result = await buildCompletionResult({
      processID: 'proc-cap-test',
      command: 'noisy',
      status: 'completed',
      exitCode: 0,
      stdoutPath: bigPath,
      stderrPath: path.join(dir, 'absent.txt'),
      startedAt: Date.now(),
      completedAt: Date.now(),
    }, { maxCaptureBytes: cap });

    assert.equal(result.stdoutBytes, 4 * MB, 'the reported size is the real capture size, not the capped one');
    assert.equal(result.stdout.length, cap, 'only the cap is held in memory');
    assert.equal(result.stdoutTruncated, true);
    assert.match(String(result.truncationNotice), /exec-read/, 'the agent is told to read the rest by range');

    // Negative control: a capture under the cap is returned whole and unflagged.
    let smallPath = await createTextFile(dir, 'small.txt', 'hello\n');
    let small = await buildCompletionResult({
      processID: 'proc-small-test',
      command: 'quiet',
      status: 'completed',
      exitCode: 0,
      stdoutPath: smallPath,
      stderrPath: path.join(dir, 'absent.txt'),
      startedAt: Date.now(),
      completedAt: Date.now(),
    }, { maxCaptureBytes: cap });
    assert.equal(small.stdout, 'hello\n');
    assert.equal(small.stdoutBytes, 6);
    assert.notEqual(small.stdoutTruncated, true);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('the executor capture is bounded, and an explicit unbounded request is still honoured', async () => {
  // exec() is the only caller of the in-memory login-shell runner; it is unused by
  // the server today, which is exactly why an unbounded Buffer.concat there is a
  // trap for whoever wires it up next.
  let cap = 64 * 1024;
  let emitter = 'head -c 1048576 /dev/zero | tr \'\\0\' x';

  let bounded = new LocalCommandExecutionService({ maxCaptureBytes: cap });
  let result = await bounded.exec({ command: emitter });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.length, cap, 'capture stops at the cap');
  assert.equal(result.stdoutBytes, 1048576, 'the true byte count is still reported');
  assert.equal(result.stdoutTruncated, true);

  let unbounded = new LocalCommandExecutionService({ maxCaptureBytes: Infinity });
  let full = await unbounded.exec({ command: emitter });
  assert.equal(full.stdout.length, 1048576, 'an explicit Infinity keeps the old behaviour');
  assert.notEqual(full.stdoutTruncated, true);
});
