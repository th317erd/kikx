#!/usr/bin/env node
'use strict';

// Move already-persisted frames (and their commit/ref bookkeeping) from one
// session to another. Defaults to a read-only plan; pass --apply to write.
// Always writes a JSON backup before mutating; --restore <backup.json> undoes
// an applied move in one transaction.
//
// Usage:
//   node --env-file-if-exists=.env.dev scripts/move-session-frames.mjs \
//     --source <sessionID> --target <sessionID> --frames-file <ids.json> [--apply]
//   node scripts/move-session-frames.mjs --restore <backup.json> --apply

import fs from 'node:fs';
import pg from 'pg';
import {
  commitPath,
  framePath,
  normalizeRoot,
  refPath,
  sessionPath,
} from '../src/core/aeordb/frame-store-paths.mjs';
import {
  buildMigrationCommit,
  chunks,
  filterCommitForMovedFrames,
  frameIDFromPath,
  moveFrameBody,
  parseFrameIDs,
} from './move-session-frames-helpers.mjs';

const ROOT_DEFAULT = '/kikx';
const COMMIT_CHUNK_SIZE = 100;

function usage() {
  console.log(`Usage:
  node scripts/move-session-frames.mjs --source <sid> --target <sid> (
      --frames-file <file> | --all
    ) [--apply] [--backup <file>] [--root /kikx] [--database-url <url>]

  node scripts/move-session-frames.mjs --restore <backup.json> [--apply] [--database-url <url>]

Options:
  --frames-file <file>  JSON array, { "frameIDs": [...] }, or newline/comma list
  --all                 Select every frame in the source session
  --apply               Perform the move (default is a dry-run plan)
  --backup <file>       Backup path (default /tmp/kikx-frame-move-<timestamp>.json)
  --restore <file>      Restore a backup produced by --apply
  --database-url <url>  PostgreSQL URL (default $ORG_AEOR_KIKX_DATABASE_URL)
  --root <path>         Document root (default /kikx)`);
}

export function parseArgs(argv) {
  let options = {
    source: '', target: '', framesFile: '', all: false, apply: false,
    backup: '', restore: '', databaseUrl: process.env.ORG_AEOR_KIKX_DATABASE_URL || process.env.DATABASE_URL || '',
    root: ROOT_DEFAULT,
  };
  for (let i = 0; i < argv.length; i += 1) {
    let arg = argv[i];
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (arg === '--all') { options.all = true; continue; }
    if (arg === '--apply') { options.apply = true; continue; }
    let value = argv[i + 1];
    if (value === undefined) throw new Error(`missing value for ${arg}`);
    i += 1;
    if (arg === '--source') options.source = value;
    else if (arg === '--target') options.target = value;
    else if (arg === '--frames-file') options.framesFile = value;
    else if (arg === '--backup') options.backup = value;
    else if (arg === '--restore') options.restore = value;
    else if (arg === '--database-url') options.databaseUrl = value;
    else if (arg === '--root') options.root = value;
    else throw new Error(`unknown option: ${arg}`);
  }
  return options;
}

function sessionFramePrefix(root, sessionID) {
  return `${root}/sessions/${encodeURIComponent(sessionID)}/interactions/`;
}

function sessionCommitPrefix(root, sessionID) {
  return `${root}/sessions/${encodeURIComponent(sessionID)}/commits/`;
}

async function loadRowsByPaths(client, paths) {
  let rows = [];
  for (let part of chunks(paths, 200)) {
    if (part.length === 0) continue;
    let result = await client.query(
      'SELECT path, body, raw, updated_at FROM documents WHERE path = ANY($1::text[])',
      [ part ],
    );
    rows.push(...result.rows);
  }
  return rows;
}

async function loadSessionManifest(client, root, sessionID) {
  let path = sessionPath(root, sessionID);
  let result = await client.query('SELECT path, body, raw, updated_at FROM documents WHERE path = $1', [ path ]);
  let row = result.rows[0] || null;
  if (!row) throw new Error(`session not found: ${sessionID} (${path})`);
  let manifest = JSON.parse(row.body);
  if (manifest?.id !== sessionID)
    throw new Error(`session manifest id mismatch: ${path} -> ${manifest?.id}`);
  return { row, manifest };
}

