'use strict';

import fs from 'node:fs';
import fsp from 'node:fs/promises';

import { pathsFromItems, readJSONFiles } from '../aeordb/aeordb-file-utils.mjs';

export const DEFAULT_PROCESS_ROOT_PATH = '/kikx';

// Fields that are always persisted. Everything else on a live record (the OS
// handle, capture streams, completion promises, timers) is process-local and must
// never be serialized.
const PERSISTED_RECORD_FIELDS = [
  'id',
  'processID',
  'agentID',
  'sessionID',
  'frameID',
  'command',
  'shell',
  'cwd',
  'pid',
  'status',
  'exitCode',
  'signal',
  'timedOut',
  'timeoutMs',
  'startedAt',
  'startedAtMs',
  'updatedAt',
  'completedAt',
  'durationMs',
  'interruptedAt',
  'stdoutPath',
  'stderrPath',
  'stdoutBytes',
  'stderrBytes',
  'stdioClosedByManager',
  'stdioCloseGraceMs',
  'completionToolOutputID',
  'completionSizeBytes',
  'completionRetrieval',
  'completionInlineLimitBytes',
  'completionLarge',
  'completionStoreError',
  'killRequested',
  'wakeOnCompletion',
  'wakeFrameID',
  'wakeCompletionOutputID',
  'wakeError',
  'wakePausedAt',
  'error',
];

// Durable process records + captured stdio. Mirrors ToolOutputStore: process
// records live under `/kikx/sessions/<sessionID>/processes/<processID>.json`, and
// completed stdout/stderr are mirrored next to them so a restart can resolve a
// reloaded wake without the volatile /tmp capture files.
export class ProcessStore {
  constructor(options = {}) {
    let db = options.db || options.aeordb;
    let {
      rootPath = DEFAULT_PROCESS_ROOT_PATH,
      clock = () => new Date().toISOString(),
    } = options;

    if (!db)
      throw new TypeError('ProcessStore requires db (or the aeordb alias)');

    this.aeordb = db;
    this.db = db;
    this.rootPath = normalizeRoot(rootPath);
    this.clock = clock;
  }

  async saveRecord(record) {
    let path = this.pathFor(record);
    if (!path)
      return null;

    let persisted = {
      ...toPersistedRecord(record),
      updatedAt: record.updatedAt || this.clock(),
    };

    await this.aeordb.putFile(path, persisted);
    await this.saveStdio(record);
    return persisted;
  }

  async saveStdio(record) {
    let paths = this.stdioPathsFor(record);
    if (!paths)
      return;

    await this.saveStream(record.stdoutPath, paths.stdoutPath);
    await this.saveStream(record.stderrPath, paths.stderrPath);
  }

  // Copy one live stdio file into AeorDB.
  //
  // This used to be `readTextFile()` then `putFile()`, which materialises the
  // whole file as a JS string and then hands fetch a second encoded copy. For a
  // 200 MB stdout that measured a 407 MB RSS increase in the serving process,
  // and the cost scaled linearly with whatever a child had emitted -- with no
  // ceiling. Streaming from disk costs one chunk at a time instead, and the
  // durable copy is byte-identical.
  async saveStream(sourcePath, destinationPath) {
    let sizeBytes = await statSize(sourcePath);
    if (sizeBytes === 0) {
      return await this.aeordb.putFile(destinationPath, '', { contentType: 'text/plain; charset=utf-8' });
    }

    let size = sizeBytes ?? await statSize(sourcePath);
    // An older or alternative client without streaming support still works: it
    // simply pays the old cost rather than failing.
    if (typeof this.aeordb.putFileStream !== 'function') {
      let content = await readTextFile(sourcePath);
      return await this.aeordb.putFile(destinationPath, content, { contentType: 'text/plain; charset=utf-8' });
    }

    let source = fs.createReadStream(sourcePath, { highWaterMark: STDIO_STREAM_CHUNK_BYTES });
    try {
      // Returns the upload response so a caller (or a spec) can confirm delivery
      // without re-reading the file.
      return await this.aeordb.putFileStream(destinationPath, source, {
        sizeBytes: size,
        contentType: 'text/plain; charset=utf-8',
      });
    } catch (error) {
      source.destroy();
      throw error;
    }
  }

