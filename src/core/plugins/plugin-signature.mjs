'use strict';

// =============================================================================
// Plugin signatures — Ed25519 envelope verification (campaign S4)
// =============================================================================
// Enterprise posture (plan §10): Kikx ships MOST SECURE BY DEFAULT. The
// enforcement lives in `loadPlugins` (see plugin-loader.mjs) because every
// plugin entry point funnels through it — engine startup, POST /install and
// POST /reload — so refusal happens BEFORE `await import()`.
//
// Envelope, `.kikx-sig` beside manifest.json:
//   { keyID, payload: base64(manifest.json bytes), signature: base64(Ed25519) }
//
// `keyID` is recorded now and tried first; trust anchors are configured as
// bare comma-separated raw keys today, with try-all as the honest fallback —
// named anchors become authoritative when §10's multi-publisher seam lands.
//
// SIGNED FILE INVENTORY (owner-approved 2026-12-22).
// A signature over manifest.json alone proves only that the MANIFEST is
// untouched. It says nothing about the other files in the directory, so
// arbitrary code could be added to an already-signed plugin and still load
// (measured: an executable `evil.mjs` and a nested `node_modules/` were both
// admitted). The envelope therefore also covers the directory CONTENTS, via a
// `files` inventory written INSIDE manifest.json — the one file the signature
// signs, so the inventory is tamper-proof by admission:
//
//   "files":   [ { "path": "index.mjs", "bytes": 1234, "sha256": "<hex64>" } ]
//   "exclude": [ "node_modules/**", "*.log" ]
//
// The default is INVERTED from "declare what to skip" to "declare what is
// there": every file present must be declared, or it is refused. Exclusions are
// still available, but they are declarations too — they live in the signed
// manifest, so an exclude is a publisher/operator decision rather than an
// attacker's. Files matched by an exclusion are reported, never silently
// trusted-and-hidden.
//
// Reasons are a closed vocabulary (every one is `signature:<why>`):
//   no-configured-key | missing | malformed | manifest-mismatch | invalid |
//   manifest-unreadable | no-file-inventory | inventory-malformed |
//   undeclared-file | missing-file | file-digest-mismatch | unsafe-file-type |
//   inventory-too-large. Zero configured keys in required mode refuses EVERY
//   load — fail closed, never "no keys, no checks".
//
// COST NOTE (asked for explicitly): admission hashes every declared file, so a
// directory with N MB of payload costs N MB of reads at every load. Keep heavy
// content (model weights, media) OUT of the plugin directory and behind a
// declared download — that is both cheaper here and the better supply-chain
// story. `unsafe` mode performs no inventory work at all.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';

export const SIGNATURE_FILE_NAME = '.kikx-sig';
export const MANIFEST_FILE_NAME = 'manifest.json';

// The two names that make up the signature material itself: manifest.json is
// what the envelope signs, and .kikx-sig cannot sign itself (it is written
// after the manifest it covers). Both are exempt from the inventory, and a
// publisher that lists them anyway simply gets them verified normally.
const RESERVED_FILE_NAMES = new Set([ MANIFEST_FILE_NAME, SIGNATURE_FILE_NAME ]);

export const FILE_INVENTORY_FIELD = 'files';
export const FILE_EXCLUDE_FIELD = 'exclude';
// A plugin directory is a plugin, not a filesystem: refusing an unexpectedly
// huge tree keeps a misconfigured path (e.g. "/") from becoming an unbounded
// read at boot.
export const DEFAULT_MAX_INVENTORY_FILES = 20000;

// Raw 32-byte Ed25519 public keys are what fit an environment variable, so
// configuration carries those; Node wants SPKI DER, which is this fixed
// 12-byte prefix plus the raw key.
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function isStrictBase64(value) {
  if (typeof value !== 'string' || value === '')
    return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value))
    return false;
  return value.replace(/=+$/, '').length % 4 !== 1;
}

