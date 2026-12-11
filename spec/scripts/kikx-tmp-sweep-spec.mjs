'use strict';

// Stale test-scratch sweeper (maintenance, 2026-11-14): dozens of specs
// mkdtemp into /tmp with NO teardown — 14,400+ orphaned kikx-* fixture dirs
// accumulated across runs/sessions. Fixing every spec individually is churn
// the leak will outgrow; instead the lane runner sweeps ONCE per invocation,
// age-gated so a concurrent run's fresh dirs (any host, any bot) are never
// touched. Matching mirrors mkdtemp's shape: ^kikx-.+-[A-Za-z0-9]{6}$.

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const { sweepStaleKikxScratch } = await import('../../scripts/kikx-tmp-sweep.mjs');

function makeRoot() {
  return mkdtempSync(path.join(tmpdir(), 'sweep-spec-'));
}

test('sweep removes ONLY stale kikx-mkdtemp-shaped dirs (age + name gated)', () => {
  const root = makeRoot();
  try {
    const old = path.join(root, 'kikx-plugin-loader-Ab12xY');
    const young = path.join(root, 'kikx-plugin-loader-Zz98qq');
    const oldForeign = path.join(root, 'kikx-arms-854e');      // fixed name, 4-char tail: not mkdtemp shape
    const oldOther = path.join(root, 'other-tool-Qw12Er');      // not kikx-*
    for (const dir of [ old, young, oldForeign, oldOther ]) {
      mkdirSync(dir);
      writeFileSync(path.join(dir, 'x'), 'x');
    }
    const stale = Date.now() / 1000 - 7 * 3600;                 // 7h old = beyond the 6h gate
    for (const dir of [ old, oldForeign, oldOther ])
      utimesSync(dir, stale, stale);

    const removed = sweepStaleKikxScratch({ root, now: Date.now() / 1000 });

    assert.equal(removed.includes(path.basename(old)), true,
      'a stale mkdtemp-shaped kikx dir is swept');
    assert.equal(pathExists(young), true,
      'a FRESH dir survives — concurrent runs (any host/bot) are never touched');
    assert.equal(pathExists(oldForeign), true,
      'a fixed-name kikx dir that is not mkdtemp-shaped survives');
    assert.equal(pathExists(oldOther), true,
      'foreign prefixes are never touched');
    rmSync(root, { recursive: true, force: true });
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
});

test('sweep prunes STALE kikx-processes/proc-* output dirs, age-gated on the NEWEST file inside', () => {
  // process-manager captures every spawned child's stdout/stderr under
  // $TMPDIR/kikx-processes/proc-<16hex> (process-manager-constants). Test
  // orphans accumulate forever — 9,151 dirs / 54MB by 2026-12-11 — because
  // the mkdtemp shape gate above only matches /tmp root entries. Prune gate:
  // 24h (NOT the 6h scratch gate) measured against the NEWEST mtime of the
  // dir OR any file inside, so a long-running process still producing output
  // keeps its dir; only >24h silent orphans are candidates.
  const root = makeRoot();
  try {
    const procs = path.join(root, 'kikx-processes');
    const orphan = path.join(procs, 'proc-000373db213c0bbd');      // 25h everywhere -> pruned
    const fresh = path.join(procs, 'proc-1111111111111111');       // 1h everywhere -> kept
    const writer = path.join(procs, 'proc-2222222222222222');      // dir 25h, FILE 1h -> kept (live writer)
    const middle = path.join(procs, 'proc-3333333333333333');      // 7h everywhere -> kept (24h gate, not 6h)
    const wrongShape = path.join(procs, 'proc-notahex');            // name gate
    const foreign = path.join(procs, 'other-000373db213c0bbd');     // not proc-*
    for (const dir of [ orphan, fresh, writer, middle, wrongShape, foreign ]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'stdout.txt'), 'out');
    }
    const nowS = Date.now() / 1000;
    const h25 = nowS - 25 * 3600;
    const h7 = nowS - 7 * 3600;
    const h1 = nowS - 1 * 3600;
    for (const f of [ path.join(orphan, 'stdout.txt') ]) utimesSync(f, h25, h25);
    utimesSync(orphan, h25, h25);
    utimesSync(path.join(middle, 'stdout.txt'), h7, h7);
    utimesSync(middle, h7, h7);
    utimesSync(writer, h25, h25);                                  // dir old, file stays fresh
    for (const d of [ wrongShape, foreign ]) { utimesSync(d, h25, h25); utimesSync(path.join(d, 'stdout.txt'), h25, h25); }

    const removed = sweepStaleKikxScratch({ root, now: nowS });

    assert.ok(removed.includes(path.basename(orphan)),
      'a >24h silent proc orphan is pruned');
    assert.equal(pathExists(fresh), true, 'a fresh proc dir survives');
    assert.equal(pathExists(writer), true,
      'NEWEST-FILE gate: a live writer keeps its dir even when the dir mtime is ancient');
    assert.equal(pathExists(middle), true,
      'proc dirs use the 24h gate, not the 6h scratch gate — a 7h-old process survives');
    assert.equal(pathExists(wrongShape), true, 'proc-* without a 16-hex id survives (name gate)');
    assert.equal(pathExists(foreign), true, 'non-proc entries under kikx-processes are untouched');
    rmSync(root, { recursive: true, force: true });
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
});

test('sweep on the real tmpdir never throws and never matches non-scratch', () => {
  const probe = path.join(tmpdir(), 'kikx-sweep-probe-not-mkdtemp');
  mkdirSync(probe, { recursive: true });
  const stale = Date.now() / 1000 - 7 * 3600;
  utimesSync(probe, stale, stale);
  const removed = sweepStaleKikxScratch({ now: Date.now() / 1000 });
  assert.equal(pathExists(probe), true, 'our fixed-name probe is not mkdtemp-shaped, it survives the real sweep');
  rmSync(probe, { recursive: true, force: true });
  assert.ok(Array.isArray(removed), 'returns the list it removed (or [])');
});

function pathExists(target) {
  try {
    statSync(target);
    return true;
  } catch (_error) {
    return false;
  }
}
