'use strict';

// =============================================================================
// Download, verify, and locate whisper models
// =============================================================================
// The only place a model may be written. Four rules, all of them because a model file is a
// multi-hundred-megabyte binary from the network:
//
//   1. Download to a temporary name in the SAME directory and rename when complete. A half-written
//      model that looks present is worse than no model: whisper-cli will happily load it and
//      produce nonsense.
//   2. Never overwrite a file that already verifies. Re-downloading 1.6 GB because a caller did not
//      check is a self-inflicted outage — and overwriting a file that was already correct is data
//      loss, not a repair.
//   3. A size mismatch is NOT evidence of corruption. It is evidence that one of the two numbers is
//      wrong, and it is usually ours: a catalogue figure rounded to a human-readable "142 MiB"
//      (142*1024*1024 = 148,897,792) can never equal a real 147,964,211-byte file. So a size
//      mismatch escalates to the digest, which is authoritative; only a digest MISS justifies
//      fetching the bytes again. A size match is enough to accept without paying for a hash of
//      1.6 GB.
//   4. Bytes that do not match the published digest are never published under the real name. The
//      digest is checked on the temporary file, before the rename.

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

export async function sha256(file) {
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

// Decides whether a model already on disk may be used as-is. Returns
// { trusted, reason, sha256? , unverified? }.
//
// The ordering matters: size is the cheap check, the digest is the authoritative one. Note the last
// branch — a file we cannot check is PRESERVED, not destroyed. "I cannot prove this is wrong" is
// not a licence to overwrite it.
export async function assessPresentModel({ path: target, bytes: presentBytes }, { expectedBytes = null, expectedSha256 = null } = {}) {
  if (!expectedBytes && !expectedSha256) return { trusted: true, reason: 'already present' };
  if (expectedBytes && presentBytes === expectedBytes) return { trusted: true, reason: 'already present; size matches the published file' };
  if (expectedSha256) {
    let digest = await sha256(target);
    if (digest === expectedSha256)
      return { trusted: true, sha256: digest, reason: 'already present; digest matches the published file (catalogue size was stale)' };
    return { trusted: false, sha256: digest, reason: 'present file does not match the published digest' };
  }
  return { trusted: true, unverified: true, reason: 'already present; size differs from the expected value and no digest was supplied to check it' };
}

// Downloads one model. `onProgress({ received, total })` is advisory; the return value is the
// truth: { downloaded, path, bytes, sha256 }.
export async function downloadModel({ name, fileName, url, directory = defaultModelDirectory(),
  fetchImpl = globalThis.fetch, expectedBytes = null, expectedSha256 = null, onProgress = null,
  signal = null } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('downloadModel requires fetch');
  await mkdir(directory, { recursive: true });

  let existing = await inspectModel({ name, fileName, directory });
  if (existing.present) {
    let verdict = await assessPresentModel(existing, { expectedBytes, expectedSha256 });
    if (verdict.trusted)
      return { downloaded: false, ...existing, ...(verdict.sha256 ? { sha256: verdict.sha256 } : {}),
        ...(verdict.unverified ? { unverified: true } : {}), reason: verdict.reason };
  }

  let target = existing.path;
  // A stale .part from a previous crash is not resumed (we do not trust a partial of unknown
  // provenance); the unique suffix keeps two concurrent attempts from colliding.
  let temporary = `${target}.part-${process.pid}-${Date.now()}`;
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

  // Verify the bytes we actually received, while they are still at the temporary name. A mismatch
  // must never reach the published path: the previous good model stays untouched.
  let digest = await sha256(temporary);
  if (expectedSha256 && digest !== expectedSha256) {
    await rm(temporary, { force: true });
    throw new Error(`downloaded model failed verification: expected sha256 ${expectedSha256}, got ${digest} (${info.size} bytes); the existing file was left untouched`);
  }

  // Atomic publish: a caller that sees the final name sees a complete, verified file.
  await rename(temporary, target);
  return { downloaded: true, path: target, bytes: info.size, sha256: digest };
}

// Explicit verification, for an operator or a test: re-hash a present model and compare.
export async function verifyModel({ name, fileName, directory = defaultModelDirectory(), expectedSha256 }) {
  let found = await inspectModel({ name, fileName, directory });
  if (!found.present) return { verified: false, reason: 'not present', path: found.path };
  let digest = await sha256(found.path);
  return { verified: digest === expectedSha256, path: found.path, sha256: digest, bytes: found.bytes };
}
