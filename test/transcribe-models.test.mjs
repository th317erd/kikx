'use strict';

// What is worth testing here is everything that does not need a 142 MB download:
//   - the catalogue refuses names it does not know (a name is a filesystem path segment)
//   - URLs are built from the catalogue, never from caller input
//   - a download never leaves a half-written model under the REAL name
//   - a present model is not re-downloaded
//   - a missing model is reported with the exact instruction that would fix it
//   - an interrupted download RESUMES instead of starting over, without ever trusting the prefix
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, stat, readdir, utimes, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const { MODELS, DEFAULT_MODEL, modelURL, assertModelName, describeModels } = await import('../src/core/transcribe/model-catalog.mjs');
const { downloadModel, inspectModel } = await import('../src/core/transcribe/model-manager.mjs');
const { buildArgs, cleanTranscript } = await import('../src/core/transcribe/whisper.mjs');
const { TranscribeTool } = await import('../src/core/transcribe/transcribe-tools.mjs');

test('the catalogue refuses unknown model names', () => {
  assert.throws(() => assertModelName('../../etc/passwd'), /unknown whisper model/);
  assert.throws(() => modelURL('nope'), /unknown whisper model/);
  assert.equal(assertModelName(DEFAULT_MODEL), DEFAULT_MODEL);
});

