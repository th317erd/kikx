'use strict';

// Stale test-scratch sweeper — see spec/scripts/kikx-tmp-sweep-spec.mjs.
//
// Dozens of specs mkdtemp into /tmp without teardown; 14,400+ orphaned
// kikx-* fixture dirs accumulated across runs and sessions. The lane runner
// calls this ONCE per invocation. Two gates keep it safe for everyone:
//   - NAME: mkdtemp's exact shape — ^kikx-.+-[A-Za-z0-9]{6}$ (fixed names
//     like kikx-arms-854e and foreign prefixes never match).
//   - AGE: older than 6 hours (default) — a concurrent run's fresh dirs
//     (this host or any other bot's) are never candidates.
// Returns the basenames removed (for logging/tests).

import { readdirSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const MKDMTMP_SHAPE = /^kikx-.+-[A-Za-z0-9]{6}$/;
const DEFAULT_MAX_AGE_SECONDS = 6 * 3600;
// process-manager's per-child output capture dirs ($TMPDIR/kikx-processes/
// proc-<16hex>, process-manager-constants DEFAULT_TEMP_ROOT). Test lanes
// orphan thousands of these (9,151 dirs / 54MB counted 2026-12-11); the
// mkdtemp gate above never matches them (nested + different shape). Separate,
// more conservative gates: 24h (not 6h — async children legitimately run for
// hours) measured against the NEWEST mtime of the dir OR any file inside, so
// a live writer keeps its directory; only silent orphans are candidates.
const PROC_SHAPE = /^proc-[0-9a-f]{16}$/;
const PROC_MAX_AGE_SECONDS = 24 * 3600;

export function sweepStaleKikxScratch({ root = tmpdir(), now = Date.now() / 1000, maxAgeSeconds = DEFAULT_MAX_AGE_SECONDS } = {}) {
  const removed = [];
  let entries;
  try {
    entries = readdirSync(root);
  } catch (_error) {
    return removed;
  }

  for (const name of entries) {
    if (!MKDMTMP_SHAPE.test(name))
      continue;

    const target = path.join(root, name);
    try {
      const info = statSync(target);
      if (!info.isDirectory())
        continue;
      if (now - info.mtimeMs / 1000 < maxAgeSeconds)
        continue;
      rmSync(target, { recursive: true, force: true });
      removed.push(name);
    } catch (_error) {
      // A dir racing away (another sweeper, a cleanup) is fine — skip it.
    }
  }

  sweepProcessOutputDirs(root, now, removed);

  return removed;
}

function sweepProcessOutputDirs(root, now, removed) {
  const proot = path.join(root, 'kikx-processes');
  let entries;
  try {
    entries = readdirSync(proot);
  } catch (_error) {
    return;                                   // absent on hosts that never spawn children
  }

  for (const name of entries) {
    if (!PROC_SHAPE.test(name))
      continue;                               // name gate: only our exact proc-<16hex> shape

    const target = path.join(proot, name);
    try {
      const info = statSync(target);
      if (!info.isDirectory())
        continue;
      let newest = info.mtimeMs;
      for (const file of readdirSync(target)) {
        try {
          const fileMtime = statSync(path.join(target, file)).mtimeMs;
          if (fileMtime > newest)
            newest = fileMtime;               // a live writer refreshes its file, not the dir
        } catch (_error) {
          // File racing away — ignore.
        }
      }
      if (now - newest / 1000 < PROC_MAX_AGE_SECONDS)
        continue;
      rmSync(target, { recursive: true, force: true });
      removed.push(name);
    } catch (_error) {
      // Dir racing away — fine.
    }
  }
}

// Lane-runner entry: one sweep per invocation, real tmpdir, default gate.
export function sweepOnce() {
  const removed = sweepStaleKikxScratch();
  if (removed.length > 0)
    console.log(`[tmp-sweep] removed ${removed.length} stale kikx scratch dir(s)`);
  return removed;
}
