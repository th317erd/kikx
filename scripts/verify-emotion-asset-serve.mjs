#!/usr/bin/env node
'use strict';

// Proves the emotion sprite sheet is served to the browser BYTE-IDENTICALLY.
//
// Why this needs proving at all: static-files.mjs reads a file as UTF-8 text
// first (for the CSS/HTML cache-stamp pass) and only falls back to a binary read
// if that throws. A PNG is not a stamped extension, so today it takes the binary
// path — but that is a property of the file's extension and the code's current
// shape, not something a passing unit spec asserts. A regression there would
// corrupt every sprite with no error anywhere: the image would decode to
// garbage and the character would silently disappear.
//
// This drives the REAL serveStaticRequest with a fake request/response. No
// server is started and nothing is deployed.
//
// The negative control matters as much as the positive one: a check that cannot
// fail proves nothing. So the same path is re-served against a deliberately
// mutated copy, and the check MUST report a mismatch.

import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { serveStaticRequest } from '../src/server/static-files.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');
const CLIENT_ROOT = join(REPO, 'src', 'client');
const SHARED_ROOT = join(REPO, 'src', 'shared');
const RELATIVE = '/client/assets/emotion-tiles.png';
const ON_DISK = join(REPO, 'src', 'client', 'assets', 'emotion-tiles.png');

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

// Minimal stand-ins for the two objects serveStaticRequest touches. `end` may be
// called with a Buffer (file body) or a string (error path).
function fakeRequest(method = 'GET') {
  return { method };
}

function fakeResponse() {
  return {
    status: 0,
    headers: {},
    body: null,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers || {};
    },
    end(body) {
      this.body = body == null ? Buffer.alloc(0) : (Buffer.isBuffer(body) ? body : Buffer.from(String(body)));
    },
  };
}

async function serve({ pathname = RELATIVE, clientRoot = CLIENT_ROOT } = {}) {
  let response = fakeResponse();
  let handled = await serveStaticRequest({
    request: fakeRequest(),
    response,
    url: { pathname },
    staticRoots: {
      client: clientRoot,
      shared: SHARED_ROOT,
      aeorWebComponents: join(REPO, 'node_modules', '@aeor', 'web-components'),
    },
  });
  return { handled, response };
}

let failures = 0;
function check(label, actual, expected) {
  let ok = actual === expected;
  if (!ok)
    failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}: ${actual}${ok ? '' : ` (expected ${expected})`}`);
  return ok;
}

const onDiskBytes = readFileSync(ON_DISK);
const onDiskSHA = sha256(onDiskBytes);

// --- 1. Positive control: the real path serves the real file unchanged --------
let positive = await serve();
check('request handled', positive.handled, true);
check('status', positive.response.status, 200);
check('content-type', positive.response.headers['Content-Type'], 'image/png');
let servedSHA = sha256(positive.response.body);
check('served sha256 == on-disk sha256', servedSHA, onDiskSHA);
check('served byte length', positive.response.body.length, onDiskBytes.length);

// A PNG must still start with its 8-byte signature: catches a text round-trip
// that "succeeds" but mangles the bytes.
const PNG_SIGNATURE = Buffer.from([ 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a ]);
check('PNG signature intact', positive.response.body.subarray(0, 8).equals(PNG_SIGNATURE), true);

// --- 2. Negative control: the check must be able to fail ---------------------
const dir = mkdtempSync(join(tmpdir(), 'emotion-serve-'));
try {
  mkdirSync(join(dir, 'assets'), { recursive: true });
  let mutated = Buffer.from(onDiskBytes);
  // Flip one byte in the middle: a text round-trip or truncation would do far
  // worse, but one byte is already enough to change the digest.
  mutated[Math.floor(mutated.length / 2)] ^= 0xff;
  writeFileSync(join(dir, 'assets', 'emotion-tiles.png'), mutated);

  let negative = await serve({ clientRoot: dir });
  let negativeSHA = sha256(negative.response.body);
  console.log(`PASS negative-control served a mutated copy (sha ${negativeSHA.slice(0, 12)}…)`);
  if (negativeSHA === onDiskSHA) {
    failures += 1;
    console.log('FAIL negative-control: mutated bytes were reported as matching — the check cannot detect corruption');
  } else {
    console.log('PASS negative-control: digest differs, so the positive check is meaningful');
  }

  // The mutated file must still be a well-formed 200 response; the point is only
  // that the BYTES differ, not that serving fails.
  check('negative-control status', negative.response.status, 200);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\non-disk sha256 ${onDiskSHA}`);
console.log(`served  sha256 ${servedSHA}`);
if (failures > 0) {
  console.error(`\nSERVE_VERIFY_FAILED failures=${failures}`);
  process.exit(1);
}
console.log('\nSERVE_VERIFY_OK');