  // Boot recovery only needs records that require action: live processes that
  // were interrupted by shutdown, or completed processes whose wake was never
  // persisted/dispatched. Loading all 71k+ historical process records and their
  // 1.27GB of stdio at boot dominated startup memory/time on grown workspaces.
  // Returns null when the driver cannot run structured queries so callers fall
  // back to the full listing (small/test/fake stores).
  async listRecoveryRecords() {
    let directPaths = null;
    if (typeof this.aeordb?.listProcessRecoveryPaths === 'function') {
      directPaths = await this.aeordb.listProcessRecoveryPaths(this.rootPath);
      if (Array.isArray(directPaths))
        return await this.readRecordsFromPaths(directPaths);
    }
    if (typeof this.aeordb?.query !== 'function' || typeof this.aeordb?.listDirectory !== 'function')
      return null;

    let sessionPaths = [];
    try {
      let result = await this.aeordb.listDirectory(`${this.rootPath}/sessions`, {
        depth: -1,
        glob: '**/session.json',
        limit: 5000,
        offset: 0,
        includeTotal: false,
      });
      sessionPaths = pathsFromItems(result?.items);
    } catch (error) {
      if (error?.status === 404)
        return [];
      throw error;
    }

    let sessionSegments = [];
    let seenSegments = new Set();
    for (let sessionPath of sessionPaths) {
      let parts = String(sessionPath).split('/');
      let index = parts.lastIndexOf('sessions');
      let segment = index >= 0 ? parts[index + 1] : '';
      if (segment && !seenSegments.has(segment)) {
        seenSegments.add(segment);
        sessionSegments.push(segment);
      }
    }

    let recoveryPaths = new Set();
    let where = {
      or: [
        { field: 'status', op: 'in', value: [ 'running', 'suspended' ] },
        {
          and: [
            { field: 'wakeOnCompletion', op: 'ne', value: null },
            { field: 'wakeFrameID', op: 'eq', value: null },
          ],
        },
      ],
    };

    for (let segment of sessionSegments) {
      let path = `${this.rootPath}/sessions/${segment}/processes`;
      let offset = 0;
      let limit = 500;
      while (true) {
        let result = await this.aeordb.query({
          path,
          pathSuffix: '.json',
          where,
          select: [ 'path' ],
          limit,
          offset,
        });
        let results = Array.isArray(result?.results) ? result.results : [];
        for (let item of results) {
          if (item?.path)
            recoveryPaths.add(item.path);
        }
        let total = Number(result?.total_count) || 0;
        offset += results.length;
        if (results.length < limit || offset >= total)
          break;
      }
    }

    return await this.readRecordsFromPaths([ ...recoveryPaths ]);
  }

  async readRecordsFromPaths(paths) {
    if (!Array.isArray(paths) || paths.length === 0)
      return [];
    let reads = await readJSONFiles(this.aeordb, paths, {
      fallbackOnBatchError: true,
      continueOnError: true,
    });
    let records = [];
    for (let read of reads) {
      if (!read.error && read.value?.processID)
        records.push(read.value);
    }
    return records;
  }

  async listRecords(options = {}) {
    let paths = await this.listRecordPaths(options);
    let reads = await readJSONFiles(this.aeordb, paths, {
      fallbackOnBatchError: true,
      continueOnError: true,
    });
    let records = [];

    for (let read of reads) {
      if (read.error || !read.value?.processID)
        continue;

      records.push(read.value);
    }

    return records;
  }

  async listRecordPaths(options = {}) {
    let result;
    try {
      result = await this.aeordb.listDirectory(`${this.rootPath}/sessions`, {
        depth: -1,
        glob: '**/processes/*.json',
        limit: options.limit,
        offset: options.offset,
      });
    } catch (error) {
      if (error?.status === 404)
        return [];

      throw error;
    }

    return pathsFromItems(result?.items);
  }

