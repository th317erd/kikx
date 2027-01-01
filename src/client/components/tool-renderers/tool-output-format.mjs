'use strict';

// P2-B: pure tool-output formatting helpers extracted from tool-use-base.mjs to
// keep that renderer under the 800-line hard cap. Kept separate from the async
// content-prep client so synchronous formatting remains usable as fallback.

export function parseToolOutput(output = {}) {
  if (output.format !== 'json')
    return output.content || '';

  try {
    return JSON.parse(output.content || 'null');
  } catch (_error) {
    return output.content || '';
  }
}

export function formatJSON(value) {
  try {
    return JSON.stringify(value ?? {}, null, 2);
  } catch (_error) {
    return String(value);
  }
}

export function formatBytes(value) {
  let bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes <= 0)
    return '';

  if (bytes < 1024)
    return `${Math.trunc(bytes)} B`;

  let units = [ 'KB', 'MB', 'GB' ];
  let current = bytes;
  let unit = 'B';
  for (let candidate of units) {
    current /= 1024;
    unit = candidate;
    if (current < 1024)
      break;
  }

  return `${current.toFixed(current < 10 ? 1 : 0)} ${unit}`;
}