async function loadSourceFrameRows(client, root, sourceSessionID, selectedIDs, all) {
  let prefix = sessionFramePrefix(root, sourceSessionID);
  let result = await client.query('SELECT path FROM documents WHERE path LIKE $1', [`${prefix}%`]);
  let wanted = selectedIDs ? new Set(selectedIDs.map((id) => id.toLowerCase())) : null;
  let paths = [];
  for (let row of result.rows) {
    if (!row.path.includes('/frames/')) continue;
    let id = frameIDFromPath(row.path);
    if (!id) continue;
    if (wanted && !wanted.has(id)) continue;
    paths.push(row.path);
  }
  let rows = await loadRowsByPaths(client, paths);
  return { rows, paths };
}

async function loadTargetExistingIDs(client, root, targetSessionID) {
  let prefix = sessionFramePrefix(root, targetSessionID);
  let result = await client.query('SELECT path FROM documents WHERE path LIKE $1', [`${prefix}%`]);
  let ids = new Set();
  for (let row of result.rows) {
    if (!row.path.includes('/frames/')) continue;
    let id = frameIDFromPath(row.path);
    if (id) ids.add(id);
  }
  return ids;
}

async function loadSessionCommits(client, root, sessionID) {
  let prefix = sessionCommitPrefix(root, sessionID);
  let result = await client.query('SELECT path, body, raw, updated_at FROM documents WHERE path LIKE $1', [`${prefix}%`]);
  return result.rows;
}

async function loadRefRow(client, root, sessionID) {
  let path = refPath(root, sessionID, 'heads/main');
  let result = await client.query('SELECT path, body, raw, updated_at FROM documents WHERE path = $1', [ path ]);
  return result.rows[0] || null;
}

function maxCommitOrderFromRows(rows = []) {
  let max = 0;
  for (let row of rows) {
    try {
      let commit = JSON.parse(row.body);
      if (Number.isFinite(commit?.order)) max = Math.max(max, commit.order);
      else {
        let match = /\/(\d+)-/.exec(String(row.path).split('/').pop() || '');
        if (match) max = Math.max(max, Number(match[1]));
      }
    } catch (_error) {}
  }
  return max;
}