  async loadRecord(sessionID, processID) {
    let path = this.recordPath(sessionID, processID);
    if (!path)
      return null;

    try {
      return await this.aeordb.getFile(path);
    } catch (error) {
      if (error?.status === 404)
        return null;

      throw error;
    }
  }

  async readStdio(record) {
    // Prefer the live capture files (they hold the full output up to the crash),
    // then fall back to the durable copies persisted alongside the record.
    let liveStdout = await readTextFile(record?.stdoutPath);
    let liveStderr = await readTextFile(record?.stderrPath);
    let paths = this.stdioPathsFor(record);
    if (!paths)
      return null;

    let durableStdout = await readTextFileFromAeorDB(this.aeordb, paths.stdoutPath);
    let durableStderr = await readTextFileFromAeorDB(this.aeordb, paths.stderrPath);
    if (!liveStdout && !liveStderr && durableStdout == null && durableStderr == null)
      return null;

    return {
      stdout: liveStdout || durableStdout || '',
      stderr: liveStderr || durableStderr || '',
    };
  }

  pathFor(record) {
    return this.recordPath(record?.sessionID, record?.processID);
  }

  recordPath(sessionID, processID) {
    let normalizedSessionID = normalizeOptionalString(sessionID);
    let normalizedProcessID = normalizeOptionalString(processID);
    if (!normalizedSessionID || !normalizedProcessID)
      return null;

    return `${this.sessionRoot(normalizedSessionID)}/processes/${encodeSegment(normalizedProcessID)}.json`;
  }

  stdioPathsFor(record) {
    return this.stdioPaths(record?.sessionID, record?.processID);
  }

  stdioPaths(sessionID, processID) {
    let recordPath = this.recordPath(sessionID, processID);
    if (!recordPath)
      return null;

    let base = recordPath.replace(/\.json$/g, '');
    return {
      stdoutPath: `${base}.stdout.txt`,
      stderrPath: `${base}.stderr.txt`,
    };
  }

  sessionRoot(sessionID) {
    return `${this.rootPath}/sessions/${encodeSegment(sessionID)}`;
  }
}

export function toPersistedRecord(record = {}) {
  let output = {};
  for (let field of PERSISTED_RECORD_FIELDS) {
    if (record[field] !== undefined)
      output[field] = record[field];
  }

  return output;
}

// One chunk in flight while copying stdio to AeorDB; this bounds the memory a
// copy can cost regardless of how large the child's output grew.
//
// Measured: larger chunks let the reader run ahead of the socket and the queued
// chunks show up as growth. Uploading 192 MB vs 48 MB cost +42 MB more memory at
// a 256 KiB chunk and +29 MB at 1 MiB, but only +11 MB at 64 KiB -- i.e. the
// remaining cost tracks this number, not the file.
const STDIO_STREAM_CHUNK_BYTES = 64 * 1024;

async function statSize(filePath) {
  if (!filePath)
    return 0;

  try {
    let stat = await fsp.stat(filePath);
    return stat.isFile() ? stat.size : 0;
  } catch (error) {
    if (error.code === 'ENOENT')
      return 0;

    throw error;
  }
}

async function readTextFile(filePath) {
  if (!filePath)
    return '';

  try {
    return await fsp.readFile(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT')
      return '';

    throw error;
  }
}

async function readTextFileFromAeorDB(aeordb, path) {
  try {
    let value = await aeordb.getFile(path, { expectJSON: false });
    return value == null ? '' : String(value);
  } catch (error) {
    if (error?.status === 404)
      return null;

    throw error;
  }
}

function normalizeRoot(value) {
  let path = normalizeRequiredString(value, 'rootPath').replace(/\/+$/g, '');
  return path.startsWith('/') ? path : `/${path}`;
}

function encodeSegment(value) {
  return encodeURIComponent(String(value));
}

function normalizeRequiredString(value, fieldName) {
  if (typeof value !== 'string' || value.trim() === '')
    throw new TypeError(`${fieldName} must be a non-empty string`);

  return value.trim();
}

function normalizeOptionalString(value) {
  return typeof value === 'string' ? value.trim() : '';
}
