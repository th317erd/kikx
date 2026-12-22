'use strict';

// =============================================================================
// The signature gate sits INSIDE loadPlugins, before any import (plan §5-S4)
// =============================================================================
// The gate's placement is the whole security property: three call sites load
// plugins (engine startup create-server.mjs, POST /install, POST /reload) and
// all three funnel through `loadPlugins`, so verifying there means unsigned or
// untrusted code is refused BEFORE `await import()` — not after execution has
// already begun.
//
// The matrix (mode x keys x signature state) is pinned against the REAL
// PluginRegistry with real Ed25519 keypairs, per the test protocol: no fake
// crypto, no mocked loader.
//
// SIGNED FILE INVENTORY (owner-approved 2026-12-22). The envelope signs
// manifest.json, and manifest.json now declares every file the plugin ships.
// The T-series below is the tamper matrix, driven through the REAL loader:
//   T0 signed, fully declared        -> loads
//   T1 manifest edited after signing -> signature:manifest-mismatch
//   T2 restored                      -> loads again (the T1 refusal was the edit)
//   T3 4 MB undeclared .bin added    -> signature:undeclared-file
//   T4 undeclared executable added   -> signature:undeclared-file
//   T5 undeclared nested node_modules-> signature:undeclared-file
//   T6 declared file modified        -> signature:file-digest-mismatch
// Before the inventory existed, T3/T4/T5 were ADMITTED (measured). They are the
// negative control that makes this change load-bearing rather than decorative.

import assert from 'node:assert/strict';
import test from 'node:test';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { loadPlugins } from '../../../src/core/plugins/plugin-loader.mjs';
import { PluginRegistry } from '../../../src/core/plugins/plugin-registry.mjs';
import { signPluginSignature } from '../../../src/core/plugins/plugin-signature.mjs';
import {
  KIKX_PLUGIN_SIGNATURE_MODE_PATH,
  KIKX_PLUGIN_SIGNING_PUBLIC_KEYS_PATH,
} from '../../../src/core/config/config-paths.mjs';

