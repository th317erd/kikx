'use strict';

// What is worth testing here is everything that does not need a 142 MB download:
//   - the catalogue refuses names it does not know (a name is a filesystem path segment)
//   - URLs are built from the catalogue, never from caller input
//   - a download never leaves a half-written model under the real name
//   - a present model is not re-downloaded
//   - a missing model is reported with the exact instruction that would fix it
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, stat, readdir } from 'node:fs/promises';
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
  // No .part files survive a successful publish.
  let files = await readdir(directory);
  assert.deepEqual(files, ['ggml-base.en.bin']);

  let second = await downloadModel({ name: 'base.en', fileName: 'ggml-base.en.bin', url: modelURL('base.en'), directory, fetchImpl, expectedBytes: body.length });
  assert.equal(second.downloaded, false, 'a verified model must not be downloaded again');
  assert.equal(calls, 1);
});

test('a failed download leaves nothing behind', async () => {
  let directory = await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
  let fetchImpl = async () => ({ ok: true, body: { [Symbol.asyncIterator]: async function* () { yield Buffer.from('x'); throw new Error('network died'); } } });
  await assert.rejects(() => downloadModel({ name: 'base.en', fileName: 'ggml-base.en.bin', url: modelURL('base.en'), directory, fetchImpl }), /network died/);
  let files = await readdir(directory);
  assert.deepEqual(files, [], 'a partial model must never be left behind');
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
const { sha256, assessPresentModel } = await import('../src/core/transcribe/model-manager.mjs');
const { createHash } = await import('node:crypto');

function fakeResponse(body, { failAfterChunk = false } = {}) {
  return {
    ok: true,
    headers: new Map([['content-length', String(body.length)]]),
    body: { [Symbol.asyncIterator]: async function* () { yield body; if (failAfterChunk) throw new Error('network died'); } },
  };
}

test('a valid present model is preserved when the caller passes a ROUNDED size (regression)', async () => {
  let directory = await mkdtemp(path.join(tmpdir(), 'kikx-transcribe-'));
  let body = Buffer.from('pretend-this-is-the-published-model');
  let realSha = createHash('sha256').update(body).digest('hex');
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
  let goodSha = createHash('sha256').update(good).digest('hex');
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
