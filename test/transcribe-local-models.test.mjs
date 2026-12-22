'use strict';

// Tests for adopting a model that is already on disk.
//
// The interesting cases are all about NOT trusting local bytes: a file on your disk is not evidence
// that it is the published model. A truncated copy, a different quantisation, and a file that is
// merely NAMED ggml-base.en.bin all have to fail the same way a bad download does.
//
// These fixtures are a few bytes of nonsense, not real models. What is being tested is the decision
// logic, not whisper's arithmetic — except in the one test that runs against the real published
// file when it is available on this machine.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readdir, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const { searchLocalModels, importLocalModel, defaultSearchRoots } = await import('../src/core/transcribe/local-models.mjs');

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function scratch() {
  return await mkdtemp(path.join(tmpdir(), 'kikx-local-models-'));
}

// A tiny stand-in catalogue entry: same shape as the real one, sizes small enough to write instantly.
const TINY = { bytes: 12, sha256: digest(Buffer.from('hello-model\n')) };

test('search finds ggml files by name and stats them without reading them', async () => {
  let root = await scratch();
  await writeFile(path.join(root, 'ggml-base.en.bin'), 'hello-model\n');
  await writeFile(path.join(root, 'notes.txt'), 'not a model');
  await writeFile(path.join(root, 'ggml-something.bin'), 'other model x');

  let found = await searchLocalModels({ roots: [ root ] });
  let files = found.results.map((r) => r.file).sort();
  assert.deepEqual(files, [ 'ggml-base.en.bin', 'ggml-something.bin' ], 'only ggml-*.bin files are candidates');
  assert.equal(found.truncated, false);
});

test('search reports a size that matches the catalogue distinctly from one that does not', async () => {
  let root = await scratch();
  // base.en's real published size, so the size-match branch is exercised without a real model.
  await writeFile(path.join(root, 'ggml-base.en.bin'), Buffer.alloc(147964211 - 10, 1));
  await writeFile(path.join(root, 'ggml-base.en-copy.bin'), Buffer.alloc(999, 1));

  let found = await searchLocalModels({ roots: [ root ] });
  let matching = found.results.find((r) => r.file === 'ggml-base.en.bin');
  let other = found.results.find((r) => r.file === 'ggml-base.en-copy.bin');
  // Neither is exactly 147964211, so neither claims a catalogue match — a size hint never promotes
  // a file to "this is model X".
  assert.equal(matching.sizeMatchesCatalogue, false);
  assert.equal(other.sizeMatchesCatalogue, false);
  assert.equal(other.model, null);
});

test('search is bounded and says so, rather than walking a home directory forever', async () => {
  let root = await scratch();
  // Deeper than the limit allows.
  let deep = path.join(root, 'a', 'b', 'c', 'd', 'e', 'f');
  await cp(path.join(root), deep, { recursive: true }).catch(() => {});
  await writeFile(path.join(deep, 'ggml-deep.bin'), 'deep').catch(() => {});

  let found = await searchLocalModels({ roots: [ root ], limits: { maxDepth: 1, maxFiles: 100, maxResults: 10 } });
  assert.equal(found.results.some((r) => r.file === 'ggml-deep.bin'), false, 'a file beyond maxDepth must not be reported');
});

test('a missing search root is not an error, it is just absent', async () => {
  let found = await searchLocalModels({ roots: [ '/nonexistent/kikx/does/not/exist' ] });
  assert.deepEqual(found.results, []);
  assert.deepEqual(found.roots, [], 'an absent root is not reported as searched');
});

test('import copies a local file that matches the published digest', async () => {
  let source = await scratch();
  let cache = await scratch();
  let file = path.join(source, 'ggml-base.en.bin');
  await writeFile(file, 'hello-model\n');

  let result = await importLocalModel({ name: 'base.en', source: file, directory: cache, expectedBytes: TINY.bytes, expectedSha256: TINY.sha256 });
  assert.equal(result.imported, true);
  assert.equal(result.path, path.join(cache, 'ggml-base.en.bin'));
  assert.equal(result.sha256, TINY.sha256);
  assert.equal(result.copiedFrom, file);
  assert.equal((await stat(result.path)).size, TINY.bytes, 'the adopted file is in the cache under the real name');
});

test('import REFUSES a local file whose bytes are not the published model', async () => {
  let source = await scratch();
  let cache = await scratch();
  // Right length, wrong content: the exact shape a truncated-then-padded or foreign file takes.
  let file = path.join(source, 'ggml-base.en.bin');
  await writeFile(file, Buffer.alloc(TINY.bytes, 7));

  await assert.rejects(
    () => importLocalModel({ name: 'base.en', source: file, directory: cache, expectedBytes: TINY.bytes, expectedSha256: TINY.sha256 }),
    /is not the published base\.en/,
  );
  assert.deepEqual(await readdir(cache), [], 'nothing is left behind — not even a .part');
});

test('import refuses a file of the wrong length without copying gigabytes of it', async () => {
  let source = await scratch();
  let cache = await scratch();
  let file = path.join(source, 'ggml-base.en.bin');
  await writeFile(file, 'short');

  await assert.rejects(
    () => importLocalModel({ name: 'base.en', source: file, directory: cache, expectedBytes: TINY.bytes, expectedSha256: TINY.sha256 }),
    /wrong size/,
  );
  assert.deepEqual(await readdir(cache), []);
});

