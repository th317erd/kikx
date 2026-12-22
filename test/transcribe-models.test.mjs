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
