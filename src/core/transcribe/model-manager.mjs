'use strict';

// =============================================================================
// Download, verify, and locate whisper models
// =============================================================================
// The only place a model may be written. Five rules, all of them because a model file is a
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
//   5. An interrupted download RESUMES. A model is up to 1.6 GB and an operator on a slow or flaky
//      link will be interrupted; throwing the work away and starting over is how a download that
//      "sometimes fails" never succeeds. The partial file is kept, and the next attempt asks the
//      server for the remaining bytes with a Range request.
//
// Rule 5 has three traps that are the whole reason it is not a one-line change:
//
//   a. A partial file is NOT evidence of anything. Its only use is as a byte offset. The prefix is
//      never trusted — the published digest at the end is what decides, exactly as in rule 4. A
//      garbage prefix therefore fails verification and is discarded, rather than being published.
//   b. A server that ignores `Range` answers 200 with the WHOLE file. Appending that to the bytes
//      we already have would splice two copies of the file into one wrong file, so a 200 always
//      truncates and starts from zero. Only a 206 whose Content-Range starts exactly at our offset
//      may be appended to.
//   c. A shared partial name means two concurrent attempts would interleave into garbage, so a
//      download holds an exclusive lock file for its duration. A lock left behind by a killed
//      process goes stale and is taken over rather than blocking downloads forever.
//
// A corrupt COMPLETE partial is deleted (it can never verify, so resuming it is pointless), while
// an interrupted partial is kept. "Keep" is for progress; "delete" is for poison.

import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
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

async function statOrNull(file) {
  try {
    return await stat(file);
  } catch {
    return null;
  }
}

// The partial and the lock live beside the model so the final rename stays on one filesystem.
export function partialPath(target) {
  return `${target}.part`;
}

export function lockPath(target) {
  return `${target}.lock`;
}

// A lock older than this is assumed to belong to a process that no longer exists. Six hours is far
// longer than any real model download on even a slow link, and short enough that an abandoned lock
// does not strand an operator for long.
const STALE_LOCK_MS = 6 * 60 * 60 * 1000;

async function acquireLock(target, { now = Date.now(), staleAfterMs = STALE_LOCK_MS } = {}) {
  let lock = lockPath(target);
  try {
    await writeFile(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
    return { path: lock, release: async () => await rm(lock, { force: true }) };
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    let info = await statOrNull(lock);
    // The lock disappeared between EEXIST and stat: someone finished. Try once more.
    if (!info) return await acquireLock(target, { now, staleAfterMs });
    if (now - info.mtimeMs > staleAfterMs) {
      await rm(lock, { force: true });
      return await acquireLock(target, { now, staleAfterMs });
    }
    throw new Error(`another download of this model appears to be in progress (lock file ${lock}); remove it only if that process is gone`);
  }
}

// "bytes 100-999/1000" — the total is "*" when the server does not know it.
export function parseContentRange(header) {
  let match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(header ?? '').trim());
  if (!match) return { start: null, end: null, total: null };
  let start = Number(match[1]);
  let end = Number(match[2]);
  // "bytes 5-4/10" is not a range. Refusing it here means the resume path can never treat an
  // impossible answer as an appendable one.
  if (end < start) return { start: null, end: null, total: null };
  return { start, end, total: match[3] === '*' ? null : Number(match[3]) };
}

