'use strict';

import { pathsFromItems } from './aeordb-file-utils.mjs';
import {
  normalizePreviewTotal,
} from './frame-store-normalizers.mjs';
import { sortFramePathsByOrder } from './frame-store-ordering.mjs';
import { padOrder } from './frame-store-paths.mjs';

// Keyset cursor page over a session's frame directory. `before` and the
// default newest view use descending basename order; `after` uses an inclusive
// minBasename. Returns null when the driver ignores descending/min/max so the
// caller can fall back to the offset path (fake/legacy drivers).
export async function readCursorFrameWindow(store, {
  interactionsPath,
  listOptions,
  total,
  limit,
  before,
  after,
  startID,
}) {
  if (startID || total <= 0)
    return null;

  if (after == null && before === 0)
    return { paths: [], startOffset: 0 };

  let descending = after == null;
  let minBasename = after != null ? padOrder(after + 1) : null;
  // Mirror the offset path's precedence: an `after` cursor wins over `before`.
  let maxBasename = before != null && after == null ? padOrder(before) : null;
  let request = {
    ...listOptions,
    limit,
    offset: 0,
    ...(after != null ? { minBasename } : { descending: true, includeTotal: false }),
    ...(maxBasename != null ? { maxBasename, descending: true, includeTotal: true } : {}),
  };

  let result;
  try {
    result = await store.aeordb.listDirectory(interactionsPath, request);
  } catch (error) {
    if (error?.status === 404)
      return { paths: [], startOffset: 0 };
    throw error;
  }

  let candidates = pathsFromItems(result?.items).filter((path) => path.includes('/frames/'));
  let pageTotal = after != null || maxBasename != null ? normalizePreviewTotal(result?.total) : null;
  if ((after != null || maxBasename != null) && !Number.isFinite(Number(result?.total)))
    return null;
  if (!isUsableCursorWindow(candidates, { limit, minBasename, maxBasename, descending }))
    return null;

  let paths = sortFramePathsByOrder(candidates);
  let startOffset;
  if (after != null)
    startOffset = Math.max(0, total - pageTotal);
  else if (maxBasename != null)
    startOffset = Math.max(0, pageTotal - paths.length);
  else
    startOffset = Math.max(0, total - paths.length);

  return { paths, startOffset };
}

function pathBasename(path) {
  let text = String(path || '');
  return text.slice(text.lastIndexOf('/') + 1);
}

function isUsableCursorWindow(paths, { limit, minBasename, maxBasename, descending }) {
  if (!Array.isArray(paths) || paths.length > limit)
    return false;
  let previous = null;
  for (let path of paths) {
    let name = pathBasename(path);
    if (minBasename != null && name < minBasename)
      return false;
    if (maxBasename != null && name > maxBasename)
      return false;
    if (previous != null) {
      if (descending && previous < name)
        return false;
      if (!descending && previous > name)
        return false;
    }
    previous = name;
  }
  return true;
}
