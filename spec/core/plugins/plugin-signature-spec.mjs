'use strict';

// =============================================================================
// Plugin signatures (campaign S4, plan §5-S4 rev 3 + §10 enterprise posture)
// =============================================================================
// Envelope (`.kikx-sig` beside manifest.json), mirroring Xenocept's shape with
// the `keyID` field §10 reserves for multi-publisher trust anchors:
//
//   { keyID, payload: base64(manifest.json bytes), signature: base64(Ed25519) }
//
// Verification, fail-closed in this order:
//   no configured keys      -> 'signature:no-configured-key'
//   .kikx-sig absent        -> 'signature:missing'
//   envelope unparseable    -> 'signature:malformed'
//   payload != disk bytes   -> 'signature:manifest-mismatch'  (tampered after signing)
//   Ed25519 verify fails    -> 'signature:invalid'            (wrong key or forged)
// ...and, once the manifest itself is proven authentic, the SIGNED FILE
// INVENTORY inside it (owner-approved 2026-12-22):
//   no `files` block        -> 'signature:no-file-inventory'
//   malformed entries       -> 'signature:inventory-malformed'
//   file present, undeclared-> 'signature:undeclared-file'
//   declared file absent    -> 'signature:missing-file'
//   bytes/sha256 differ     -> 'signature:file-digest-mismatch'
//   symlink / special file  -> 'signature:unsafe-file-type'
//
// `keyID` is RECORDED on every signature and tried first during verification;
// with bare comma-separated keys configured today, a non-matching keyID falls
// back to trying every configured key — the id pairing becomes authoritative
// when trust anchors gain names (reserved, §10).

import assert from 'node:assert/strict';
import test from 'node:test';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  parseSigningPublicKeys,
  verifyPluginSignature,
  signPluginSignature,
  admitPluginDirectory,
  verifyFileInventory,
  normalizeInventoryPath,
  compileInventoryGlob,
} from '../../../src/core/plugins/plugin-signature.mjs';

function keypair() {
  return crypto.generateKeyPairSync('ed25519');
}

function base64(buffer) {
  return Buffer.from(buffer).toString('base64');
}

async function sha256File(filePath) {
  return crypto.createHash('sha256').update(await fs.readFile(filePath)).digest('hex');
}

