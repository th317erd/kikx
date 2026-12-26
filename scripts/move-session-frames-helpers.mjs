'use strict';

import crypto from 'node:crypto';

export function parseFrameIDs(text = '') {
  let trimmed = String(text || '').trim();
  if (!trimmed) return [];
  let parsed = null;
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try { parsed = JSON.parse(trimmed); } catch (_error) {}
  }
  let values;
  if (Array.isArray(parsed)) values = parsed;
  else if (parsed && Array.isArray(parsed.frameIDs)) values = parsed.frameIDs;
  else values = trimmed.split(/[\s,]+/);
  return [ ...new Set(values.map((value) => String(value || '').trim()).filter(Boolean)) ];
}

export function filterCommitForMovedFrames(commit, movedIDs = new Set()) {
  if (!commit || typeof commit !== 'object') return null;
  let changes = Array.isArray(commit.changes) ? commit.changes : [];
  let frameIDs = Array.isArray(commit.frameIDs) ? commit.frameIDs : [];
  let nextChanges = changes.filter((change) => !movedIDs.has(change?.frameID));
  let nextFrameIDs = frameIDs.filter((id) => !movedIDs.has(id));
  if (nextChanges.length === changes.length && nextFrameIDs.length === frameIDs.length)
    return commit;
  if (nextChanges.length === 0 && nextFrameIDs.length === 0)
    return null;
  return { ...commit, changes: nextChanges, frameIDs: nextFrameIDs };
}

export function buildMigrationCommit({ order, parentOrder, frameIDs, timestamp, uuid = crypto.randomUUID() } = {}) {
  let stamp = String(timestamp);
  return {
    id: uuid,
    order,
    parentOrder: parentOrder ?? null,
    timestamp,
    clock: `${stamp}-000000-${crypto.randomUUID()}`,
    createdAt: timestamp,
    createdClock: `${stamp}-000000-${crypto.randomUUID()}`,
    authorType: 'system',
    authorID: 'internal:session-migration',
    silent: false,
    changes: frameIDs.map((frameID) => ({ frameID, operation: 'create' })),
    frameIDs: [ ...frameIDs ],
  };
}

export function moveFrameBody(bodyText, targetSessionID, commitOrder = null) {
  let frame = JSON.parse(bodyText);
  frame.sessionID = targetSessionID;
  if (typeof commitOrder === 'number')
    frame.commitOrder = commitOrder;
  return JSON.stringify(frame);
}

export function frameIDFromPath(path) {
  let name = String(path || '').split('/').pop() || '';
  if (!name.endsWith('.json')) return '';
  let stem = name.slice(0, -5);
  // Frame filenames are <paddedOrder>-<encodedType>-<encodedID>.json. IDs can
  // be plain UUIDs, UUIDs with a :done suffix, or user-message-<uuid> retry IDs.
  let match = /^\d+-([A-Za-z0-9_]+)-(.*)$/.exec(stem);
  if (!match) return '';
  try {
    return decodeURIComponent(match[2]);
  } catch (_error) {
    return match[2];
  }
}

export function chunks(values, size) {
  let out = [];
  for (let index = 0; index < values.length; index += size)
    out.push(values.slice(index, index + size));
  return out;
}