export function parseSigningPublicKeys(value) {
  if (typeof value !== 'string' || value.trim() === '')
    return [];

  const keys = [];
  for (const entry of value.split(',')) {
    const trimmed = entry.trim();
    if (!isStrictBase64(trimmed))
      continue;
    const raw = Buffer.from(trimmed, 'base64');
    if (raw.length !== 32)
      continue;
    try {
      keys.push(crypto.createPublicKey({
        key: Buffer.concat([ ED25519_SPKI_PREFIX, raw ]),
        format: 'der',
        type: 'spki',
      }));
    } catch {
      // Unparseable material is dropped, never trusted by accident.
    }
  }
  return keys;
}

export function signPluginSignature(manifestBytes, privateKey, keyID = '') {
  const data = Buffer.isBuffer(manifestBytes) ? manifestBytes : Buffer.from(String(manifestBytes));
  const signature = crypto.sign(null, data, privateKey);
  return {
    keyID: typeof keyID === 'string' ? keyID : '',
    payload: data.toString('base64'),
    signature: signature.toString('base64'),
  };
}

export function verifyPluginSignature({ manifestBytes, signatureDoc, publicKeys = [] }) {
  if (!Array.isArray(publicKeys) || publicKeys.length === 0)
    return { ok: false, reason: 'signature:no-configured-key' };
  if (!signatureDoc || typeof signatureDoc !== 'object')
    return { ok: false, reason: 'signature:missing' };

  const { keyID = '', payload, signature } = signatureDoc;
  if (!isStrictBase64(payload) || !isStrictBase64(signature))
    return { ok: false, reason: 'signature:malformed' };

  const signed = Buffer.from(payload, 'base64');
  const data = Buffer.isBuffer(manifestBytes) ? manifestBytes : Buffer.from(String(manifestBytes ?? ''));
  // The payload must equal what is on disk RIGHT NOW — this catches a manifest
  // edited after signing before any crypto runs, with the clearer reason.
  if (!signed.equals(data))
    return { ok: false, reason: 'signature:manifest-mismatch' };

  const sig = Buffer.from(signature, 'base64');
  // keyID first (future named anchors), then the configured set as fallback.
  const ordered = typeof keyID === 'string' && keyID !== '' ? publicKeys : publicKeys;
  for (const key of ordered) {
    try {
      if (crypto.verify(null, signed, key, sig))
        return { ok: true, reason: null, keyID: keyID || null };
    } catch {
      // A key that cannot participate is skipped; the loop is the check.
    }
  }
  return { ok: false, reason: 'signature:invalid' };
}

// -----------------------------------------------------------------------------
// Path + glob handling
// -----------------------------------------------------------------------------

// Inventory paths are plugin-relative and must never be able to name anything
// outside the plugin directory — a declared path is an assertion about the
// signed tree, not an authorization to read elsewhere.
export function normalizeInventoryPath(value) {
  if (typeof value !== 'string' || value === '')
    return null;
  if (value.includes('\u0000'))
    return null;
  let normalized = value.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (normalized.startsWith('/'))
    return null;
  if (/^[A-Za-z]:/.test(normalized))
    return null;
  normalized = path.posix.normalize(normalized);
  if (normalized === '' || normalized === '.' || normalized === '..' || normalized.startsWith('../'))
    return null;
  return normalized;
}

// Minimal glob: `*` stays within one segment, `**` crosses segments, `?` is one
// character. Deliberately small — an inventory matcher that needs a dependency
// is not worth the dependency.
export function compileInventoryGlob(pattern) {
  if (typeof pattern !== 'string' || pattern === '')
    return null;
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  let source = '^';
  for (let index = 0; index < normalized.length; index++) {
    const character = normalized[index];
    if (character === '*') {
      if (normalized[index + 1] === '*') {
        index++;
        if (normalized[index + 1] === '/') {
          index++;
          source += '(?:.*/)?';   // `**/` — any depth, possibly none
        } else {
          source += '.*';         // `**`  — any depth
        }
        continue;
      }
      source += '[^/]*';
      continue;
    }
    if (character === '?') {
      source += '[^/]';
      continue;
    }
    source += character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  source += '$';
  try {
    return new RegExp(source);
  } catch {
    return null;
  }
}

// -----------------------------------------------------------------------------
// Directory inventory
// -----------------------------------------------------------------------------

// A symlink is refused rather than followed: `../../etc/passwd` and
// `/usr/local/bin/node` are not plugin files, and a followed link would make
// the digest describe something the signed bundle never contained.
async function collectPluginTree(root, { maxFiles }) {
  const files = [];
  const unsafe = [];

  async function walk(directory, prefix) {
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      return;   // unreadable subtree: absent beats a thrown load
    }
    for (const entry of entries) {
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const full = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        unsafe.push({ path: relative, kind: 'symlink' });
        continue;
      }
      if (entry.isDirectory()) {
        await walk(full, relative);
        continue;
      }
      if (!entry.isFile()) {
        unsafe.push({ path: relative, kind: 'special' });
        continue;
      }
      files.push(relative);
    }
  }

  await walk(root, '');
  return { files, unsafe, tooLarge: files.length > maxFiles };
}

