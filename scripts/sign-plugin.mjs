#!/usr/bin/env node
'use strict';

// =============================================================================
// sign-plugin — create the Ed25519 material and .kikx-sig files (campaign S4)
// =============================================================================
//   node scripts/sign-plugin.mjs --generate [--out <dir>]
//       New keypair. Private key written 0600 to --out (default
//       ~/.local/share/kikx/plugin-signing), public raw key printed for
//       KIKX_PLUGIN_SIGNING_PUBLIC_KEYS. THE PRIVATE KEY NEVER ENTERS THE REPO.
//
//   node scripts/sign-plugin.mjs [--key <pem>] [--no-inventory] <pluginDir...>
//       Build the file inventory into the directory's manifest.json, then sign
//       that manifest into <dir>/.kikx-sig. --key defaults to
//       $KIKX_PLUGIN_SIGNING_PRIVATE_KEY_FILE.
//
//   node scripts/sign-plugin.mjs --all-bundled [--key <pem>]
//       Every directory under the bundled plugin root (src/plugins/). An empty
//       root is a no-op, not an error — Kikx currently ships no bundled
//       plugins; operator-installed plugins are signed by the operator.
//
// The inventory is written BEFORE signing, into the same manifest.json the
// envelope signs, which is what makes it tamper-proof: the loader refuses any
// file that is present but undeclared, and the declaration cannot be edited
// without breaking the signature. `--no-inventory` signs a manifest with no
// `files` block, which the loader then refuses in `required` mode — the flag
// exists to produce that refusal on purpose, not as a way to skip the check.
//
// The envelope, inventory and verification rules live in
// src/core/plugins/plugin-signature.mjs.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_MAX_INVENTORY_FILES,
  FILE_EXCLUDE_FIELD,
  FILE_INVENTORY_FIELD,
  MANIFEST_FILE_NAME,
  SIGNATURE_FILE_NAME,
  signPluginSignature,
} from '../src/core/plugins/plugin-signature.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const BUNDLED_ROOT = path.join(REPO_ROOT, 'src', 'plugins');
const DEFAULT_KEY_DIR = path.join(os.homedir(), '.local', 'share', 'kikx', 'plugin-signing');

// Never part of the payload: the manifest is the inventory's carrier and the
// signature cannot cover itself. Everything else in the directory is content.
const INVENTORY_SKIP = new Set([ MANIFEST_FILE_NAME, SIGNATURE_FILE_NAME ]);

function usage() {
  console.log([
    'Usage:',
    '  node scripts/sign-plugin.mjs --generate [--out <dir>]',
    '  node scripts/sign-plugin.mjs [--key <pem-file>] [--no-inventory] <pluginDir...>',
    '  node scripts/sign-plugin.mjs --all-bundled [--key <pem-file>]',
    '',
    `Private key env fallback: KIKX_PLUGIN_SIGNING_PRIVATE_KEY_FILE (default ${path.join(DEFAULT_KEY_DIR, 'plugin-signing.key')})`,
  ].join('\n'));
}

function rawPublicKeyBase64(keyPair) {
  return keyPair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
}

async function generate(outDir) {
  const dir = outDir || DEFAULT_KEY_DIR;
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const keyPair = crypto.generateKeyPairSync('ed25519');
  const keyPath = path.join(dir, 'plugin-signing.key');
  const pubPath = path.join(dir, 'plugin-signing.pub');
  const privatePem = keyPair.privateKey.export({ type: 'pkcs8', format: 'pem' });
  await fs.writeFile(keyPath, privatePem, { mode: 0o600 });
  const publicRaw = rawPublicKeyBase64(keyPair);
  await fs.writeFile(pubPath, `${publicRaw}\n`, { mode: 0o644 });
  console.log(`private key: ${keyPath} (mode 600 — NEVER commit this file)`);
  console.log(`public key:  ${pubPath}`);
  console.log(`KIKX_PLUGIN_SIGNING_PUBLIC_KEYS=${publicRaw}`);
}

async function loadPrivateKey(keyPath) {
  const resolved = keyPath || process.env.KIKX_PLUGIN_SIGNING_PRIVATE_KEY_FILE
    || path.join(DEFAULT_KEY_DIR, 'plugin-signing.key');
  const pem = await fs.readFile(resolved, 'utf8');
  return crypto.createPrivateKey(pem);
}

