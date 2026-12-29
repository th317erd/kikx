'use strict';

// C3: the AEOR framework root must not default to a hardcoded /home/<user>
// checkout. Resolution is checkout-relative (vendor/node_modules/sibling
// checkouts), with options/config/env still taking precedence, and the override
// key documented in .env.example.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  aeorWebComponentsRootCandidates,
  resolveDefaultAeorWebComponentsRoot,
} from '../../src/server/aeor-components-root.mjs';

test('AEOR default root prefers a checkout-local vendor checkout', async (t) => {
  let root = await fs.mkdtemp(path.join(os.tmpdir(), 'kikx-aeor-root-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let vendor = path.join(root, 'vendor', 'aeor-web-components');
  await fs.mkdir(vendor, { recursive: true });
  let sibling = path.join(path.dirname(root), 'aeor-web-components');
  await fs.mkdir(sibling, { recursive: true });
  t.after(() => fs.rm(sibling, { recursive: true, force: true }));

  assert.equal(resolveDefaultAeorWebComponentsRoot({ checkoutRoot: root }), vendor);
});

test('AEOR default root resolves a workspace sibling checkout without a home path', async (t) => {
  let workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'kikx-aeor-ws-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  let checkout = path.join(workspace, 'kikx-workspace', 'kikx');
  let sibling = path.join(workspace, 'aeor-web-components');
  await fs.mkdir(checkout, { recursive: true });
  await fs.mkdir(sibling, { recursive: true });

  assert.equal(resolveDefaultAeorWebComponentsRoot({ checkoutRoot: checkout }), sibling);
  assert.ok(aeorWebComponentsRootCandidates(checkout).every((candidate) => candidate.startsWith(workspace)));
});

test('AEOR default root falls back to the checkout vendor path when nothing exists', async (t) => {
  let root = await fs.mkdtemp(path.join(os.tmpdir(), 'kikx-aeor-empty-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let candidates = aeorWebComponentsRootCandidates(root);
  assert.equal(resolveDefaultAeorWebComponentsRoot({ checkoutRoot: root }), candidates[0]);
  assert.equal(candidates[0], path.join(root, 'vendor', 'aeor-web-components'));
});

test('create-server has no hardcoded home path and .env.example documents the override', async () => {
  let serverSource = await fs.readFile(new URL('../../src/server/create-server.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(serverSource, /['"]\/home\/[^'"]*aeor-web-components['"]/,
    'create-server must not hardcode an absolute /home/... AEOR checkout');
  assert.match(serverSource, /resolveDefaultAeorWebComponentsRoot/, 'uses the relative resolver');

  let envExample = await fs.readFile(new URL('../../.env.example', import.meta.url), 'utf8');
  assert.match(envExample, /AEOR_WEB_COMPONENTS_DIR/, 'override key documented in .env.example');
});