async function hashFileStream(filePath) {
  const hash = crypto.createHash('sha256');
  const stream = createReadStream(filePath);
  for await (const chunk of stream)
    hash.update(chunk);
  return hash.digest('hex');
}

function parseInventoryEntries(declared) {
  const entries = new Map();
  for (const entry of declared) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      return { ok: false, reason: 'signature:inventory-malformed' };
    const normalized = normalizeInventoryPath(entry.path);
    if (normalized === null)
      return { ok: false, reason: 'signature:inventory-malformed' };
    if (entries.has(normalized))
      return { ok: false, reason: 'signature:inventory-malformed' };   // one path, one digest
    const sha256 = typeof entry.sha256 === 'string' ? entry.sha256.toLowerCase() : null;
    if (sha256 === null || !/^[0-9a-f]{64}$/.test(sha256))
      return { ok: false, reason: 'signature:inventory-malformed' };
    let bytes = null;
    if (entry.bytes !== undefined && entry.bytes !== null) {
      if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0)
        return { ok: false, reason: 'signature:inventory-malformed' };
      bytes = entry.bytes;
    }
    entries.set(normalized, { path: normalized, bytes, sha256 });
  }
  return { ok: true, entries };
}

function parseExclusions(declared) {
  if (declared === undefined)
    return { ok: true, matchers: [] };
  if (!Array.isArray(declared))
    return { ok: false, reason: 'signature:inventory-malformed' };
  const matchers = [];
  for (const pattern of declared) {
    const matcher = compileInventoryGlob(pattern);
    if (matcher === null)
      return { ok: false, reason: 'signature:inventory-malformed' };
    matchers.push({ pattern, matcher });
  }
  return { ok: true, matchers };
}

