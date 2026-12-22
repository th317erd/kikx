'use strict';

// =============================================================================
// Download, verify, and locate whisper models
// =============================================================================
// The only place a model may be written. Three rules, all of them because a model file is a
// multi-hundred-megabyte binary from the network:
//
//   1. Download to a temporary name in the SAME directory and rename when complete. A half-written
//      model that looks present is worse than no model: whisper-cli will happily load it and
//      produce nonsense.
//   2. Never overwrite a file that already verifies. Re-downloading 1.6 GB because a caller did not
//      check is a self-inflicted outage.
//   3. Report progress as bytes, not percentages invented from a size we guessed. A catalogue size
//      is a hint; Content-Length is the fact.

import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

export function defaultModelDirectory() {
  let base = process.env.KIKX_TRANSCRIBE_MODEL_DIR;
  if (base) return base;
  let home = process.env.HOME || process.env.USERPROFILE || '.';
  return path.join(home, '.cache', 'kikx', 'whisper');
}

export function modelPath(name, { directory = defaultModelDirectory(), fileName } = {}) {
  return path.join(directory, fileName);
}

async function sha256(file) {
  let digest = createHash('sha256');
  let stream = (await import('node:fs')).createReadStream(file);
  for await (let chunk of stream) digest.update(chunk);
  return digest.digest('hex');
}

// Returns { present, path, bytes } without touching the network. This is what a status call uses:
// "do I have to download anything" must be answerable offline.
export async function inspectModel({ name, fileName, directory = defaultModelDirectory() }) {
  let target = modelPath(name, { directory, fileName });
  if (!existsSync(target)) return { present: false, path: target, bytes: 0 };
  try {
    let info = await stat(target);
    return { present: info.isFile() && info.size > 0, path: target, bytes: info.size };
  } catch {
    return { present: false, path: target, bytes: 0 };
  }
}

// Downloads one model. `onProgress({ received, total })` is advisory; the return value is the
// truth: { downloaded, path, bytes, sha256 }.
export async function downloadModel({ name, fileName, url, directory = defaultModelDirectory(),
  fetchImpl = globalThis.fetch, expectedBytes = null, onProgress = null, signal = null } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('downloadModel requires fetch');
  await mkdir(directory, { recursive: true });

  let existing = await inspectModel({ name, fileName, directory });
  // A size match is the cheap check. A full digest of a 1.6 GB file on every start is not worth
  // the seconds it costs; the digest is available on request (verifyModel) for an operator who
  // wants certainty.
  if (existing.present && (!expectedBytes || existing.bytes === expectedBytes))
    return { downloaded: false, ...existing, reason: 'already present' };

  let target = existing.path;
  let temporary = `${target}.part-${process.pid}`;
  let response = await fetchImpl(url, signal ? { signal } : {});
  if (!response?.ok) throw new Error(`model download failed: HTTP ${response?.status}`);
  let total = Number(response.headers?.get?.('content-length') ?? 0) || expectedBytes || null;

  let received = 0;
  let out = createWriteStream(temporary, { mode: 0o600 });
  try {
    if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
      for await (let chunk of response.body) {
        received += chunk.length;
        if (!out.write(chunk)) await new Promise((resolve) => out.once('drain', resolve));
        onProgress?.({ received, total });
      }
    } else {
      let buffer = Buffer.from(await response.arrayBuffer());
      received = buffer.length;
      out.write(buffer);
      onProgress?.({ received, total });
    }
  } catch (error) {
    out.destroy();
    await rm(temporary, { force: true });
    throw error;
  }
  await new Promise((resolve, reject) => out.end((error) => (error ? reject(error) : resolve())));

  let info = await stat(temporary);
  if (!info.size) {
    await rm(temporary, { force: true });
    throw new Error('model download produced an empty file');
  }
  // Atomic publish: a caller that sees the final name sees a complete file.
  await rename(temporary, target);
  return { downloaded: true, path: target, bytes: info.size, sha256: await sha256(target) };
}

// Explicit verification, for an operator or a test: re-hash a present model and compare.
export async function verifyModel({ name, fileName, directory = defaultModelDirectory(), expectedSha256 }) {
  let found = await inspectModel({ name, fileName, directory });
  if (!found.present) return { verified: false, reason: 'not present', path: found.path };
  let digest = await sha256(found.path);
  return { verified: digest === expectedSha256, path: found.path, sha256: digest, bytes: found.bytes };
}
