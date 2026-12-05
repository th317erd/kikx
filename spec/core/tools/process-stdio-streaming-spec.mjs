import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';

import { ProcessStore } from '../../../src/core/tools/process-manager-store.mjs';
import { AeorDBClient } from '../../../src/core/aeordb/aeordb-client.mjs';

// Why this spec exists
// --------------------
// Persisting a process's stdio used to read the whole live file into a JS string
// and hand that string to fetch. Measured on this host with a 200 MB stdout: the
// serving process peaked 614 MB higher (3.07x the output) and kept it. Output
// size is chosen by whatever a child command prints, so that cost had no ceiling.
//
// These tests stand up a real HTTP endpoint that streams the request body, so the
// upload path is exercised for real. Nothing here talks to the shared AeorDB.

async function makeStubServer() {
  let state = {
    puts: [],
    bodyHash: null,
    bodyBytes: 0,
    contentLength: null,
    chunked: null,
  };
  let server = http.createServer(async (req, res) => {
    if (req.method === 'PUT') {
      let hash = crypto.createHash('sha256');
      let bytes = 0;
      for await (let piece of req) {
        hash.update(piece);
        bytes += piece.length;
      }
      state.puts.push(req.url);
      state.bodyHash = hash.digest('hex');
      state.bodyBytes = bytes;
      state.contentLength = req.headers['content-length'] ?? null;
      state.chunked = req.headers['transfer-encoding'] === 'chunked';
    } else {
      for await (let _piece of req) { /* drain */ }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    state,
    baseURL: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function makeStdioFile(dir, name, bytes, fill = 0x61) {
  let file = path.join(dir, name);
  let chunk = Buffer.alloc(1024 * 1024, fill);
  let fd = fs.openSync(file, 'w');
  try {
    let remaining = bytes;
    while (remaining > 0) {
      let size = Math.min(remaining, chunk.length);
      fs.writeSync(fd, chunk, 0, size);
      remaining -= size;
    }
  } finally {
    fs.closeSync(fd);
  }

  return file;
}

async function digestOfFile(file) {
  let hash = crypto.createHash('sha256');
  for await (let piece of fs.createReadStream(file, { highWaterMark: 1024 * 1024 }))
    hash.update(piece);

  return hash.digest('hex');
}

test('saveStream uploads the exact bytes a child produced', async () => {
  let stub = await makeStubServer();
  let dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kikx-stdio-spec-'));
  try {
    let stdoutPath = await makeStdioFile(dir, 'stdout.txt', 8 * 1024 * 1024 + 123);
    let sourceDigest = await digestOfFile(stdoutPath);

    let store = new ProcessStore({ db: new AeorDBClient({ baseURL: stub.baseURL, token: 'stub' }) });
    await store.saveStream(stdoutPath, '/files/kikx/sessions/s/demo.stdout.txt');

    assert.equal(stub.state.puts.length, 1, 'exactly one upload');
    assert.equal(stub.state.bodyBytes, fs.statSync(stdoutPath).size, 'every byte must be delivered');
    assert.equal(stub.state.bodyHash, sourceDigest, 'the durable copy must be byte-identical');
    // A declared length keeps the request off chunked transfer, which some
    // proxies reject on PUT.
    assert.equal(stub.state.chunked, false, 'the upload must declare Content-Length');
    assert.equal(stub.state.contentLength, String(fs.statSync(stdoutPath).size));
  } finally {
    await stub.close();
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('saveStream does not hold the file in memory while uploading (and the old shape does)', async () => {
  // The sink runs in its OWN process. An earlier version of this test hosted the
  // sink in the measured process, and the server's receive buffers showed up as
  // "cost of uploading" -- it made streaming look like it grew by more than the
  // file. One process uploads, another receives.
  let dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kikx-stdio-spec-'));
  let sink = null;
  try {
    let sinkFile = path.join(dir, 'sink.mjs');
    let measureFile = path.join(dir, 'measure.mjs');
    await fsp.writeFile(sinkFile, SINK_SOURCE, 'utf8');
    await fsp.writeFile(measureFile, MEMORY_HELPER_SOURCE, 'utf8');

    sink = spawn(process.execPath, [ sinkFile ], { stdio: [ 'ignore', 'pipe', 'inherit' ] });
    let port = await new Promise((resolve, reject) => {
      let buffer = '';
      let timer = setTimeout(() => reject(new Error(`sink did not report a port: ${buffer}`)), 20000);
      sink.stdout.on('data', (chunk) => {
        buffer += chunk.toString();
        let match = /PORT (\d+)/.exec(buffer);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
      sink.on('error', reject);
    });

    let run = (mode, sizeMb) => {
      let child = spawnSync(
        process.execPath,
        [ '--expose-gc', measureFile, path.resolve('.'), String(sizeMb), mode, String(port) ],
        { cwd: process.cwd(), encoding: 'utf8', timeout: 180000 },
      );
      assert.equal(child.status, 0, `${mode} measurement child failed: ${child.stderr}`);
      return JSON.parse(child.stdout.trim().split('\n').pop());
    };

    // The hazard is not a constant overhead -- it is growth that tracks the file.
    // So measure the same operation at two sizes and assert the INCREMENTAL cost
    // is small: a whole-file read would add roughly one file's worth between
    // them, a stream adds a fraction.
    let smallMb = 48;
    let largeMb = 192;
    let small = run('stream', smallMb);
    let large = run('stream', largeMb);
    let wholeFile = run('whole', largeMb);

    let extraBytesMb = largeMb - smallMb;
    let extraGrowthMb = large.growthMb - small.growthMb;

    assert.ok(extraGrowthMb < extraBytesMb / 4,
      `${extraBytesMb} MB more output must not cost ${extraGrowthMb} MB more memory (was ${small.growthMb} MB at ${smallMb} MB, ${large.growthMb} MB at ${largeMb} MB)`);
    // The control: the removed shape grows with the file, so it must clear the
    // same bar the streaming path is held to. If it did not, this test would
    // prove nothing about streaming.
    assert.ok(wholeFile.growthMb > largeMb,
      `a whole-file read must cost more than the file itself, else the control proves nothing: grew ${wholeFile.growthMb} MB for ${largeMb} MB`);
    assert.equal(large.deliveredBytes, largeMb * 1024 * 1024,
      `the sink must receive every byte, got ${large.deliveredBytes}`);
  } finally {
    sink?.kill('SIGKILL');
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('saveStdio persists both streams through the streaming path', async () => {
  let stub = await makeStubServer();
  let dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kikx-stdio-spec-'));
  try {
    let stdoutPath = await makeStdioFile(dir, 'stdout.txt', 3 * 1024 * 1024, 0x61);
    let stderrPath = await makeStdioFile(dir, 'stderr.txt', 1024, 0x62);
    let store = new ProcessStore({ db: new AeorDBClient({ baseURL: stub.baseURL, token: 'stub' }) });

    await store.saveStdio({
      id: 'proc-spec',
      processID: 'proc-spec',
      sessionID: 'ses-spec',
      stdoutPath,
      stderrPath,
    });

    assert.equal(stub.state.puts.length, 2, 'stdout and stderr are both persisted');
    assert.ok(stub.state.puts.some((p) => p.includes('proc-spec.stdout.txt')));
    assert.ok(stub.state.puts.some((p) => p.includes('proc-spec.stderr.txt')));
  } finally {
    await stub.close();
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('saveStream falls back to a whole-file put when the client cannot stream', async () => {
  // Embedders may supply a client without putFileStream; they must still get a
  // working (if more expensive) copy rather than an exception.
  let dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kikx-stdio-spec-'));
  try {
    let stdoutPath = await makeStdioFile(dir, 'stdout.txt', 4096);
    let puts = [];
    let store = new ProcessStore({
      db: {
        async putFile(p, content) {
          puts.push({ p, bytes: Buffer.byteLength(content) });
        },
      },
    });

    await store.saveStream(stdoutPath, '/files/kikx/sessions/s/fallback.stdout.txt');
    assert.equal(puts.length, 1);
    assert.equal(puts[0].bytes, 4096, 'the fallback must still copy the whole file');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('saveStream writes an empty copy for a stream that never produced output', async () => {
  let stub = await makeStubServer();
  let dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kikx-stdio-spec-'));
  try {
    let emptyPath = await makeStdioFile(dir, 'stdout.txt', 0);
    let store = new ProcessStore({ db: new AeorDBClient({ baseURL: stub.baseURL, token: 'stub' }) });

    await store.saveStream(emptyPath, '/files/kikx/sessions/s/empty.stdout.txt');
    assert.equal(stub.state.puts.length, 1, 'an empty stream is still recorded');
    assert.equal(stub.state.bodyBytes, 0);
  } finally {
    await stub.close();
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('saveStream tolerates a stdio file that no longer exists', async () => {
  let stub = await makeStubServer();
  let dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kikx-stdio-spec-'));
  try {
    let store = new ProcessStore({ db: new AeorDBClient({ baseURL: stub.baseURL, token: 'stub' }) });
    await store.saveStream(path.join(dir, 'missing.txt'), '/files/kikx/sessions/s/missing.stdout.txt');
    assert.equal(stub.state.puts.length, 1, 'a missing live file must not abort persistence');
    assert.equal(stub.state.bodyBytes, 0);
  } finally {
    await stub.close();
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

// The child that actually measures. Kept as source so the test carries its own
// instrument: file creation, a real loopback HTTP sink, both persistence shapes.
const SINK_SOURCE = `
import http from 'node:http';

const server = http.createServer(async (req, res) => {
  // Per-request count: the same sink serves several uploads in one test, and a
  // cumulative counter would let a delivery assertion read someone else's bytes.
  let bytes = 0;
  for await (const piece of req)
    bytes += piece.length;

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, bytes }));
});
server.listen(0, '127.0.0.1', () => process.stdout.write('PORT ' + server.address().port + '\\n'));
`;

const MEMORY_HELPER_SOURCE = `
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const REPO = process.argv[2];
const SIZE_MB = Number(process.argv[3]);
const MODE = process.argv[4];
const PORT = Number(process.argv[5]);
const MB = 1024 * 1024;
const { ProcessStore } = await import(path.join(REPO, 'src/core/tools/process-manager-store.mjs'));
const { AeorDBClient } = await import(path.join(REPO, 'src/core/aeordb/aeordb-client.mjs'));

const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kikx-stdio-mem-'));
const file = path.join(dir, 'stdout.txt');
{
  const chunk = Buffer.alloc(MB, 0x61);
  const fd = fs.openSync(file, 'w');
  for (let i = 0; i < SIZE_MB; i++)
    fs.writeSync(fd, chunk);
  fs.closeSync(fd);
}

const client = new AeorDBClient({ baseURL: 'http://127.0.0.1:' + PORT, token: 'stub' });
const store = new ProcessStore({ db: client });

global.gc(); global.gc();
const before = process.memoryUsage().rss;
let peak = before;
const timer = setInterval(() => {
  const rss = process.memoryUsage().rss;
  if (rss > peak) peak = rss;
}, 2);

let response;
if (MODE === 'whole') {
  // The shape this change removed: whole file as one string, then a second
  // encoded copy made by fetch.
  const content = await fsp.readFile(file, 'utf8');
  response = await client.putFile('/files/kikx/sessions/s/whole.stdout.txt', content, { contentType: 'text/plain; charset=utf-8' });
} else {
  // The shape this change introduced: one chunk in flight, piped to the socket.
  response = await store.saveStream(file, '/files/kikx/sessions/s/stream.stdout.txt');
}

clearInterval(timer);
const after = process.memoryUsage().rss;
if (after > peak) peak = after;
await fsp.rm(dir, { recursive: true, force: true });

let deliveredBytes = null;
try { deliveredBytes = JSON.parse(response)?.bytes ?? null; } catch (_error) {}

console.log(JSON.stringify({
  mode: MODE,
  sizeMb: SIZE_MB,
  growthMb: +((peak - before) / MB).toFixed(1),
  deliveredBytes,
}));
`;