// Returns { present, path, bytes, partialBytes } without touching the network. This is what a status
// call uses: "do I have to download anything" must be answerable offline — including "how much of it
// do I already have".
export async function inspectModel({ name, fileName, directory = defaultModelDirectory() }) {
  let target = modelPath(name, { directory, fileName });
  if (!existsSync(target)) {
    let part = await statOrNull(partialPath(target));
    return { present: false, path: target, bytes: 0, partialBytes: part?.isFile() ? part.size : 0 };
  }
  try {
    let info = await stat(target);
    return { present: info.isFile() && info.size > 0, path: target, bytes: info.size, partialBytes: 0 };
  } catch {
    return { present: false, path: target, bytes: 0, partialBytes: 0 };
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

async function closeStream(stream) {
  await new Promise((resolve, reject) => stream.end((error) => (error ? reject(error) : resolve())));
}

// Verify a complete temporary file and publish it. Shared by the fresh, resumed, and
// already-complete-partial paths so there is exactly one place bytes become a model.
async function publishVerified(temporary, target, { expectedSha256 = null, resumedFrom = 0 } = {}) {
  let info = await stat(temporary).catch(() => null);
  if (!info || !info.size) {
    await rm(temporary, { force: true });
    throw new Error('model download produced an empty file');
  }

  // A partial may be a poison prefix, so this check is the only thing standing between a corrupted
  // download and whisper-cli loading it. It runs while the bytes are still at the temporary name.
  let digest = await sha256(temporary);
  if (expectedSha256 && digest !== expectedSha256) {
    // Delete, do not keep: these bytes can never verify, so resuming them would only ever fail again.
    await rm(temporary, { force: true });
    throw new Error(`downloaded model failed verification: expected sha256 ${expectedSha256}, got ${digest} (${info.size} bytes); the existing file was left untouched`);
  }

  // Atomic publish: a caller that sees the final name sees a complete, verified file.
  await rename(temporary, target);
  // Always report resumedFrom, INCLUDING 0: a caller must be able to ask "did this resume?" and get
  // an answer, rather than inferring it from an absent field.
  return { downloaded: true, path: target, bytes: info.size, sha256: digest, resumedFrom };
}

// Downloads one model. `onProgress({ received, total })` is advisory; the return value is the
// truth: { downloaded, path, bytes, sha256 }.
//
// `resume: false` discards any partial first, which is what a caller wants when it suspects the
// partial itself is the problem.
export async function downloadModel({ name, fileName, url, directory = defaultModelDirectory(),
  fetchImpl = globalThis.fetch, expectedBytes = null, expectedSha256 = null, onProgress = null,
  signal = null, resume = true } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('downloadModel requires fetch');
  await mkdir(directory, { recursive: true });

  let existing = await inspectModel({ name, fileName, directory });
  if (existing.present) {
    let verdict = await assessPresentModel(existing, { expectedBytes, expectedSha256 });
    if (verdict.trusted)
      return { downloaded: false, present: true, path: existing.path, bytes: existing.bytes,
        ...(verdict.sha256 ? { sha256: verdict.sha256 } : {}),
        ...(verdict.unverified ? { unverified: true } : {}), reason: verdict.reason };
  }

  let target = existing.path;
  let temporary = partialPath(target);
  let lock = await acquireLock(target);
  try {
    return await downloadLocked({ target, temporary, url, fetchImpl, expectedBytes,
      expectedSha256, onProgress, signal, resume });
  } finally {
    await lock.release();
  }
}

async function downloadLocked({ target, temporary, url, fetchImpl, expectedBytes, expectedSha256,
  onProgress, signal, resume }) {
  // Where we already are. A partial is a byte offset and nothing more — see rule 5a.
  let offset = 0;
  if (resume) {
    let part = await statOrNull(temporary);
    if (part?.isFile() && part.size > 0) {
      if (expectedBytes && part.size > expectedBytes) {
        // Longer than the published file: it cannot be a prefix of it. Discard rather than resume.
        await rm(temporary, { force: true });
        offset = 0;
      } else {
        offset = part.size;
      }
    }
  } else {
    await rm(temporary, { force: true });
  }

  // A part that is already exactly the published size means a previous run finished downloading but
  // died before publishing. Do not pay for the bytes again: verify and publish them.
  if (offset > 0 && expectedBytes && offset === expectedBytes)
    return await publishVerified(temporary, target, { expectedSha256, resumedFrom: offset });

  let response = null;
  let appendable = false;
  let total = null;
  let attempts = 0;

  while (true) {
    attempts += 1;
    let resuming = offset > 0;
    response = await fetchImpl(url, {
      ...(signal ? { signal } : {}),
      ...(resuming ? { headers: { Range: `bytes=${offset}-` } } : {}),
    });

    // 416 means "that range is not satisfiable" — our offset does not line up with what the server
    // has. Drop the part and ask for the whole file once; if that fails too, the error is real.
    if (response?.status === 416 && resuming && attempts < 2) {
      await rm(temporary, { force: true });
      offset = 0;
      continue;
    }

    if (!response?.ok) throw new Error(`model download failed: HTTP ${response?.status}`);

    if (response.status === 206) {
      let range = parseContentRange(response.headers?.get?.('content-range') ?? null);
      // Append only when the server gave us exactly the range we asked for. Anything else is a
      // different file and must not be spliced onto ours.
      appendable = range.start === offset;
      if (!appendable) offset = 0;
      total = range.total ?? expectedBytes ?? null;
    } else {
      // 200 (or any other success): the server ignored Range and is sending the whole file.
      offset = 0;
      appendable = false;
      total = Number(response.headers?.get?.('content-length') ?? 0) || expectedBytes || null;
    }
    break;
  }

  let resumedFrom = offset;
  let stream = createWriteStream(temporary, { mode: 0o600, flags: appendable ? 'a' : 'w' });
  let received = offset;
  try {
    if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
      for await (let chunk of response.body) {
        received += chunk.length;
        if (!stream.write(chunk)) await new Promise((resolve) => stream.once('drain', resolve));
        onProgress?.({ received, total, resumedFrom });
      }
    } else {
      let buffer = Buffer.from(await response.arrayBuffer());
      received += buffer.length;
      stream.write(buffer);
      onProgress?.({ received, total, resumedFrom });
    }
  } catch (error) {
    // Rule 5: an interruption KEEPS what we received, so the next attempt resumes instead of
    // restarting. Flush the stream first — destroying it would discard buffered bytes and quietly
    // make the next attempt resume from a lie.
    await closeStream(stream).catch(() => {});
    error.partialBytes = received;
    error.resumable = true;
    error.partialPath = temporary;
    throw error;
  }
  await closeStream(stream);

  return await publishVerified(temporary, target, { expectedSha256, resumedFrom });
}

// Explicit verification, for an operator or a test: re-hash a present model and compare.
export async function verifyModel({ name, fileName, directory = defaultModelDirectory(), expectedSha256 }) {
  let found = await inspectModel({ name, fileName, directory });
  if (!found.present) return { verified: false, reason: 'not present', path: found.path };
  let digest = await sha256(found.path);
  return { verified: digest === expectedSha256, path: found.path, sha256: digest, bytes: found.bytes };
}