function quietLogger() {
  let lines = [];
  let record = (level) => (...args) => lines.push({ level, text: args.join(' ') });
  return { lines, log: record('log'), info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug') };
}

// The loader resolves enforcement through the injected config service first —
// the same seam routes and create-server use — so tests express the mode as a
// config context instead of mutating process.env.
function signingConfig({ mode, keys }) {
  const values = {
    [KIKX_PLUGIN_SIGNATURE_MODE_PATH]: mode,
    [KIKX_PLUGIN_SIGNING_PUBLIC_KEYS_PATH]: keys,
  };
  return {
    has: (name) => name === 'config',
    require: (name) => {
      if (name !== 'config') throw new Error(`unknown service ${name}`);
      return { get: async (propertyPath) => values[propertyPath] ?? null };
    },
  };
}

function rawPublicKeyBase64(keyPair) {
  return keyPair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');
}

// A fixture must declare the files it actually ships: an undeclared file is
// refused. `extraFiles` is written BEFORE the inventory is built, i.e. declared
// and signed; `postSignFiles` is written AFTER signing, which is the tamper case.
async function buildInventory(dir) {
  const entries = [];
  async function walk(current, prefix) {
    const children = await fs.readdir(current, { withFileTypes: true });
    for (const child of children.toSorted((a, b) => a.name.localeCompare(b.name))) {
      const relative = prefix === '' ? child.name : `${prefix}/${child.name}`;
      if (relative === 'manifest.json' || relative === '.kikx-sig')
        continue;
      const full = path.join(current, child.name);
      if (child.isDirectory()) {
        await walk(full, relative);
        continue;
      }
      if (!child.isFile())
        continue;
      const data = await fs.readFile(full);
      entries.push({
        path: relative,
        bytes: data.length,
        sha256: crypto.createHash('sha256').update(data).digest('hex'),
      });
    }
  }
  await walk(dir, '');
  return entries;
}

async function writeTree(dir, files) {
  for (const [ name, content ] of Object.entries(files)) {
    const target = path.join(dir, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }
}

async function makePluginDir(manifest = { name: 'sig-fixture', version: '1.0.0' }, options = {}) {
  const { extraFiles = {}, postSignFiles = {}, inventory = true } = options;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kikx-loader-sig-'));
  await fs.writeFile(path.join(dir, 'index.mjs'),
    'export const pluginName = "sig-fixture";\n'
    + 'export function setup() { return () => {}; }\n');
  await writeTree(dir, extraFiles);

  const signed = inventory ? { ...manifest, files: await buildInventory(dir) } : { ...manifest };
  const manifestBytes = Buffer.from(JSON.stringify(signed, null, 2));
  await fs.writeFile(path.join(dir, 'manifest.json'), manifestBytes);

  await writeTree(dir, postSignFiles);
  return { dir, manifestBytes };
}

async function signDir(dir, manifestBytes, privateKey, keyID = 'k1') {
  await fs.writeFile(path.join(dir, '.kikx-sig'),
    JSON.stringify(signPluginSignature(manifestBytes, privateKey, keyID)));
}

// Runs the REAL loader against one directory and reports what it did.
async function loadOne(dir, { mode = 'required', keypair }) {
  const registry = new PluginRegistry();
  const logger = quietLogger();
  await loadPlugins({
    pluginPaths: dir,
    registry,
    logger,
    context: signingConfig({ mode, keys: keypair ? rawPublicKeyBase64(keypair) : '' }),
  });
  const registered = Boolean(registry._pluginRegistrations?.has('sig-fixture'));
  const failures = (registry._pluginLoadErrors || []).map((failure) => String(failure.message || ''));
  return { registry, logger, registered, failures };
}

test('required + valid signature and declared inventory: the plugin loads through the gate', async () => {
  const keypair = crypto.generateKeyPairSync('ed25519');
  const { dir, manifestBytes } = await makePluginDir();
  await signDir(dir, manifestBytes, keypair.privateKey);

  const { registered, failures } = await loadOne(dir, { keypair });

  assert.ok(registered, 'a correctly signed plugin must load');
  assert.equal(failures.length, 0, `no load errors expected, got: ${JSON.stringify(failures)}`);

  await fs.rm(dir, { recursive: true, force: true });
});

test('required + unsigned: refused BEFORE import — signature:missing, never loaded', async () => {
  const keypair = crypto.generateKeyPairSync('ed25519');
  const { dir } = await makePluginDir();

  const { registered, failures } = await loadOne(dir, { keypair });

  assert.equal(registered, false, 'unsigned code must never reach import() in required mode');
  assert.ok(failures.some((message) => message.includes('signature:missing')),
    `expected a signature:missing failure, got ${JSON.stringify(failures)}`);

  await fs.rm(dir, { recursive: true, force: true });
});

test('required + zero configured keys: fail closed with signature:no-configured-key', async () => {
  const keypair = crypto.generateKeyPairSync('ed25519');
  const { dir, manifestBytes } = await makePluginDir();
  await signDir(dir, manifestBytes, keypair.privateKey);

  const { registered, failures } = await loadOne(dir, { keypair: null });

  assert.equal(registered, false, 'a signature nobody can verify must not open the door');
  assert.ok(failures.some((message) => message.includes('signature:no-configured-key')),
    `expected signature:no-configured-key, got ${JSON.stringify(failures)}`);

  await fs.rm(dir, { recursive: true, force: true });
});

test('required + wrong-key signature: refused with signature:invalid', async () => {
  const signer = crypto.generateKeyPairSync('ed25519');
  const stranger = crypto.generateKeyPairSync('ed25519');
  const { dir, manifestBytes } = await makePluginDir();
  await signDir(dir, manifestBytes, signer.privateKey);

  const { registered, failures } = await loadOne(dir, { keypair: stranger });

  assert.equal(registered, false);
  assert.ok(failures.some((message) => message.includes('signature:invalid')),
    `expected signature:invalid, got ${JSON.stringify(failures)}`);

  await fs.rm(dir, { recursive: true, force: true });
});

// -----------------------------------------------------------------------------
// Signed inventory — the T-matrix (tampering AFTER a valid signature)
// -----------------------------------------------------------------------------

test('signed inventory T0-T6: post-sign additions and edits are all refused, code never imported', async () => {
  const keypair = crypto.generateKeyPairSync('ed25519');
  // The fixture leaves a witness OUTSIDE the plugin directory when it runs, so
  // "refused before import" is measured rather than assumed (an in-tree witness
  // would itself be an undeclared file and muddy the test).
  const witnessPath = path.join(os.tmpdir(), `kikx-sig-witness-${process.pid}-${Date.now()}`);
  const witness = async () => {
    try {
      await fs.stat(witnessPath);
      return true;
    } catch {
      return false;
    }
  };

  const { dir, manifestBytes } = await makePluginDir({ name: 'sig-fixture', version: '1.0.0' }, {
    extraFiles: {
      'index.mjs': 'import fs from "node:fs";\n'
        + 'fs.writeFileSync(process.env.KIKX_SIG_WITNESS, "ran");\n'
        + 'export const pluginName = "sig-fixture";\n'
        + 'export function setup() { return () => {}; }\n',
      'lib/helper.mjs': 'export const help = () => 1;\n',
    },
  });
  await signDir(dir, manifestBytes, keypair.privateKey);
  process.env.KIKX_SIG_WITNESS = witnessPath;

  // T0 — the signed, fully declared tree loads (and does leave the witness:
  // that is the positive control proving the witness works at all).
  const t0 = await loadOne(dir, { keypair });
  assert.ok(t0.registered, `T0 signed+declared must load, got ${JSON.stringify(t0.failures)}`);
  assert.equal(await witness(), true, 'T0 the fixture must actually execute when admitted');

  // T1 — manifest edited after signing is caught by the envelope.
  const pristine = await fs.readFile(path.join(dir, 'manifest.json'), 'utf8');
  await fs.writeFile(path.join(dir, 'manifest.json'),
    `${JSON.stringify({ ...JSON.parse(pristine), description: 'patched after signing' }, null, 2)}`);
  await fs.rm(witnessPath, { force: true });
  const t1 = await loadOne(dir, { keypair });
  assert.equal(t1.registered, false, 'T1 an edited manifest must not load');
  assert.ok(t1.failures.some((message) => message.includes('signature:manifest-mismatch')),
    `T1 expected manifest-mismatch, got ${JSON.stringify(t1.failures)}`);
  assert.equal(await witness(), false, 'T1 refused code must never have been imported');

  // T2 — restoring the signed bytes restores admission (the refusal was the edit).
  await fs.writeFile(path.join(dir, 'manifest.json'), pristine);
  const t2 = await loadOne(dir, { keypair });
  assert.ok(t2.registered, `T2 restored manifest must load again, got ${JSON.stringify(t2.failures)}`);

  // T3/T4/T5 — files added AFTER signing. Each is removed again so the cases
  // stay independent. Under the old gate every one of these was ADMITTED.
  const tampering = [
    { id: 'T3', file: 'ggml-large.bin', content: Buffer.alloc(4 * 1024 * 1024, 7) },
    { id: 'T4', file: 'evil.mjs', content: 'export const pluginName = "evil";\n' },
    { id: 'T5', file: 'node_modules/dep/index.mjs', content: 'module.exports = {};\n' },
  ];
  for (const entry of tampering) {
    const target = path.join(dir, entry.file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, entry.content);
    await fs.rm(witnessPath, { force: true });
    const result = await loadOne(dir, { keypair });
    assert.equal(result.registered, false, `${entry.id} an undeclared ${entry.file} must not load`);
    assert.ok(result.failures.some((message) => message.includes('signature:undeclared-file')),
      `${entry.id} expected signature:undeclared-file, got ${JSON.stringify(result.failures)}`);
    assert.equal(await witness(), false, `${entry.id} refused code must never have been imported`);
    await fs.rm(target, { force: true });
    await fs.rm(path.join(dir, 'node_modules'), { recursive: true, force: true });
  }

  // T6 — a DECLARED file rewritten after signing defeats the plaintext inventory.
  await fs.writeFile(path.join(dir, 'lib/helper.mjs'), 'export const help = () => 666;\n');
  await fs.rm(witnessPath, { force: true });
  const t6 = await loadOne(dir, { keypair });
  assert.equal(t6.registered, false, 'T6 a modified declared file must not load');
  assert.ok(t6.failures.some((message) => message.includes('signature:file-digest-mismatch')),
    `T6 expected signature:file-digest-mismatch, got ${JSON.stringify(t6.failures)}`);
  assert.equal(await witness(), false, 'T6 refused code must never have been imported');

  delete process.env.KIKX_SIG_WITNESS;
  await fs.rm(witnessPath, { force: true });
  await fs.rm(dir, { recursive: true, force: true });
});

test('declared exclusion is honoured, but an undeclared exclusion is not a free pass', async () => {
  const keypair = crypto.generateKeyPairSync('ed25519');
  // `exclude` lives INSIDE the signed manifest, so it is a signed declaration:
  // a runtime log may be skipped by the publisher, an added .mjs may not.
  const { dir, manifestBytes } = await makePluginDir(
    { name: 'sig-fixture', version: '1.0.0', exclude: [ '*.log' ] },
  );
  await signDir(dir, manifestBytes, keypair.privateKey);

  await fs.writeFile(path.join(dir, 'plugin.log'), 'noise from a previous run\n');
  const withLog = await loadOne(dir, { keypair });
  assert.ok(withLog.registered,
    `an excluded file must not block the load, got ${JSON.stringify(withLog.failures)}`);

  await fs.writeFile(path.join(dir, 'sneaky.mjs'), 'export const x = 1;\n');
  const withCode = await loadOne(dir, { keypair });
  assert.equal(withCode.registered, false, 'an exclusion for *.log must not admit a .mjs');
  assert.ok(withCode.failures.some((message) => message.includes('signature:undeclared-file')),
    `expected signature:undeclared-file, got ${JSON.stringify(withCode.failures)}`);

  await fs.rm(dir, { recursive: true, force: true });
});

test('unsafe mode: unsigned plugin loads, and the loader warns LOUDLY once', async () => {
  const { dir } = await makePluginDir({ name: 'sig-fixture', version: '1.0.0' }, { inventory: false });

  const { registered, logger } = await loadOne(dir, { mode: 'unsafe', keypair: null });

  assert.ok(registered, 'unsafe is the development bypass — it must keep working');
  const warnings = logger.lines.filter((line) => line.level === 'warn'
    && /signature verification disabled|KIKX_PLUGIN_SIGNATURE_MODE=unsafe/i.test(line.text));
  assert.equal(warnings.length, 1,
    `exactly one startup warning expected, got ${warnings.length}: ${JSON.stringify(warnings)}`);

  await fs.rm(dir, { recursive: true, force: true });
});
