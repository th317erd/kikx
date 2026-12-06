'use strict';

import fsp from 'node:fs/promises';

import { DEFAULT_MAX_CAPTURE_BYTES } from './process-manager-constants.mjs';
import { readFileRange } from './process-manager-reading.mjs';

// The completion echo is a memory hold: capture files are uncapped on disk,
// so hold at most maxCaptureBytes (default DEFAULT_MAX_CAPTURE_BYTES) while
// reporting the TRUE capture size — nothing is silently dropped: the notice
// points at exec-read, which streams the rest by range.
async function buildCompletionResult(record, options = {}) {
  let cap = options.maxCaptureBytes ?? DEFAULT_MAX_CAPTURE_BYTES;
  let capped = Number.isFinite(cap) && cap >= 0;

  let stdout;
  let stdoutBytes;
  let stdoutTruncated = false;
  if (record.durableStdout != null) {
    stdoutBytes = Buffer.byteLength(record.durableStdout);
    stdout = capped && stdoutBytes > cap
      ? Buffer.from(record.durableStdout, 'utf8').subarray(0, cap).toString('utf8')
      : record.durableStdout;
    stdoutTruncated = stdout.length !== stdoutBytes && capped && stdoutBytes > cap;
  } else {
    stdoutBytes = await sizeOf(record.stdoutPath);
    stdout = await readFileRange(record.stdoutPath, {
      start: 0,
      hasEnd: true,
      end: capped ? Math.min(stdoutBytes, cap) : stdoutBytes,
    });
    stdoutTruncated = capped && stdoutBytes > cap;
  }

  let stderr;
  let stderrBytes;
  let stderrTruncated = false;
  if (record.durableStderr != null) {
    stderrBytes = Buffer.byteLength(record.durableStderr);
    stderr = record.durableStderr;
  } else {
    stderrBytes = await sizeOf(record.stderrPath);
    stderr = await readFileRange(record.stderrPath, {
      start: 0,
      hasEnd: true,
      end: capped ? Math.min(stderrBytes, cap) : stderrBytes,
    });
    stderrTruncated = capped && stderrBytes > cap;
  }

  return {
    processID: record.processID,
    agentID: record.agentID || null,
    sessionID: record.sessionID || null,
    frameID: record.frameID || null,
    command: record.command,
    shell: record.shell,
    cwd: record.cwd,
    pid: record.pid,
    status: record.status,
    exitCode: record.exitCode,
    signal: record.signal,
    timedOut: record.timedOut,
    timeoutMs: record.timeoutMs,
    startedAt: record.startedAt,
    completedAt: record.completedAt,
    durationMs: record.durationMs,
    stdout,
    stderr,
    stdoutBytes,
    stderrBytes,
    stdoutTruncated: stdoutTruncated === true ? true : undefined,
    stderrTruncated: stderrTruncated === true ? true : undefined,
    truncationNotice: stdoutTruncated
      ? `Held the first ${cap} bytes of a ${stdoutBytes}-byte capture in this result. `
        + 'The full output is on disk — exec-read it by range '
        + `(for example exec-read {"processID":"${record.processID}","stream":"stdout","start":${cap}}) or exec-grep it; nothing was dropped.`
      : undefined,
    stdioClosedByManager: record.stdioClosedByManager,
    stdioCloseGraceMs: record.stdioCloseGraceMs,
    killRequested: record.killRequested,
    error: record.error || null,
  };
}

async function sizeOf(filePath) {
  if (!filePath)
    return 0;

  try {
    let { size } = await fsp.stat(filePath);
    return size;
  } catch (error) {
    if (error.code === 'ENOENT')
      return 0;

    throw error;
  }
}

function createStartedResult(record) {
  return {
    ...publicRecord(record, { includeInstructions: true }),
    message: [
      `Async exec ID# ${record.processID} is currently running.`,
      record.wakeOnCompletion ? 'You will be woken with the result when it completes; there is no need to poll.' : '',
      `Check status with exec-status {"processID":"${record.processID}"}.`,
      `Read buffered output with exec-read {"processID":"${record.processID}","stream":"combined"}.`,
      `Search buffered output with exec-grep {"processID":"${record.processID}","pattern":"..."}.`,
      'If you have no other actionable work meanwhile, end the turn — waiting is not work.',
    ].filter(Boolean).join(' '),
  };
}

async function createCompletedExecResult(record) {
  let result = await buildCompletionResult(record);
  return {
    ...publicRecord(record, { includeInstructions: true }),
    completedWithinGrace: true,
    message: `Async exec ID# ${record.processID} completed quickly with status ${record.status}.`,
    result,
  };
}

function publicRecord(record, options = {}) {
  let output = {
    processID: record.processID,
    agentID: record.agentID || null,
    sessionID: record.sessionID || null,
    frameID: record.frameID || null,
    command: record.command,
    cwd: record.cwd,
    pid: record.pid,
    status: record.status,
    exitCode: record.exitCode,
    signal: record.signal,
    timedOut: record.timedOut,
    timeoutMs: record.timeoutMs,
    startedAt: record.startedAt,
    updatedAt: record.updatedAt,
    completedAt: record.completedAt,
    durationMs: record.durationMs,
    stdoutBytes: record.stdoutBytes,
    stderrBytes: record.stderrBytes,
    stdioClosedByManager: record.stdioClosedByManager,
    stdioCloseGraceMs: record.stdioCloseGraceMs,
    completionToolOutputID: record.completionToolOutputID,
    completionSizeBytes: record.completionSizeBytes,
    completionLarge: record.completionLarge,
    retrieval: record.completionRetrieval,
    wakeOnCompletion: Boolean(record.wakeOnCompletion),
    wakeFrameID: record.wakeFrameID,
    wakeError: record.wakeError,
    completionStoreError: record.completionStoreError,
  };

  if (options.includeInstructions) {
    output.tools = {
      status: { tool: 'exec-status', arguments: { processID: record.processID } },
      read: { tool: 'exec-read', arguments: { processID: record.processID, stream: 'combined' } },
      grep: { tool: 'exec-grep', arguments: { processID: record.processID, pattern: '<regexp>' } },
      kill: { tool: 'exec-kill', arguments: { processID: record.processID, signal: 'SIGTERM' } },
    };

    if (record.completionToolOutputID) {
      output.tools.outputRead = { tool: 'output-read', arguments: { id: record.completionToolOutputID } };
      output.tools.outputGrep = { tool: 'output-grep', arguments: { id: record.completionToolOutputID, pattern: '<regexp>' } };
    }
  }

  return output;
}

export {
  buildCompletionResult,
  createCompletedExecResult,
  createStartedResult,
  publicRecord,
};
