'use strict';

// =============================================================================
// Adopting a model that is ALREADY on this machine
// =============================================================================
// Downloading is not the only way a model arrives. A whisper.cpp user very often already has
// ggml-*.bin files from a previous install — whisper.cpp's own build tree, Open Audible's model
// cache, a voxtype install, a downloads folder. Paying 1.5 GB of bandwidth to re-fetch bytes that
// are sitting on the same disk is exactly the kind of thing an operator resents, and it is what
// happens when the only supported path is "download".
//
// So there are two ways a model gets here, and they are deliberately separate code paths:
//
//   downloadModel()  — network, into the cache, verified against the published digest
//   importLocalModel() — no network at all, from a path the operator names, verified the same way
//
// The verification rule does NOT relax for a local file. That is the whole point: a file being on
// your disk is not evidence that it is the published model. A truncated copy, a different
// quantisation, or a half-finished download from some other tool all look like "a ggml file". The
// digest decides, exactly as it does after a download. Size is a cheap pre-filter only.
//
// Search is separate from import on purpose. Searching is read-only and safe to run anywhere; it
// only stats files (never hashes them) because hashing a dozen 1.5 GB candidates would take longer
// than the download it is trying to avoid. Import hashes exactly one file, the one being adopted.

import { existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import { MODELS } from './model-catalog.mjs';
import { assessPresentModel, defaultModelDirectory, inspectModel, modelPath, partialPath, sha256 } from './model-manager.mjs';
import { processEnvironment } from '../config/transcribe-config.mjs';

// Where ggml models actually live in the wild. Ordered by how likely they are to hold something
// useful, which only affects the order results are reported in. Nothing here is required to exist.
export function defaultSearchRoots(env = processEnvironment()) {
  let home = env.HOME || env.USERPROFILE || os.homedir?.() || '.';
  return [
    defaultModelDirectory(),
    path.join(home, 'whisper.cpp', 'models'),
    path.join(home, 'OpenAudible'),
    path.join(home, '.local', 'share', 'voxtype'),
    path.join(home, 'Downloads'),
    path.join(home, 'Projects'),
  ].filter(Boolean);
}

const MODEL_FILE_PATTERN = /^ggml-.*\.bin$/;

// A search is bounded on purpose. An unbounded walk of a home directory can take minutes and hit
// things like .cache trees with a million files in them, which turns "list my models" into a hang.
export const SEARCH_LIMITS = { maxDepth: 4, maxFiles: 4000, maxResults: 200 };

function bySizeIndex() {
  let index = new Map();
  for (let [ name, entry ] of Object.entries(MODELS)) index.set(entry.bytes, name);
  return index;
}

// Read-only. Stats candidate files; never reads their contents. Each result says what the name
// would be IF the bytes match, and how strong that evidence is:
//
//   exactSizeMatch: true  — same byte count as the published file. Very likely it, still unproven.
//   exactSizeMatch: false — a ggml file that is not any catalogue model at its size. It may still
//                           BE one (a different quantisation, or a truncated copy); import is what
//                           settles it.
export async function searchLocalModels({ roots = defaultSearchRoots(), limits = SEARCH_LIMITS } = {}) {
  let { maxDepth, maxFiles, maxResults } = { ...SEARCH_LIMITS, ...limits };
  let sizeIndex = bySizeIndex();
  let results = [];
  let visited = new Set();
  let filesSeen = 0;
  let truncated = false;

  async function walk(directory, depth) {
    if (truncated) return;
    if (depth > maxDepth) return;
    let real;
    try {
      real = await readdir(directory, { withFileTypes: true });
    } catch {
      // Unreadable or absent: a search root that does not exist is normal, not an error.
      return;
    }
    for (let dirent of real) {
      if (truncated) return;
      let full = path.join(directory, dirent.name);
      if (dirent.isDirectory()) {
        // Guards against symlink loops, which a home directory absolutely has.
        let resolved = path.resolve(full);
        if (visited.has(resolved)) continue;
        visited.add(resolved);
        // Skip .git: never holds models and can be enormous.
        if (dirent.name === '.git' || dirent.name === 'node_modules') continue;
        await walk(full, depth + 1);
        continue;
      }
      if (!dirent.isFile() || !MODEL_FILE_PATTERN.test(dirent.name)) continue;
      filesSeen += 1;
      if (filesSeen > maxFiles) {
        truncated = true;
        return;
      }
      let info = await stat(full).catch(() => null);
      if (!info?.isFile()) continue;
      let catalogueName = sizeIndex.get(info.size) ?? null;
      results.push({
        path: full,
        file: dirent.name,
        bytes: info.size,
        sizeMatchesCatalogue: Boolean(catalogueName),
        model: catalogueName,
        // The name in the filename is a hint from whoever wrote the file. Useful to show, never
        // trusted: a file called ggml-base.en.bin is not base.en until its digest says so.
        nameHint: dirent.name.replace(/^ggml-/, '').replace(/\.bin$/, ''),
      });
      if (results.length >= maxResults) truncated = true;
    }
  }

  for (let root of roots) {
    if (!root || !existsSync(root)) continue;
    let resolved = path.resolve(root);
    if (visited.has(resolved)) continue;
    visited.add(resolved);
    await walk(resolved, 0);
  }

  // Most likely first: a size that matches a catalogue entry, then the biggest file.
  results.sort((a, b) => (Number(b.sizeMatchesCatalogue) - Number(a.sizeMatchesCatalogue)) || (b.bytes - a.bytes));
  return { roots: roots.filter((root) => root && existsSync(root)), results, truncated, filesSeen };
}

// Copies one local file into the model cache, but only after it proves to be the published file.
// `source` is a path the operator chose; `name` is a catalogue entry.
//
// Returns the same shape as a download, plus `copiedFrom`, so a caller can tell the two apart.
export async function importLocalModel({ name, source, directory = defaultModelDirectory(), expectedBytes = null,
  expectedSha256 = null } = {}) {
  if (!source) throw new Error('importLocalModel requires a source path');
  let entry = MODELS[name];
  if (!entry) throw new Error(`unknown whisper model "${String(name)}"`);

  let expected = expectedBytes ?? entry.bytes;
  let digest = expectedSha256 ?? entry.sha256;

  let sourceInfo = await stat(source).catch(() => null);
  if (!sourceInfo?.isFile()) throw new Error(`local model not found: ${source}`);
  if (!sourceInfo.size) throw new Error(`local model is empty: ${source} (${sourceInfo.size} bytes)`);
  // Cheap refusal before copying gigabytes: a file that is not even the right length cannot be it.
  if (expected && sourceInfo.size !== expected)
    throw new Error(`local model is the wrong size: ${source} is ${sourceInfo.size} bytes, the published ${name} is ${expected} bytes; refusing to copy it`);

  await mkdir(directory, { recursive: true });
  let target = modelPath(name, { directory, fileName: entry.file });

  // Never overwrite a model that already verifies — same rule the download path obeys. Re-copying a
  // correct 1.5 GB file over itself is pure loss.
  let existing = await inspectModel({ name, fileName: entry.file, directory });
  if (existing.present) {
    let verdict = await assessPresentModel(existing, { expectedBytes: expected, expectedSha256: digest });
    if (verdict.trusted)
      return { downloaded: false, imported: false, present: true, path: existing.path, bytes: existing.bytes,
        ...(verdict.sha256 ? { sha256: verdict.sha256 } : {}), reason: verdict.reason };
  }

  // Copy first, then hash the COPY. Hashing the source and then copying it leaves a window in which
  // the source can change, and publish-then-verify is exactly the mistake the download path avoids.
  let temporary = partialPath(target);
  await rm(temporary, { force: true });
  await copyFile(source, temporary);

  let copied = await stat(temporary);
  let actual = await sha256(temporary);
  if (digest && actual !== digest) {
    // These bytes are not the published model. Delete rather than keep as a resumable partial: there
    // is nothing to resume from a copy of the wrong file.
    await rm(temporary, { force: true });
    throw new Error(`local file is not the published ${name}: expected sha256 ${digest}, got ${actual} (${copied.size} bytes); nothing was imported`);
  }

  await rename(temporary, target);
  return { downloaded: false, imported: true, path: target, bytes: copied.size, sha256: actual, copiedFrom: source };
}