// Writes `files` into a fresh temp dir and returns the directory.
async function makeDir(files = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kikx-sig-'));
  for (const [ name, content ] of Object.entries(files)) {
    const target = path.join(dir, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }
  return dir;
}

// Builds a manifest whose `files` block genuinely describes the directory.
async function inventoryOf(dir) {
  const entries = [];
  async function walk(current, prefix) {
    for (const child of (await fs.readdir(current, { withFileTypes: true }))
      .toSorted((a, b) => a.name.localeCompare(b.name))) {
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
      entries.push({ path: relative, bytes: (await fs.stat(full)).size, sha256: await sha256File(full) });
    }
  }
  await walk(dir, '');
  return entries;
}

function publicKeyOf(keyPair) {
  return [ keyPair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64') ]
    .flatMap((raw) => parseSigningPublicKeys(raw));
}

test('parseSigningPublicKeys: comma-separated raw keys, empty means EMPTY (fail closed)', () => {
  const { publicKey } = keypair();
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);

  const [ parsed ] = parseSigningPublicKeys(base64(raw));
  assert.equal(parsed.type, 'public', 'a raw 32-byte base64 key imports as a public KeyObject');

  assert.deepEqual(parseSigningPublicKeys(''), [], 'no configured keys parses to an empty list');
  assert.deepEqual(parseSigningPublicKeys(null), [], 'and so does a missing value');
  assert.deepEqual(parseSigningPublicKeys('not-a-key!!'), [],
    'garbage is dropped, never trusted by accident');
});

test('sign then verify round-trips; the envelope carries keyID + base64 payload', async () => {
  const { privateKey, publicKey } = keypair();
  const manifest = Buffer.from(JSON.stringify({ name: 'alpha', version: '1.0.0' }, null, 2));
  const doc = signPluginSignature(manifest, privateKey, 'test-key-1');

  assert.equal(doc.keyID, 'test-key-1', 'the keyID travels for future trust anchors');
  assert.deepEqual(JSON.parse(Buffer.from(doc.payload, 'base64').toString()), JSON.parse(manifest.toString()),
    'payload decodes to the exact manifest bytes');
  assert.equal(typeof doc.signature, 'string');

  const result = verifyPluginSignature({
    manifestBytes: manifest,
    signatureDoc: doc,
    publicKeys: [ publicKey ],
  });
  assert.equal(result.ok, true);
  assert.equal(result.keyID, 'test-key-1');
});

test('verifyPluginSignature: every failure mode has its own closed-vocabulary reason', async () => {
  const { privateKey, publicKey } = keypair();
  const otherKeys = [ keypair().publicKey ];
  const manifest = Buffer.from(JSON.stringify({ name: 'beta' }, null, 2));
  const doc = signPluginSignature(manifest, privateKey, 'k1');
  const keys = [ publicKey ];

  assert.equal(verifyPluginSignature({ manifestBytes: manifest, signatureDoc: doc, publicKeys: [] }).reason,
    'signature:no-configured-key', 'zero keys is a refusal, never "no keys, no checks"');

  assert.equal(verifyPluginSignature({ manifestBytes: manifest, signatureDoc: null, publicKeys: keys }).reason,
    'signature:missing');

  assert.equal(verifyPluginSignature({
    manifestBytes: manifest,
    signatureDoc: { keyID: 'k1', payload: '!!!notbase64!!!', signature: 'x' },
    publicKeys: keys,
  }).reason, 'signature:malformed');

  const tampered = Buffer.from('{"name":"EVIL"}');
  assert.equal(verifyPluginSignature({ manifestBytes: tampered, signatureDoc: doc, publicKeys: keys }).reason,
    'signature:manifest-mismatch', 'a manifest edited after signing is caught before crypto runs');

  assert.equal(verifyPluginSignature({ manifestBytes: manifest, signatureDoc: doc, publicKeys: otherKeys }).reason,
    'signature:invalid', 'a signature from a key nobody configured is invalid');
});

test('admitPluginDirectory: unsafe bypasses; required fails closed at every gap', async () => {
  const { privateKey, publicKey } = keypair();
  const dir = await makeDir({ 'index.mjs': 'export const pluginName = "fixture";\n' });
  const keys = publicKeyOf({ publicKey });

  // unsafe mode admits anything, unverified (the loud warning lives in the loader).
  assert.equal(await admitPluginDirectory(dir, { mode: 'unsafe', publicKeys: [] }), null);

  // required + no keys: refused BEFORE even reading the directory.
  assert.equal(await admitPluginDirectory(dir, { mode: 'required', publicKeys: [] }),
    'signature:no-configured-key');

  // required + keys + no signature yet: missing.
  const manifest = Buffer.from(JSON.stringify({ name: 'fixture', version: '0.0.1' }));
  await fs.writeFile(path.join(dir, 'manifest.json'), manifest);
  assert.equal(await admitPluginDirectory(dir, { mode: 'required', publicKeys: keys }),
    'signature:missing');

  // Signed, but the manifest declares no `files` block: the signature proves the
  // manifest and says nothing about the tree, so admission is refused.
  const doc = signPluginSignature(manifest, privateKey, 'fixture-key');
  await fs.writeFile(path.join(dir, '.kikx-sig'), JSON.stringify(doc));
  assert.equal(await admitPluginDirectory(dir, { mode: 'required', publicKeys: keys }),
    'signature:no-file-inventory');

  // manifest edited after signing: refused (and checked BEFORE the inventory).
  await fs.writeFile(path.join(dir, 'manifest.json'), Buffer.from('{"name":"patched"}'));
  assert.equal(await admitPluginDirectory(dir, { mode: 'required', publicKeys: keys }),
    'signature:manifest-mismatch');

  // A manifest declaring the tree it actually ships: admitted.
  const signed = Buffer.from(JSON.stringify({ name: 'fixture', version: '0.0.1', files: await inventoryOf(dir) }));
  await fs.writeFile(path.join(dir, 'manifest.json'), signed);
  await fs.writeFile(path.join(dir, '.kikx-sig'),
    JSON.stringify(signPluginSignature(signed, privateKey, 'fixture-key')));
  assert.equal(await admitPluginDirectory(dir, { mode: 'required', publicKeys: keys }), null);

  await fs.rm(dir, { recursive: true, force: true });
});

test('verifyFileInventory: declared tree admitted; every undeclared/absent/altered file refused', async () => {
  const dir = await makeDir({
    'index.mjs': 'export const pluginName = "fixture";\n',
    'lib/a.mjs': 'export const a = 1;\n',
  });
  const declared = await inventoryOf(dir);
  const manifest = { name: 'fixture', files: declared };

  const clean = await verifyFileInventory(dir, { manifest });
  assert.equal(clean.ok, true, `a fully declared tree must verify, got ${JSON.stringify(clean)}`);
  assert.equal(clean.stats.files, 2, 'both payload files are hashed');

  // Undeclared executable added after signing — the T4 case.
  await fs.writeFile(path.join(dir, 'evil.mjs'), 'export const pluginName = "evil";\n');
  const undeclared = await verifyFileInventory(dir, { manifest });
  assert.equal(undeclared.ok, false);
  assert.equal(undeclared.reason, 'signature:undeclared-file');
  assert.equal(undeclared.detail, 'evil.mjs', 'the refusal names the offending path');
  await fs.rm(path.join(dir, 'evil.mjs'));

  // Declared file altered — size alone cannot be trusted, so the digest decides.
  await fs.writeFile(path.join(dir, 'lib/a.mjs'), 'export const a = 666;\n');
  const altered = await verifyFileInventory(dir, { manifest });
  assert.equal(altered.ok, false);
  assert.equal(altered.reason, 'signature:file-digest-mismatch');
  assert.match(altered.detail, /^lib\/a\.mjs/);
  await fs.writeFile(path.join(dir, 'lib/a.mjs'), 'export const a = 1;\n');

  // Declared file removed: the tree is no longer the signed tree.
  await fs.rm(path.join(dir, 'lib/a.mjs'));
  const missing = await verifyFileInventory(dir, { manifest });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'signature:missing-file');
  assert.equal(missing.detail, 'lib/a.mjs');

  await fs.rm(dir, { recursive: true, force: true });
});