function maxCommitOrderFromPath(rows = []) {
  let max = 0;
  for (let row of rows) {
    let name = String(row.path).split('/').pop() || '';
    let match = /^(\d+)-/.exec(name);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max;
}

async function buildPlan(client, options) {
  let root = normalizeRoot(options.root);
  let source = options.source;
  let target = options.target;
  if (!source || !target) throw new Error('--source and --target are required');
  if (source === target) throw new Error('source and target sessions must differ');
  if (!options.all && !options.framesFile) throw new Error('one of --frames-file or --all is required');

  await loadSessionManifest(client, root, source);
  await loadSessionManifest(client, root, target);

  let requestedIDs = options.all ? null : parseFrameIDs(fs.readFileSync(options.framesFile, 'utf8'));
  let { rows: sourceFrameRows, paths: sourceFramePaths } = await loadSourceFrameRows(client, root, source, requestedIDs, options.all);
  if (sourceFrameRows.length === 0)
    throw new Error(options.all ? `source session has no frames: ${source}` : 'none of the requested frame IDs exist in the source session');

  let movedIDs = new Set(sourceFrameRows.map((row) => frameIDFromPath(row.path)).filter(Boolean));
  let targetExistingIDs = await loadTargetExistingIDs(client, root, target);
  let conflicts = [ ...movedIDs ].filter((id) => targetExistingIDs.has(id));
  if (conflicts.length > 0)
    throw new Error(`target already contains ${conflicts.length} selected frame ID(s), first: ${conflicts[0]}`);

  let sourceCommits = await loadSessionCommits(client, root, source);
  let commitsToModify = [];
  let commitsToDelete = [];
  let sourceCommitRowsBefore = [];
  for (let row of sourceCommits) {
    let commit;
    try { commit = JSON.parse(row.body); } catch (_error) { continue; }
    let hasMoved = (Array.isArray(commit.changes) && commit.changes.some((change) => movedIDs.has(change?.frameID)))
      || (Array.isArray(commit.frameIDs) && commit.frameIDs.some((id) => movedIDs.has(id)));
    if (!hasMoved) continue;
    let updated = filterCommitForMovedFrames(commit, movedIDs);
    sourceCommitRowsBefore.push(row);
    if (updated === null) commitsToDelete.push(row.path);
    else if (updated !== commit) commitsToModify.push({ path: row.path, before: row.body, after: JSON.stringify(updated) });
  }

  // Group frame rows by frame ID; all persisted type versions of a moved ID
  // travel together. Every version gets a target path and a body sessionID
  // rewrite. Target commits are grouped by ID so each ID gets one new commit.
  let rowsByID = new Map();
  for (let row of sourceFrameRows) {
    let id = frameIDFromPath(row.path);
    if (!rowsByID.has(id)) rowsByID.set(id, []);
    rowsByID.get(id).push(row);
  }
  let targetCommits = await loadSessionCommits(client, root, target);
  let targetRefBefore = await loadRefRow(client, root, target);
  let sourceRefBefore = await loadRefRow(client, root, source);
  let targetHead = maxCommitOrderFromPath(targetCommits);
  if (targetRefBefore) {
    try { targetHead = Math.max(targetHead, Number(JSON.parse(targetRefBefore.body)?.commitOrder || 0)); } catch (_error) {}
  }

  let timestamp = Date.now() * 1000;
  let nextOrder = targetHead + 1;
  let insertRows = [];
  let targetCommitPlans = [];
  let idOrder = [ ...movedIDs ].sort((left, right) => {
    let lrow = rowsByID.get(left)?.[0];
    let rrow = rowsByID.get(right)?.[0];
    let lts = Number(JSON.parse(lrow?.body || '{}')?.timestamp || 0);
    let rts = Number(JSON.parse(rrow?.body || '{}')?.timestamp || 0);
    return lts - rts || left.localeCompare(right);
  });
  for (let ids of chunks(idOrder, COMMIT_CHUNK_SIZE)) {
    let order = nextOrder++;
    let commit = buildMigrationCommit({
      order,
      parentOrder: order > 1 ? order - 1 : null,
      frameIDs: ids,
      timestamp,
    });
    let path = commitPath(root, target, commit);
    targetCommitPlans.push({ path, body: JSON.stringify(commit), raw: false, updated_at: timestamp / 1000 });
    for (let id of ids) {
      for (let row of rowsByID.get(id) || []) {
        let frame = JSON.parse(row.body);
        let targetFramePath = framePath(root, target, frame);
        let body = moveFrameBody(row.body, target, order);
        insertRows.push({ path: targetFramePath, body, raw: row.raw, updated_at: row.updated_at });
      }
    }
  }

  let targetRefBody = targetRefBefore ? JSON.parse(targetRefBefore.body) : { name: 'heads/main', commitOrder: 0 };
  targetRefBody.commitOrder = nextOrder - 1;
  let targetRefPath = refPath(root, target, 'heads/main');
  let targetRefInsert = { path: targetRefPath, body: JSON.stringify(targetRefBody), raw: false, updated_at: Date.now() };

  // Source ref should not point past the newest remaining source commit if the
  // moved frames lived in the tail. We derive the remaining head from the paths
  // that will still exist after deletes.
  let deletedCommitSet = new Set(commitsToDelete);
  let remainingCommitPaths = sourceCommits.filter((row) => !deletedCommitSet.has(row.path));
  let remainingHead = maxCommitOrderFromPath(remainingCommitPaths);
  let sourceRefUpdate = null;
  if (sourceRefBefore) {
    let body = JSON.parse(sourceRefBefore.body);
    if (Number(body.commitOrder || 0) !== remainingHead)
      sourceRefUpdate = { path: sourceRefBefore.path, body: JSON.stringify({ ...body, commitOrder: remainingHead }), raw: sourceRefBefore.raw, updated_at: sourceRefBefore.updated_at };
  }

  // Report dangling parent/tool-call links that point outside the moved set.
  let selectedIDSet = new Set(movedIDs);
  let dangling = [];
  for (let row of sourceFrameRows) {
    let frame;
    try { frame = JSON.parse(row.body); } catch (_error) { continue; }
    let refs = [
      [ 'parentID', frame.parentID ],
      [ 'toolCallFrameID', frame.content?.toolCallFrameID ],
    ];
    for (let [ field, ref ] of refs) {
      if (!ref || selectedIDSet.has(ref)) continue;
      dangling.push({ frameID: frame.id, field, ref });
    }
  }

  return {
    source, target, root,
    requestedIDs: requestedIDs ? requestedIDs.length : null,
    movedIDs: [ ...movedIDs ],
    selectedFrameRowCount: sourceFrameRows.length,
    sourceFramePathsDelete: sourceFrameRows.map((row) => row.path),
    sourceFrameRowsBefore: sourceFrameRows,
    sourceCommitRowsBefore,
    sourceCommitsDelete: commitsToDelete,
    sourceCommitsModify: commitsToModify,
    sourceRefBefore,
    sourceRefUpdate,
    targetRefBefore,
    targetRefInsert,
    targetCommitPlans,
    targetInsertRows: insertRows,
    dangling,
    commitsToDeleteCount: commitsToDelete.length,
    commitsToModifyCount: commitsToModify.length,
  };
}

function summarizePlan(plan) {
  let ids = new Set(plan.movedIDs);
  let first = plan.sourceFrameRowsBefore[0];
  let last = plan.sourceFrameRowsBefore.at(-1);
  let types = new Map();
  for (let row of plan.sourceFrameRowsBefore) {
    try {
      let frame = JSON.parse(row.body);
      types.set(frame.type || '?', (types.get(frame.type || '?') || 0) + 1);
    } catch (_error) {}
  }
  console.log(JSON.stringify({
    mode: 'plan',
    source: plan.source,
    target: plan.target,
    selectedFrameIDs: ids.size,
    sourceFrameRows: plan.selectedFrameRowCount,
    sourceFramePathsToDelete: plan.sourceFramePathsDelete.length,
    sourceCommitsToDelete: plan.commitsToDeleteCount,
    sourceCommitsToModify: plan.commitsToModifyCount,
    targetCommitsToInsert: plan.targetCommitPlans.length,
    targetFrameRowsToInsert: plan.targetInsertRows.length,
    danglingRefs: plan.dangling.length,
    firstSelectedPath: first?.path || null,
    lastSelectedPath: last?.path || null,
    frameTypes: Object.fromEntries([ ...types.entries() ].sort((a, b) => b[1] - a[1])),
  }, null, 2));
  if (plan.dangling.length > 0)
    console.log(`note: ${plan.dangling.length} selected frame(s) reference a parent/tool frame left behind (first: ${JSON.stringify(plan.dangling[0])})`);
}

async function applyPlan(client, plan, backupPath) {
  let backup = {
    version: 1,
    createdAt: new Date().toISOString(),
    source: plan.source,
    target: plan.target,
    root: plan.root,
    sourceFrameRowsBefore: plan.sourceFrameRowsBefore,
    sourceCommitRowsBefore: plan.sourceCommitRowsBefore,
    sourceRefBefore: plan.sourceRefBefore,
    targetRefBefore: plan.targetRefBefore,
    targetRefPath: plan.targetRefInsert.path,
    sourceFramePathsDelete: plan.sourceFramePathsDelete,
    sourceCommitsDelete: plan.sourceCommitsDelete,
    sourceCommitsModify: plan.sourceCommitsModify,
    targetCommitPathsInserted: plan.targetCommitPlans.map((row) => row.path),
    targetFramePathsInserted: plan.targetInsertRows.map((row) => row.path),
  };
  fs.writeFileSync(backupPath, JSON.stringify(backup));
  console.log(`backup written: ${backupPath} (${fs.statSync(backupPath).size} bytes)`);

  await client.query('BEGIN');
  try {
    let allDelete = [ ...plan.sourceFramePathsDelete, ...plan.sourceCommitsDelete ];
    for (let part of chunks(allDelete, 500)) {
      if (part.length > 0)
        await client.query('DELETE FROM documents WHERE path = ANY($1::text[])', [ part ]);
    }
    for (let change of plan.sourceCommitsModify) {
      await client.query('UPDATE documents SET body = $2 WHERE path = $1', [ change.path, change.after ]);
    }
    if (plan.sourceRefUpdate) {
      await client.query('UPDATE documents SET body = $2 WHERE path = $1', [ plan.sourceRefUpdate.path, plan.sourceRefUpdate.body ]);
    }
    for (let row of plan.targetInsertRows) {
      await client.query(
        'INSERT INTO documents (path, body, raw, updated_at) VALUES ($1, $2, $3, $4)',
        [ row.path, row.body, row.raw, row.updated_at ],
      );
    }
    for (let row of plan.targetCommitPlans) {
      await client.query(
        'INSERT INTO documents (path, body, raw, updated_at) VALUES ($1, $2, $3, $4)',
        [ row.path, row.body, row.raw, row.updated_at ],
      );
    }
    await client.query(
      `INSERT INTO documents (path, body, raw, updated_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (path) DO UPDATE SET body = EXCLUDED.body, raw = EXCLUDED.raw, updated_at = EXCLUDED.updated_at`,
      [ plan.targetRefInsert.path, plan.targetRefInsert.body, plan.targetRefInsert.raw, plan.targetRefInsert.updated_at ],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
  console.log(JSON.stringify({
    mode: 'applied',
    source: plan.source,
    target: plan.target,
    movedFrameIDs: plan.movedIDs.length,
    deletedSourceFrameRows: plan.sourceFramePathsDelete.length,
    deletedSourceCommits: plan.commitsToDeleteCount,
    updatedSourceCommits: plan.commitsToModifyCount,
    insertedTargetFrameRows: plan.targetInsertRows.length,
    insertedTargetCommits: plan.targetCommitPlans.length,
    backup: backupPath,
  }, null, 2));
}

async function restoreBackup(client, backupPath, apply) {
  let backup = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
  if (!backup || backup.version !== 1) throw new Error('unsupported backup format');
  let deletes = [ ...(backup.targetFramePathsInserted || []), ...(backup.targetCommitPathsInserted || []) ];
  console.log(JSON.stringify({
    mode: apply ? 'restore-applied' : 'restore-plan',
    backup: backupPath,
    source: backup.source,
    target: backup.target,
    deleteTargetRows: deletes.length,
    restoreSourceFrameRows: (backup.sourceFrameRowsBefore || []).length,
    restoreSourceCommitRows: (backup.sourceCommitRowsBefore || []).length,
    restoreSourceRef: Boolean(backup.sourceRefBefore),
    restoreTargetRef: Boolean(backup.targetRefBefore),
  }, null, 2));
  if (!apply) return;
  await client.query('BEGIN');
  try {
    for (let part of chunks(deletes, 500)) {
      if (part.length > 0)
        await client.query('DELETE FROM documents WHERE path = ANY($1::text[])', [ part ]);
    }
    let restoreRows = [
      ...(backup.sourceFrameRowsBefore || []),
      ...(backup.sourceCommitRowsBefore || []),
    ];
    if (backup.sourceRefBefore) restoreRows.push(backup.sourceRefBefore);
    for (let row of restoreRows) {
      await client.query(
        `INSERT INTO documents (path, body, raw, updated_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (path) DO UPDATE SET body = EXCLUDED.body, raw = EXCLUDED.raw, updated_at = EXCLUDED.updated_at`,
        [ row.path, row.body, row.raw, row.updated_at ],
      );
    }
    if (backup.targetRefBefore) {
      await client.query(
        `INSERT INTO documents (path, body, raw, updated_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (path) DO UPDATE SET body = EXCLUDED.body, raw = EXCLUDED.raw, updated_at = EXCLUDED.updated_at`,
        [ backup.targetRefBefore.path, backup.targetRefBefore.body, backup.targetRefBefore.raw, backup.targetRefBefore.updated_at ],
      );
    } else if (backup.targetRefPath) {
      await client.query('DELETE FROM documents WHERE path = $1', [ backup.targetRefPath ]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
  console.log('restore complete');
}

async function main() {
  let options = parseArgs(process.argv.slice(2));
  if (options.help) { usage(); return; }
  if (!options.databaseUrl) throw new Error('database URL missing: pass --database-url or set ORG_AEOR_KIKX_DATABASE_URL');
  let client = new pg.Client({ connectionString: options.databaseUrl });
  await client.connect();
  try {
    if (options.restore) {
      await restoreBackup(client, options.restore, options.apply);
      return;
    }
    let plan = await buildPlan(client, options);
    summarizePlan(plan);
    if (!options.apply) {
      console.log('dry-run only; pass --apply to execute');
      return;
    }
    let backupPath = options.backup || `/tmp/kikx-frame-move-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    await applyPlan(client, plan, backupPath);
  } finally {
    await client.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(`move-session-frames: ${error.message}`);
    process.exitCode = 1;
  });
}