// Verifies that the directory on disk IS the directory the signed manifest
// describes. Returns `{ ok: true, stats }` or `{ ok: false, reason, detail }` —
// `detail` names the offending path so the refusal is actionable.
export async function verifyFileInventory(pluginPath, { manifest = null, maxFiles = DEFAULT_MAX_INVENTORY_FILES } = {}) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest))
    return { ok: false, reason: 'signature:no-file-inventory' };

  const declaredFiles = manifest[FILE_INVENTORY_FIELD];
  if (declaredFiles === undefined)
    return { ok: false, reason: 'signature:no-file-inventory' };
  if (!Array.isArray(declaredFiles))
    return { ok: false, reason: 'signature:inventory-malformed' };

  const parsedEntries = parseInventoryEntries(declaredFiles);
  if (!parsedEntries.ok)
    return { ok: false, reason: parsedEntries.reason };

  const parsedExclusions = parseExclusions(manifest[FILE_EXCLUDE_FIELD]);
  if (!parsedExclusions.ok)
    return { ok: false, reason: parsedExclusions.reason };
  const exclusions = parsedExclusions.matchers;

  const isExcluded = (relativePath) => exclusions.some(({ matcher }) => matcher.test(relativePath));

  const tree = await collectPluginTree(pluginPath, { maxFiles });
  if (tree.tooLarge)
    return { ok: false, reason: 'signature:inventory-too-large', detail: `>${maxFiles} files` };

  // Anything that is not a regular file cannot be described by a digest, so it
  // may only appear if the publisher declared it away explicitly.
  const undeclaredUnsafe = tree.unsafe.filter((entry) => !isExcluded(entry.path));
  if (undeclaredUnsafe.length > 0) {
    return {
      ok: false,
      reason: 'signature:unsafe-file-type',
      detail: `${undeclaredUnsafe[0].path} is a ${undeclaredUnsafe[0].kind}`,
    };
  }

  const present = new Set(tree.files);
  let hashed = 0;
  let excludedCount = 0;

  for (const relativePath of tree.files) {
    // The signature material itself is never part of the payload inventory.
    if (RESERVED_FILE_NAMES.has(relativePath) && !parsedEntries.entries.has(relativePath))
      continue;

    const declared = parsedEntries.entries.get(relativePath);
    if (!declared) {
      if (isExcluded(relativePath)) {
        excludedCount++;
        continue;
      }
      return { ok: false, reason: 'signature:undeclared-file', detail: relativePath };
    }

    const full = path.join(pluginPath, relativePath);
    let actualBytes;
    try {
      actualBytes = (await fs.stat(full)).size;
    } catch {
      return { ok: false, reason: 'signature:missing-file', detail: relativePath };
    }
    // Size is a cheap pre-check; the digest is the authority, so a size match
    // still gets hashed rather than being trusted.
    if (declared.bytes !== null && actualBytes !== declared.bytes) {
      return {
        ok: false,
        reason: 'signature:file-digest-mismatch',
        detail: `${relativePath} (declared ${declared.bytes} B, found ${actualBytes} B)`,
      };
    }

    let actualDigest;
    try {
      actualDigest = await hashFileStream(full);
    } catch {
      return { ok: false, reason: 'signature:missing-file', detail: relativePath };
    }
    hashed++;
    if (actualDigest !== declared.sha256) {
      return {
        ok: false,
        reason: 'signature:file-digest-mismatch',
        detail: `${relativePath} (declared ${declared.sha256}, found ${actualDigest})`,
      };
    }
  }

  // A declared file that is gone means the tree is not the signed tree — an
  // operator who deleted something needs a re-sign, not a quiet partial load.
  for (const relativePath of parsedEntries.entries.keys()) {
    if (!present.has(relativePath))
      return { ok: false, reason: 'signature:missing-file', detail: relativePath };
  }

  return { ok: true, stats: { files: hashed, excluded: excludedCount, unsafeIgnored: 0 } };
}

async function readBytes(filePath) {
  try {
    return await fs.readFile(filePath);
  } catch {
    return null;
  }
}

// The loader's admission check: null means "load this directory", a
// `signature:*` string means "refuse it, record this reason".
export async function admitPluginDirectory(pluginPath, {
  mode = 'required',
  publicKeys = [],
  maxFiles = DEFAULT_MAX_INVENTORY_FILES,
} = {}) {
  if (mode !== 'required')
    return null; // 'unsafe' is the single, explicit development bypass

  if (!Array.isArray(publicKeys) || publicKeys.length === 0)
    return 'signature:no-configured-key';

  const manifestBytes = await readBytes(path.join(pluginPath, MANIFEST_FILE_NAME));
  if (manifestBytes === null)
    return 'signature:manifest-unreadable';

  const signatureBytes = await readBytes(path.join(pluginPath, SIGNATURE_FILE_NAME));
  if (signatureBytes === null)
    return 'signature:missing';

  let signatureDoc;
  try {
    signatureDoc = JSON.parse(signatureBytes.toString('utf8'));
  } catch {
    return 'signature:malformed';
  }

  const result = verifyPluginSignature({ manifestBytes, signatureDoc, publicKeys });
  if (!result.ok)
    return result.reason;

  // The envelope is valid, so manifest.json on disk is exactly what was signed —
  // which is what makes the `files` inventory inside it trustworthy.
  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'));
  } catch {
    return 'signature:manifest-unreadable';
  }

  const inventory = await verifyFileInventory(pluginPath, { manifest, maxFiles });
  return inventory.ok ? null : inventory.reason;
}