test('verifyFileInventory: a symlink is refused rather than followed out of the tree', async () => {
  const outside = await makeDir({ 'secret.txt': 'operator secret\n' });
  const dir = await makeDir({ 'index.mjs': 'export const pluginName = "fixture";\n' });
  await fs.symlink(path.join(outside, 'secret.txt'), path.join(dir, 'leak.txt'));

  const manifest = { name: 'fixture', files: await inventoryOf(dir) };
  const result = await verifyFileInventory(dir, { manifest });
  assert.equal(result.ok, false, 'a followed symlink would describe bytes the bundle never contained');
  assert.equal(result.reason, 'signature:unsafe-file-type');
  assert.match(result.detail, /leak\.txt is a symlink/);

  // Declaring it as an exclusion is the publisher explicitly saying it is not payload.
  const excluded = await verifyFileInventory(dir, {
    manifest: { ...manifest, exclude: [ 'leak.txt' ] },
  });
  assert.equal(excluded.ok, true, 'an explicitly excluded symlink does not block the load');

  await fs.rm(dir, { recursive: true, force: true });
  await fs.rm(outside, { recursive: true, force: true });
});

test('verifyFileInventory: malformed declarations are refused, never interpreted loosely', async () => {
  const dir = await makeDir({ 'index.mjs': 'export const pluginName = "fixture";\n' });
  const files = await inventoryOf(dir);
  const cases = [
    { label: 'no manifest', manifest: null, reason: 'signature:no-file-inventory' },
    { label: 'no files key', manifest: { name: 'x' }, reason: 'signature:no-file-inventory' },
    { label: 'files not an array', manifest: { files: {} }, reason: 'signature:inventory-malformed' },
    { label: 'entry missing sha256', manifest: { files: [ { path: 'index.mjs' } ] }, reason: 'signature:inventory-malformed' },
    { label: 'sha256 wrong length', manifest: { files: [ { path: 'index.mjs', sha256: 'abc' } ] }, reason: 'signature:inventory-malformed' },
    { label: 'negative bytes', manifest: { files: [ { ...files[0], bytes: -1 } ] }, reason: 'signature:inventory-malformed' },
    { label: 'duplicate path', manifest: { files: [ files[0], files[0] ] }, reason: 'signature:inventory-malformed' },
    { label: 'absolute path', manifest: { files: [ { ...files[0], path: '/etc/passwd' } ] }, reason: 'signature:inventory-malformed' },
    { label: 'parent traversal', manifest: { files: [ { ...files[0], path: '../outside.mjs' } ] }, reason: 'signature:inventory-malformed' },
    { label: 'exclude not an array', manifest: { files, exclude: '*.log' }, reason: 'signature:inventory-malformed' },
  ];
  for (const entry of cases) {
    const result = await verifyFileInventory(dir, { manifest: entry.manifest });
    assert.equal(result.ok, false, `${entry.label} must be refused`);
    assert.equal(result.reason, entry.reason, `${entry.label}: expected ${entry.reason}, got ${JSON.stringify(result)}`);
  }

  await fs.rm(dir, { recursive: true, force: true });
});

test('normalizeInventoryPath + compileInventoryGlob: traversal is rejected, globs are segment-aware', () => {
  assert.equal(normalizeInventoryPath('lib/a.mjs'), 'lib/a.mjs');
  assert.equal(normalizeInventoryPath('./lib//a.mjs'), 'lib/a.mjs', 'normalised, so a declaration has one spelling');
  assert.equal(normalizeInventoryPath('../escape.mjs'), null);
  assert.equal(normalizeInventoryPath('/abs.mjs'), null);
  assert.equal(normalizeInventoryPath('C:/abs.mjs'), null);
  assert.equal(normalizeInventoryPath(''), null);
  assert.equal(normalizeInventoryPath('a/../../b.mjs'), null);
  assert.equal(normalizeInventoryPath('bad\u0000name'), null);

  assert.equal(compileInventoryGlob('*.log').test('plugin.log'), true);
  assert.equal(compileInventoryGlob('*.log').test('nested/plugin.log'), false,
    'a single star never crosses a segment');
  assert.equal(compileInventoryGlob('**/*.log').test('a/b/plugin.log'), true);
  assert.equal(compileInventoryGlob('**/*.log').test('plugin.log'), true,
    '**/ also matches no directory at all');
  assert.equal(compileInventoryGlob('node_modules/**').test('node_modules/dep/index.mjs'), true);
  assert.equal(compileInventoryGlob('a?c.mjs').test('abc.mjs'), true);
  assert.equal(compileInventoryGlob('a?c.mjs').test('a/c.mjs'), false);
  assert.equal(compileInventoryGlob(''), null);
});