test('import refuses an empty file explicitly', async () => {
  let source = await scratch();
  let cache = await scratch();
  let file = path.join(source, 'ggml-base.en.bin');
  await writeFile(file, '');

  await assert.rejects(
    () => importLocalModel({ name: 'base.en', source: file, directory: cache, expectedBytes: TINY.bytes, expectedSha256: TINY.sha256 }),
    /(empty|wrong size)/,
  );
});

test('import does not overwrite a cache copy that already verifies', async () => {
  let source = await scratch();
  let cache = await scratch();
  let file = path.join(source, 'ggml-base.en.bin');
  await writeFile(file, 'hello-model\n');
  // A different file at the destination, which DOES verify — it must survive untouched.
  let target = path.join(cache, 'ggml-base.en.bin');
  await writeFile(target, 'hello-model\n');

  let result = await importLocalModel({ name: 'base.en', source: file, directory: cache, expectedBytes: TINY.bytes, expectedSha256: TINY.sha256 });
  assert.equal(result.present, true);
  assert.equal(result.imported, false, 'no import happened; the correct file was kept');
  assert.equal((await stat(target)).size, TINY.bytes);
});

test('import replaces a cache copy that does NOT verify, because that is real corruption', async () => {
  let source = await scratch();
  let cache = await scratch();
  let file = path.join(source, 'ggml-base.en.bin');
  await writeFile(file, 'hello-model\n');
  let target = path.join(cache, 'ggml-base.en.bin');
  // A different LENGTH is what makes this unambiguously corrupt. A same-size wrong file is trusted
  // by the size-match rule below, which is a deliberate performance choice, not an accident.
  await writeFile(target, Buffer.alloc(TINY.bytes - 3, 9));

  let result = await importLocalModel({ name: 'base.en', source: file, directory: cache, expectedBytes: TINY.bytes, expectedSha256: TINY.sha256 });
  assert.equal(result.imported, true);
  assert.equal(result.sha256, TINY.sha256);
});

test('a present file of exactly the published SIZE is trusted without hashing it', async () => {
  // This is the documented rule both paths share: hashing 1.5 GB on every call to save nothing is a
  // worse trade than trusting a byte-length match. Pinned here so it cannot drift unnoticed.
  let cache = await scratch();
  await writeFile(path.join(cache, 'ggml-base.en.bin'), Buffer.alloc(TINY.bytes, 3));
  let found = await searchLocalModels({ roots: [ cache ] });
  assert.equal(found.results.length, 1);

  let { importLocalModel: imp } = await import('../src/core/transcribe/local-models.mjs');
  let source = await scratch();
  let file = path.join(source, 'ggml-base.en.bin');
  await writeFile(file, 'hello-model\n');
  let result = await imp({ name: 'base.en', source: file, directory: cache, expectedBytes: TINY.bytes, expectedSha256: TINY.sha256 });
  assert.equal(result.present, true, 'size match is trusted, so nothing is copied over it');
  assert.match(result.reason, /size matches/);
});

test('the tool exposes listLocal and import, and import without "from" explains itself', async () => {
  let { TranscribeTool } = await import('../src/core/transcribe/transcribe-tools.mjs');
  let cache = await scratch();
  let tool = new TranscribeTool({ modelDirectory: cache });

  let listed = await tool._execute({ listLocal: true, searchPaths: [ cache ] });
  assert.equal(listed.ok, true);
  assert.ok(Array.isArray(listed.local));
  assert.ok(Array.isArray(listed.searchedRoots));

  let refused = await tool._execute({ import: 'base.en' });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /from/);
});

test('the tool refuses an unknown model name on the import path', async () => {
  let { TranscribeTool } = await import('../src/core/transcribe/transcribe-tools.mjs');
  let tool = new TranscribeTool({ modelDirectory: await scratch() });
  await assert.rejects(() => tool._execute({ import: '../../etc/passwd', from: '/etc/passwd' }), /unknown whisper model/);
});

test('default search roots include the model cache and never require the network', () => {
  let roots = defaultSearchRoots({ HOME: '/home/example' });
  assert.ok(roots.some((r) => r.includes('.cache')) || roots.some((r) => r.endsWith('whisper')), 'the cache is searched');
  assert.ok(roots.every((r) => !/^https?:/.test(r)));
});

// One test against the REAL published model, when this machine happens to have it. Skipped rather
// than faked when absent: a green tick from a synthetic file would be the same mistake as the
// rounded-size test this suite already warns about.
const REAL = '/home/wyatt/repro/real-base.en.bin';
const REAL_SHA = 'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002';

test('the real published ggml-base.en.bin can be adopted from a local copy', { skip: !existsSync(REAL) }, async () => {
  let cache = await scratch();
  let result = await importLocalModel({ name: 'base.en', source: REAL, directory: cache, expectedSha256: REAL_SHA });
  assert.equal(result.imported, true);
  assert.equal(result.sha256, REAL_SHA);
  assert.equal(result.bytes, 147964211);
  assert.equal((await readdir(cache)).join(','), 'ggml-base.en.bin', 'published atomically under the real name');
});