test('every catalogue entry builds a URL on the whisper.cpp host', () => {
  for (let entry of describeModels()) {
    assert.match(entry.url, /^https:\/\/huggingface\.co\/ggerganov\/whisper\.cpp\/resolve\/main\/ggml-.*\.bin$/);
  }
  assert.equal(modelURL('base.en'), 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin');
});

test('whisper args always name a model and a file', () => {
  let args = buildArgs({ model: '/m/ggml-base.en.bin', file: '/a/x.ogg' });
  assert.deepEqual(args.slice(0, 4), [ '-m', '/m/ggml-base.en.bin', '-f', '/a/x.ogg' ]);
  assert.ok(args.includes('-nt'), 'no timestamps: a transcript is text');
});

test('timestamps are stripped whether or not -nt was honoured', () => {
  let raw = '[00:00:00.000 --> 00:00:02.000]   hello there\n[00:00:02.000 --> 00:00:04.000]   general kenobi';
  assert.equal(cleanTranscript(raw), 'hello there general kenobi');
  assert.equal(cleanTranscript('  plain text  '), 'plain text');
});

test('a download publishes atomically and is not repeated', async () => {
  let directory = await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
  let body = Buffer.from('pretend-this-is-a-model');
  let calls = 0;
  let fetchImpl = async () => {
    calls++;
    return {
      ok: true,
      headers: new Map([['content-length', String(body.length)]]),
      // A real response body is an async iterable of chunks, so the fake is one too.
      body: { [Symbol.asyncIterator]: async function* () { yield body; } },
    };
  };
  let first = await downloadModel({ name: 'base.en', fileName: 'ggml-base.en.bin', url: modelURL('base.en'), directory, fetchImpl });
  assert.equal(first.downloaded, true);
  assert.equal(first.bytes, body.length);
  assert.equal(calls, 1);
  // No .part and no .lock survive a successful publish.
  let files = await readdir(directory);
  assert.deepEqual(files, ['ggml-base.en.bin']);

  let second = await downloadModel({ name: 'base.en', fileName: 'ggml-base.en.bin', url: modelURL('base.en'), directory, fetchImpl, expectedBytes: body.length });
  assert.equal(second.downloaded, false, 'a verified model must not be downloaded again');
  assert.equal(calls, 1);
});

// ---------------------------------------------------------------------------
// INVERTED ON PURPOSE. This test used to assert `[]` — that a failed download left NOTHING
// behind. That was the old policy (throw the partial away), and it is exactly what made a download
// over a flaky link un-completable: every interruption restarted at zero. Resumability requires the
// partial to survive. The invariant that still holds is narrower and stated in its own test below:
// no half-written file may ever appear under the REAL name.
// ---------------------------------------------------------------------------
test('an interrupted download keeps a partial so the next attempt can resume', async () => {
  let directory = await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
  let fetchImpl = async () => ({
    ok: true,
    headers: new Map([['content-length', '100']]),
    body: { [Symbol.asyncIterator]: async function* () { yield Buffer.from('x'.repeat(10)); throw new Error('network died'); } },
  });
  await assert.rejects(() => downloadModel({ name: 'base.en', fileName: 'ggml-base.en.bin', url: modelURL('base.en'), directory, fetchImpl }), /network died/);

  let name = await readdir(directory);
  assert.deepEqual(name, ['ggml-base.en.bin.part'], 'the partial must survive an interruption, or nothing can resume');
  assert.equal((await stat(path.join(directory, 'ggml-base.en.bin.part'))).size, 10, 'the bytes received before the failure must be kept');
  assert.equal((await stat(path.join(directory, 'ggml-base.en.bin')).catch(() => null)), null, 'a partial must never be published under the real name');
});

test('no half-written model is ever visible under the real name', async () => {
  let directory = await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
  let fetchImpl = async () => ({
    ok: true,
    headers: new Map([['content-length', '100']]),
    body: { [Symbol.asyncIterator]: async function* () { yield Buffer.from('partial'); throw new Error('network died'); } },
  });
  await assert.rejects(() => downloadModel({ name: 'base.en', fileName: 'ggml-base.en.bin', url: modelURL('base.en'), directory, fetchImpl }), /network died/);
  assert.equal((await stat(path.join(directory, 'ggml-base.en.bin')).catch(() => null)), null, 'the real name must not exist while the file is incomplete');
  // The lock is released even on the failure path, so the next attempt is not blocked forever.
  assert.deepEqual((await readdir(directory)).filter((f) => f.endsWith('.lock')), [], 'a failed attempt must release its lock');
});

test('transcribing without the model reports the exact fix', async () => {
  let directory = await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
  let tool = new TranscribeTool({ modelDirectory: directory });
  let result = await tool._execute({ audio: '/tmp/whatever.ogg' });
  assert.equal(result.ok, false);
  assert.match(result.reason, /not downloaded/);
  assert.equal(result.suggestion.download, DEFAULT_MODEL);
  assert.ok(result.suggestion.sizeMB > 0);
});

// ---------------------------------------------------------------------------
// Regression: the SUCCESS path of the one agent-facing verb.
//
// Every other test above stops at a refusal, so the suite was green while a real call returned
// { ok: undefined, model, audio } — transcribeFile() is promise-shaped and transcribe() had lost
// its await. This drives the tool with a stub engine so the success path is actually covered,
// without needing whisper.cpp or a 75 MB model on the test host.
test('transcribe returns the transcript text from the engine, not an unawaited promise', async () => {
  let directory = await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
  let entry = MODELS[DEFAULT_MODEL];
  await writeFile(path.join(directory, entry.file), 'fake-weights');

  let bin = path.join(directory, 'fake-whisper');
  await writeFile(bin, '#!/bin/sh\necho " And so my fellow Americans."\nexit 0\n', { mode: 0o755 });

  let tool = new TranscribeTool({ modelDirectory: directory, env: { KIKX_WHISPER_BIN: bin } });
  let result = await tool._execute({ audio: '/tmp/jfk.wav' });

  assert.equal(result.ok, true, 'a successful transcription must report ok:true, not undefined');
  assert.equal(result.text, 'And so my fellow Americans.');
  assert.equal(result.model, DEFAULT_MODEL);
  assert.equal(result.audio, '/tmp/jfk.wav');
});

// The failure half of the same path: an engine error must surface as ok:false + a reason, so a
// caller is never handed the same shapeless object the missing-await bug produced.
test('a failing engine reports ok:false with a reason', async () => {
  let directory = await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
  let entry = MODELS[DEFAULT_MODEL];
  await writeFile(path.join(directory, entry.file), 'fake-weights');

  let bin = path.join(directory, 'fake-whisper');
  await writeFile(bin, '#!/bin/sh\necho "boom: bad model" 1>&2\nexit 1\n', { mode: 0o755 });

  let tool = new TranscribeTool({ modelDirectory: directory, env: { KIKX_WHISPER_BIN: bin } });
  let result = await tool._execute({ audio: '/tmp/jfk.wav' });

  assert.equal(result.ok, false);
  assert.match(result.reason, /bad model/);
});

test('listModels answers offline for every catalogue entry', async () => {
  let directory = await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
  let tool = new TranscribeTool({ modelDirectory: directory });
  let listed = await tool._execute({ listModels: true });
  assert.equal(listed.ok, true);
  assert.equal(listed.models.length, Object.keys(MODELS).length);
  assert.ok(listed.models.every((m) => m.present === false));
  assert.equal(listed.directory, directory);
});

// ---------------------------------------------------------------------------
// Regression: a present, valid model must survive a download attempt, whatever
// size the caller believes it is.
//
// The original bug was NOT that the comparison was wrong in isolation — it was that production
// handed the manager `mb * 1024 * 1024`, a rounded number that can never equal a real file. The
// old tests passed, because they passed `body.length` (an exact size production never produces).
// These tests pass what production actually passes, so the suite can no longer be green while the
// real call path destroys a valid model.
// ---------------------------------------------------------------------------

const { modelDownloadArgs } = await import('../src/core/transcribe/model-catalog.mjs');
const { sha256, assessPresentModel, parseContentRange, partialPath, lockPath } = await import('../src/core/transcribe/model-manager.mjs');
const { createHash } = await import('node:crypto');

function fakeResponse(body, { failAfterChunk = false, status = undefined, headers = null } = {}) {
  return {
    ok: true,
    ...(status ? { status } : {}),
    headers: headers ?? new Map([['content-length', String(body.length)]]),
    body: { [Symbol.asyncIterator]: async function* () { yield body; if (failAfterChunk) throw new Error('network died'); } },
  };
}

function digestOf(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

test('a valid present model is preserved when the caller passes a ROUNDED size (regression)', async () => {
  let directory = await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
  let body = Buffer.from('pretend-this-is-the-published-model');
  let realSha = digestOf(body);
  let target = path.join(directory, 'ggml-base.en.bin');
  await writeFile(target, body);

  // The rounded expectation the original code produced from `mb`.
  let rounded = MODELS['base.en'].mb * 1024 * 1024;
  assert.notEqual(rounded, body.length, 'the rounded size must differ, or this test proves nothing');

  let fetches = 0;
  let fetchImpl = async () => { fetches++; return fakeResponse(Buffer.from('12')); };

  let result = await downloadModel({
    name: 'base.en', fileName: 'ggml-base.en.bin', url: modelURL('base.en'), directory, fetchImpl,
    expectedBytes: rounded, expectedSha256: realSha,
  });

  assert.equal(result.downloaded, false, 'a valid model must not be re-downloaded because our own size label was rounded');
  assert.equal(fetches, 0, 'no network request may be made when the digest already proves the file');
  assert.equal((await stat(target)).size, body.length, 'the valid file must be byte-for-byte intact');
  assert.deepEqual(await readdir(directory), ['ggml-base.en.bin'], 'no temporary file may be left behind');
});

test('the tool derives its download expectations from the catalogue, never from mb', () => {
  for (let name of Object.keys(MODELS)) {
    let args = modelDownloadArgs(name);
    let entry = MODELS[name];
    assert.equal(args.expectedBytes, entry.bytes);
    assert.equal(args.expectedSha256, entry.sha256);
    assert.notEqual(args.expectedBytes, entry.mb * 1024 * 1024, `${name}: a rounded MiB label must never be used as a byte count`);
  }
});

test('every catalogue entry states an exact size and a 64-hex digest', () => {
  for (let entry of describeModels()) {
    assert.equal(typeof entry.bytes, 'number');
    assert.ok(Number.isInteger(entry.bytes) && entry.bytes > 0, `${entry.name}: bytes must be a positive integer`);
    assert.match(entry.sha256, /^[0-9a-f]{64}$/, `${entry.name}: sha256 must be lowercase hex`);
    assert.ok(entry.bytes / (1024 * 1024) > 1);
  }
});

test('a stale catalogue size with a digest match is still trusted, not discarded', async () => {
  let body = Buffer.from('x'.repeat(64));
  let directory = await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
  let target = path.join(directory, 'ggml-tiny.en.bin');
  await writeFile(target, body);
  let sha = await sha256(target);
  let verdict = await assessPresentModel({ path: target, bytes: 1 }, { expectedBytes: 999999, expectedSha256: sha });
  assert.equal(verdict.trusted, true, 'a digest hit wins over a size mismatch');
});

test('a file that cannot be checked is preserved rather than overwritten', async () => {
  let directory = await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
  let target = path.join(directory, 'ggml-base.en.bin');
  let body = Buffer.from('something-already-downloaded');
  await writeFile(target, body);
  let fetches = 0;
  let result = await downloadModel({
    name: 'base.en', fileName: 'ggml-base.en.bin', url: modelURL('base.en'), directory,
    fetchImpl: async () => { fetches++; return fakeResponse(Buffer.from('2')); },
    expectedBytes: 12345, // wrong size, and no digest to settle it
  });
  assert.equal(fetches, 0, 'an unverifiable-but-present model must not be re-fetched');
  assert.equal(result.downloaded, false);
  assert.equal(result.unverified, true);
  assert.equal((await stat(target)).size, body.length);
});

test('a digest miss DOES replace the file, because that is real corruption', async () => {
  let directory = await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
  let target = path.join(directory, 'ggml-base.en.bin');
  await writeFile(target, Buffer.from('corrupt'));
  let good = Buffer.from('the-real-published-bytes');
  let goodSha = digestOf(good);
  let result = await downloadModel({
    name: 'base.en', fileName: 'ggml-base.en.bin', url: modelURL('base.en'), directory,
    fetchImpl: async () => fakeResponse(good), expectedBytes: good.length, expectedSha256: goodSha,
  });
  assert.equal(result.downloaded, true);
  assert.equal(result.sha256, goodSha);
  assert.equal((await stat(target)).size, good.length);
});

test('bytes that fail the digest are never published under the real name', async () => {
  let directory = await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
  let target = path.join(directory, 'ggml-base.en.bin');
  await writeFile(target, Buffer.from('previous-good-model'));
  let before = (await stat(target)).size;
  await assert.rejects(() => downloadModel({
    name: 'base.en', fileName: 'ggml-base.en.bin', url: modelURL('base.en'), directory,
    fetchImpl: async () => fakeResponse(Buffer.from('tampered')),
    expectedBytes: 8, expectedSha256: 'f'.repeat(64),
  }), /failed verification/);
  assert.equal((await stat(target)).size, before, 'the previous file must be untouched after a verification failure');
  assert.deepEqual(await readdir(directory), ['ggml-base.en.bin'], 'the rejected download must not survive as a .part file');
});

// ---------------------------------------------------------------------------
// Resumable downloads
//
// The point of these tests is the part that is easy to get wrong: resuming must never trust the
// prefix. A prefix is a byte offset, not evidence. If the prefix is wrong, the published digest
// catches it and the bytes are discarded — so resume can never turn a bad download into a model.
// ---------------------------------------------------------------------------

test('Content-Range is parsed strictly, and an unknown total is allowed', () => {
  assert.deepEqual(parseContentRange('bytes 100-999/1000'), { start: 100, end: 999, total: 1000 });
  assert.deepEqual(parseContentRange('bytes 0-0/*'), { start: 0, end: 0, total: null });
  for (let bad of [null, '', 'bytes', 'items 1-2/3', 'bytes 5-4/10', 'bytes 1-2'])
    assert.deepEqual(parseContentRange(bad), { start: null, end: null, total: null }, `must reject "${bad}"`);
});

test('an interrupted download resumes with a Range request and verifies the assembled file', async () => {
  let directory = await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
  let body = Buffer.from('the-whole-published-model-of-many-bytes');
  let sha = digestOf(body);
  let cut = 12;

  // First attempt: deliver a prefix, then die.
  let first = async () => ({
    ok: true, status: 200,
    headers: new Map([['content-length', String(body.length)]]),
    body: { [Symbol.asyncIterator]: async function* () { yield body.subarray(0, cut); throw new Error('network died'); } },
  });
  await assert.rejects(() => downloadModel({
    name: 'base.en', fileName: 'ggml-base.en.bin', url: modelURL('base.en'), directory,
    fetchImpl: first, expectedBytes: body.length, expectedSha256: sha,
  }), /network died/);
  assert.equal((await stat(path.join(directory, 'ggml-base.en.bin.part'))).size, cut);

  // Second attempt: must ask for the REMAINDER, and the server answers 206.
  let requests = [];
  let second = async (url, options = {}) => {
    requests.push(options);
    let rest = body.subarray(cut);
    return {
      ok: true, status: 206,
      headers: new Map([
        ['content-range', `bytes ${cut}-${body.length - 1}/${body.length}`],
        ['content-length', String(rest.length)],
      ]),
      body: { [Symbol.asyncIterator]: async function* () { yield rest; } },
    };
  };
  let result = await downloadModel({
    name: 'base.en', fileName: 'ggml-base.en.bin', url: modelURL('base.en'), directory,
    fetchImpl: second, expectedBytes: body.length, expectedSha256: sha,
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers?.Range, `bytes=${cut}-`, 'the second attempt must ask only for the missing bytes');
  assert.equal(result.downloaded, true);
  assert.equal(result.resumedFrom, cut, 'the result must say it resumed rather than restarted');
  assert.equal(result.sha256, sha);
  assert.deepEqual(await readFile(path.join(directory, 'ggml-base.en.bin')), body, 'the assembled file must equal the published file');
  assert.deepEqual(await readdir(directory), ['ggml-base.en.bin'], 'no .part or .lock may survive a successful resume');
});

test('a server that ignores Range must not be spliced onto the existing prefix', async () => {
  let directory = await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
  let body = Buffer.from('whole-file-returned-despite-the-range-header');
  let sha = digestOf(body);
  let cut = 10;
  // A partial from a dead attempt, whose bytes are a genuine prefix.
  await writeFile(path.join(directory, 'ggml-base.en.bin.part'), body.subarray(0, cut));

  let requests = [];
  let fetchImpl = async (url, options = {}) => {
    requests.push(options);
    // 200 = "I do not do ranges", and the whole file again.
    return fakeResponse(body, { status: 200 });
  };
  let result = await downloadModel({
    name: 'base.en', fileName: 'ggml-base.en.bin', url: modelURL('base.en'), directory,
    fetchImpl, expectedBytes: body.length, expectedSha256: sha,
  });

  assert.equal(requests[0].headers?.Range, `bytes=${cut}-`, 'we did ask to resume');
  assert.equal(result.resumedFrom, 0, 'but a 200 means the answer is the whole file, so it is a restart');
  assert.equal((await stat(path.join(directory, 'ggml-base.en.bin'))).size, body.length, 'appending would have produced a file of double size');
  assert.deepEqual(await readFile(path.join(directory, 'ggml-base.en.bin')), body);
});

test('a 206 for the wrong range is not appended to either', async () => {
  let directory = await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
  let body = Buffer.from('published-bytes-for-a-range-mismatch-test');
  let sha = digestOf(body);
  let cut = 9;
  await writeFile(path.join(directory, 'ggml-base.en.bin.part'), body.subarray(0, cut));

  // The server answers 206 but starts at 0, not at our offset: it is not the range we asked for.
  let fetchImpl = async () => ({
    ok: true, status: 206,
    headers: new Map([['content-range', `bytes 0-${body.length - 1}/${body.length}`]]),
    body: { [Symbol.asyncIterator]: async function* () { yield body; } },
  });
  let result = await downloadModel({
    name: 'base.en', fileName: 'ggml-base.en.bin', url: modelURL('base.en'), directory,
    fetchImpl, expectedBytes: body.length, expectedSha256: sha,
  });
  assert.equal(result.resumedFrom, 0);
  assert.deepEqual(await readFile(path.join(directory, 'ggml-base.en.bin')), body);
});

test('a poisoned prefix is caught by the digest and deleted, never published', async () => {
  let directory = await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
  let body = Buffer.from('the-real-published-bytes-of-this-model');
  let sha = digestOf(body);
  let cut = 11;
  // Not a prefix of the published file — the resume path must not be able to publish this.
  await writeFile(path.join(directory, 'ggml-base.en.bin.part'), Buffer.from('CORRUPT!!!!'));

  let fetchImpl = async () => ({
    ok: true, status: 206,
    headers: new Map([['content-range', `bytes ${cut}-${body.length - 1}/${body.length}`]]),
    body: { [Symbol.asyncIterator]: async function* () { yield body.subarray(cut); } },
  });

  await assert.rejects(() => downloadModel({
    name: 'base.en', fileName: 'ggml-base.en.bin', url: modelURL('base.en'), directory,
    fetchImpl, expectedBytes: body.length, expectedSha256: sha,
  }), /failed verification/);

  assert.equal((await stat(path.join(directory, 'ggml-base.en.bin')).catch(() => null)), null, 'a poisoned assembly must never reach the real name');
  // Deleted, not kept: these bytes can never verify, so resuming them would fail forever.
  assert.deepEqual(await readdir(directory), [], 'a corrupt complete download must not be kept as a resumable partial');
});

test('a partial already at the published size is verified and published without any request', async () => {
  let directory = await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
  let body = Buffer.from('downloaded-but-never-published');
  let sha = digestOf(body);
  await writeFile(path.join(directory, 'ggml-base.en.bin.part'), body);

  let fetches = 0;
  let fetchImpl = async () => { fetches++; return fakeResponse(Buffer.from('nope')); };
  let result = await downloadModel({
    name: 'base.en', fileName: 'ggml-base.en.bin', url: modelURL('base.en'), directory,
    fetchImpl, expectedBytes: body.length, expectedSha256: sha,
  });
  assert.equal(fetches, 0, 'a complete partial must be finished offline, not re-downloaded');
  assert.equal(result.downloaded, true);
  assert.deepEqual(await readFile(path.join(directory, 'ggml-base.en.bin')), body);
});

test('a 416 means our offset does not line up, so the download restarts cleanly', async () => {
  let directory = await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
  let body = Buffer.from('restarted-from-zero-after-a-416');
  let sha = digestOf(body);
  await writeFile(path.join(directory, 'ggml-base.en.bin.part'), Buffer.from('stale'));

  let requests = [];
  let fetchImpl = async (url, options = {}) => {
    requests.push(options);
    if (requests.length === 1) return { ok: false, status: 416, headers: new Map() };
    return fakeResponse(body, { status: 200 });
  };
  let result = await downloadModel({
    name: 'base.en', fileName: 'ggml-base.en.bin', url: modelURL('base.en'), directory,
    fetchImpl, expectedBytes: body.length, expectedSha256: sha,
  });

  assert.equal(requests.length, 2, 'a 416 must be retried once from zero');
  assert.equal(requests[0].headers?.Range, 'bytes=5-');
  assert.equal(requests[1].headers?.Range, undefined, 'the retry must not send a range');
  assert.equal(result.downloaded, true);
  assert.deepEqual(await readFile(path.join(directory, 'ggml-base.en.bin')), body);
});

test('a partial longer than the published file is discarded, not resumed', async () => {
  let directory = await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
  let body = Buffer.from('short-file');
  let sha = digestOf(body);
  await writeFile(path.join(directory, 'ggml-base.en.bin.part'), Buffer.alloc(body.length + 5, 0x7a));

  let requests = [];
  let fetchImpl = async (url, options = {}) => { requests.push(options); return fakeResponse(body, { status: 200 }); };
  let result = await downloadModel({
    name: 'base.en', fileName: 'ggml-base.en.bin', url: modelURL('base.en'), directory,
    fetchImpl, expectedBytes: body.length, expectedSha256: sha,
  });
  assert.equal(requests[0].headers?.Range, undefined, 'an over-long partial cannot be a prefix, so there is nothing to resume');
  assert.equal(result.downloaded, true);
  assert.deepEqual(await readFile(path.join(directory, 'ggml-base.en.bin')), body);
});

test('two concurrent downloads cannot interleave into one partial', async () => {
  let directory = await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
  let body = Buffer.from('a-model');
  let target = path.join(directory, 'ggml-base.en.bin');
  // A live lock, as another process would hold it.
  await writeFile(lockPath(target), '999999');

  let fetches = 0;
  await assert.rejects(() => downloadModel({
    name: 'base.en', fileName: 'ggml-base.en.bin', url: modelURL('base.en'), directory,
    fetchImpl: async () => { fetches++; return fakeResponse(body); }, expectedBytes: body.length,
  }), /in progress/);
  assert.equal(fetches, 0, 'a held lock must stop the request before any bytes are written');

  // The lock is a liveness mechanism, not a trap: a stale one from a killed process is taken over.
  let long_ago = new Date(Date.now() - 7 * 60 * 60 * 1000);
  await utimes(lockPath(target), long_ago, long_ago);
  let result = await downloadModel({
    name: 'base.en', fileName: 'ggml-base.en.bin', url: modelURL('base.en'), directory,
    fetchImpl: async () => fakeResponse(body), expectedBytes: body.length,
  });
  assert.equal(result.downloaded, true, 'a stale lock must not block downloads forever');
  assert.deepEqual(await readdir(directory), ['ggml-base.en.bin']);
});

test('resume:false discards the partial and starts from zero', async () => {
  let directory = await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
  let body = Buffer.from('restart-me-from-the-beginning');
  let sha = digestOf(body);
  await writeFile(path.join(directory, 'ggml-base.en.bin.part'), Buffer.from('junk-prefix'));

  let requests = [];
  let fetchImpl = async (url, options = {}) => { requests.push(options); return fakeResponse(body, { status: 200 }); };
  let result = await downloadModel({
    name: 'base.en', fileName: 'ggml-base.en.bin', url: modelURL('base.en'), directory,
    fetchImpl, expectedBytes: body.length, expectedSha256: sha, resume: false,
  });
  assert.equal(requests[0].headers?.Range, undefined);
  assert.equal(result.resumedFrom, 0);
  assert.deepEqual(await readFile(path.join(directory, 'ggml-base.en.bin')), body);
});

test('the tool exposes partial progress and can force a restart', async () => {
  let directory = await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
  let body = Buffer.from('the-real-published-bytes');
  let sha = digestOf(body);
  let target = path.join(directory, 'ggml-base.en.bin');
  await writeFile(partialPath(target), body.subarray(0, 10));

  // A resumed download that cannot prove its bytes must not report success.
  let listed = await new TranscribeTool({ modelDirectory: directory })._execute({ listModels: true });
  let base = listed.models.find((m) => m.name === 'base.en');
  assert.equal(base.present, false);
  assert.equal(base.partialBytes, 10, 'listModels must show that a resume is available');
  assert.equal(base.resumable, true);

  let missing = await new TranscribeTool({ modelDirectory: directory })._execute({ audio: '/tmp/x.ogg', model: 'base.en' });
  assert.equal(missing.suggestion.partialBytes, 10, 'the fix instruction must mention the partial');

  // restartDownload forces a fresh fetch (no Range header), proving the flag reaches the manager.
  let requests = [];
  let tool = new TranscribeTool({
    modelDirectory: directory,
    fetchImpl: async (url, options = {}) => { requests.push(options); return fakeResponse(body, { status: 200 }); },
  });
  await tool._execute({ download: 'base.en', restartDownload: true }).catch(() => {});
  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers?.Range, undefined, 'restartDownload must not resume');
});
