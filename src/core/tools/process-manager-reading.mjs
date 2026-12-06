'use strict';

import fsp from 'node:fs/promises';

import { normalizeRegexFlags } from './process-manager-normalizers.mjs';

async function readWholeFile(filePath) {
  try {
    return await fsp.readFile(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT')
      return '';

    throw error;
  }
}

// Bound the read to the REQUESTED window, never the file: capture files under
// DEFAULT_TEMP_ROOT are uncapped on disk (a noisy command can leave multi-GB
// stdout.txt), so materialising one to slice 128 KB out of it is the memory
// balloon this whole module exists to prevent. A missing file reads as ''.
async function readFileRange(filePath, range) {
  if (!filePath)
    return '';

  let handle;
  try {
    handle = await fsp.open(filePath, 'r');
  } catch (error) {
    if (error.code === 'ENOENT')
      return '';

    throw error;
  }
  try {
    let { size } = await handle.stat();
    let start = Math.min(Math.max(0, range.start | 0), size);
    let end = range.hasEnd ? Math.min(range.end, size) : size;
    if (range.maxBytes != null)
      end = Math.min(end, start + range.maxBytes);
    if (end <= start)
      return '';

    return await readHandleWindow(handle, start, end - start);
  } finally {
    await handle.close().catch(() => {});
  }
}

// Read exactly [start, start+length) — looping only because a single read may
// return fewer bytes, and stopping at EOF. The buffer IS the window size.
async function readHandleWindow(handle, start, length) {
  let buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    let { bytesRead } = await handle.read(buffer, filled, length - filled, start + filled);
    if (bytesRead <= 0)
      break;

    filled += bytesRead;
  }
  return buffer.subarray(0, filled).toString('utf8');
}

async function statSize(filePath) {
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

async function readStreamRange(record, stream, range) {
  let durable = record?.[`durable${stream === 'stdout' ? 'Stdout' : 'Stderr'}`];
  if (durable != null)
    return sliceTextByByteRange(durable, range);

  return await readFileRange(record?.[`${stream}Path`], range);
}

const COMBINED_SEPARATOR = '\n--- stderr ---\n';

// The combined view is byte-addressed over stdout + separator + stderr. Map
// the requested window onto the per-file ranges by STAT (sizes are real even
// for sparse files) and read only those windows — a 64-byte head of a 512 MB
// capture must never touch the other 512 MB - 64 bytes.
async function readCombined(record, range) {
  let stdout = record?.durableStdout;
  let stderr = record?.durableStderr;
  if (stdout != null || stderr != null) {
    stdout = stdout != null ? stdout : await readWholeFile(record?.stdoutPath);
    stderr = stderr != null ? stderr : await readWholeFile(record?.stderrPath);
    let combined = stderr ? `${stdout}${COMBINED_SEPARATOR}${stderr}` : stdout;
    return sliceTextByByteRange(combined, range);
  }

  let stdoutPath = record?.stdoutPath;
  let stderrPath = record?.stderrPath;
  let stdoutSize = await statSize(stdoutPath);
  let stderrSize = await statSize(stderrPath);
  let separator = stderrSize > 0 ? COMBINED_SEPARATOR : '';
  let separatorStart = stdoutSize;
  let stderrStart = separatorStart + separator.length;
  let total = stderrStart + stderrSize;

  let start = Math.min(Math.max(0, range.start | 0), total);
  let end = range.hasEnd ? Math.min(range.end, total) : total;
  if (range.maxBytes != null)
    end = Math.min(end, start + range.maxBytes);
  if (end <= start)
    return '';

  let pieces = [];
  // stdout segment [0, stdoutSize)
  if (start < separatorStart) {
    let pieceEnd = Math.min(end, separatorStart);
    pieces.push(await readFileRange(stdoutPath, { start, hasEnd: true, end: pieceEnd }));
  }
  // separator segment
  if (start < stderrStart && end > separatorStart)
    pieces.push(separator.slice(Math.max(0, start - separatorStart), end - separatorStart));
  // stderr segment [stderrStart, total)
  if (end > stderrStart) {
    let pieceStart = Math.max(start - stderrStart, 0);
    pieces.push(await readFileRange(stderrPath, { start: pieceStart, hasEnd: true, end: end - stderrStart }));
  }

  return pieces.join('');
}

function sliceTextByByteRange(content, range) {
  let buffer = Buffer.from(String(content ?? ''), 'utf8');
  let start = Math.min(range.start, buffer.length);
  let end = range.hasEnd ? Math.min(range.end, buffer.length) : buffer.length;
  if (range.maxBytes != null)
    end = Math.min(end, start + range.maxBytes);

  return buffer.subarray(start, end).toString('utf8');
}

function grepText(content, pattern, flags, maxMatches) {
  let regex = new RegExp(pattern, normalizeRegexFlags(flags));
  let matches = [];
  let byteOffset = 0;
  let lines = String(content ?? '').split(/\n/g);

  for (let index = 0; index < lines.length; index++) {
    let line = lines[index];
    regex.lastIndex = 0;
    let match = regex.exec(line);
    if (match) {
      matches.push({
        lineNumber: index + 1,
        byteOffset,
        match: match[0],
        line,
      });
      if (matches.length >= maxMatches)
        break;
    }
    byteOffset += Buffer.byteLength(line) + 1;
  }

  return matches;
}

export {
  grepText,
  readCombined,
  readFileRange,
  readStreamRange,
  readWholeFile,
  sliceTextByByteRange,
};