// Walk the directory and describe every regular file. Symlinks and special
// files are skipped and reported: the loader refuses them, so signing one
// silently would produce a plugin that cannot load.
async function buildInventory(dir) {
  const entries = [];
  const skipped = [];

  async function walk(current, prefix) {
    const children = await fs.readdir(current, { withFileTypes: true });
    for (const child of children.toSorted((a, b) => a.name.localeCompare(b.name))) {
      const relative = prefix === '' ? child.name : `${prefix}/${child.name}`;
      const full = path.join(current, child.name);
      if (INVENTORY_SKIP.has(relative))
        continue;
      if (child.isSymbolicLink()) {
        skipped.push(`${relative} (symlink)`);
        continue;
      }
      if (child.isDirectory()) {
        await walk(full, relative);
        continue;
      }
      if (!child.isFile()) {
        skipped.push(`${relative} (special)`);
        continue;
      }
      const bytes = (await fs.stat(full)).size;
      entries.push({ path: relative, bytes, sha256: await hashFile(full) });
    }
  }

  await walk(dir, '');
  if (entries.length > DEFAULT_MAX_INVENTORY_FILES)
    throw new Error(`refusing to inventory ${entries.length} files (limit ${DEFAULT_MAX_INVENTORY_FILES})`);
  return { entries, skipped };
}

async function hashFile(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(await fs.readFile(filePath));
  return hash.digest('hex');
}

async function signDirectory(dir, privateKey, keyID, { inventory = true } = {}) {
  const manifestPath = path.join(dir, MANIFEST_FILE_NAME);
  let manifestBytes = await fs.readFile(manifestPath);

  if (inventory) {
    const manifest = JSON.parse(manifestBytes.toString('utf8'));
    const { entries, skipped } = await buildInventory(dir);
    // Written in a fixed position so re-signing an unchanged tree produces a
    // byte-identical manifest.
    manifest[FILE_INVENTORY_FIELD] = entries;
    if (Array.isArray(manifest[FILE_EXCLUDE_FIELD]) && manifest[FILE_EXCLUDE_FIELD].length === 0)
      delete manifest[FILE_EXCLUDE_FIELD];
    manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    await fs.writeFile(manifestPath, manifestBytes);
    console.log(`inventory: ${entries.length} file(s) declared in ${manifestPath}`);
    for (const entry of skipped)
      console.log(`  warning: ${entry} was NOT declared and will be refused at load`);
  } else {
    console.log(`inventory: skipped (--no-inventory); required mode will refuse ${dir}`);
  }

  const doc = signPluginSignature(manifestBytes, privateKey, keyID);
  await fs.writeFile(path.join(dir, SIGNATURE_FILE_NAME), `${JSON.stringify(doc, null, 2)}\n`);
  console.log(`signed: ${path.join(dir, SIGNATURE_FILE_NAME)} (keyID=${doc.keyID || 'none'})`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h') || args.length === 0) {
    usage();
    return args.length === 0 ? 1 : 0;
  }

  let keyPath = null;
  let inventory = true;
  const dirs = [];
  let allBundled = false;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--generate') {
      await generate(args[index + 1] === '--out' ? args[index + 2] : null);
      return 0;
    }
    if (args[index] === '--key') {
      keyPath = args[index + 1];
      index++;
      continue;
    }
    if (args[index] === '--no-inventory') {
      inventory = false;
      continue;
    }
    if (args[index] === '--all-bundled') {
      allBundled = true;
      continue;
    }
    dirs.push(args[index]);
  }

  const targets = allBundled
    ? (await fs.readdir(BUNDLED_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(BUNDLED_ROOT, entry.name)))
    : dirs;

  if (targets.length === 0) {
    console.log(allBundled
      ? `no bundled plugins under ${BUNDLED_ROOT} — nothing to sign (operator plugins are signed by the operator)`
      : 'no plugin directories given');
    usage();
    return allBundled ? 0 : 1;
  }

  const privateKey = await loadPrivateKey(keyPath);
  const keyID = path.basename(
    process.env.KIKX_PLUGIN_SIGNING_PRIVATE_KEY_FILE || path.join(DEFAULT_KEY_DIR, 'plugin-signing.key'),
    '.key',
  ).replace(/[^A-Za-z0-9_-]/g, '_');

  for (const dir of targets)
    await signDirectory(dir, privateKey, keyID, { inventory });
  return 0;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    console.error(`sign-plugin failed: ${error.message}`);
    process.exitCode = 1;
  });
