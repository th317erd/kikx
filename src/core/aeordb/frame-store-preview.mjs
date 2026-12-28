'use strict';

import { pathsFromItems, readJSONFiles } from './aeordb-file-utils.mjs';
import { FrameStoreScheduledBase } from './frame-store-scheduled.mjs';
import {
  DEFAULT_FRAME_LIST_LIMIT,
  DIRECTORY_PAGE_LIMIT,
  MAX_FRAME_LIST_LIMIT,
  MAX_PREVIEW_RAW_FRAMES,
  PREVIEW_RAW_EXPANSION,
} from './frame-store-constants.mjs';
import {
  isPreviewVisibleFrame,
  normalizeLargeLimit,
  normalizeOptionalOrder,
  normalizePreviewCount,
  normalizePreviewTotal,
  normalizeSessionIDs,
} from './frame-store-normalizers.mjs';
import { frameOrderFromPath, sortFramePathsByOrder } from './frame-store-ordering.mjs';
import { createFrameLoadError } from './frame-store-errors.mjs';
import { windowFiltersAreDefault } from '../../shared/frame-window-filters.mjs';
import { countSessionFrames, listFilteredFrameWindow } from './frame-store-window-scan.mjs';
import { encodeSegment, padOrder } from './frame-store-paths.mjs';
import { projectFrameMessages } from '../../shared/frame-manager/frame-manager.mjs';
import { readCursorFrameWindow } from './frame-store-cursor-window.mjs';

export class FrameStorePreviewBase extends FrameStoreScheduledBase {
  async listSessionPreviews(sessionIDs, options = {}) {
    let ids = normalizeSessionIDs(sessionIDs, options.maxSessions);
    if (ids.length === 0)
      return [];

    let previewCount = normalizePreviewCount(options.previewCount);
    let maxRawLimit = Math.min(MAX_PREVIEW_RAW_FRAMES, previewCount * PREVIEW_RAW_EXPANSION);
    let sessions = await this.loadSessionManifests(ids);
    let previews = new Array(ids.length);

    // Each session preview is an independent tail read. A small worker pool
    // overlaps the database latency without opening one query per session at
    // once. Order is preserved by assigning results back to the source index.
    let cursor = 0;
    let workers = Array.from({ length: Math.min(4, ids.length) }, async () => {
      while (cursor < ids.length) {
        let index = cursor++;
        let sessionID = ids[index];
        let session = sessions.get(sessionID) || null;

        if (!session) {
          previews[index] = {
            sessionID,
            session: null,
            heads: [],
            truncated: false,
            error: 'session not found',
          };
          continue;
        }

        let entry = {
          sessionID,
          session,
          heads: [],
          truncated: false,
          error: null,
        };

        try {
          let tail = await this.loadSessionPreviewHeads(sessionID, { maxRawLimit, previewCount });
          entry.heads = tail.heads;
          entry.truncated = tail.truncated;
        } catch (error) {
          entry.error = error?.message || 'preview unavailable';
        }

        previews[index] = entry;
      }
    });
    await Promise.all(workers);
    return previews;
  }

  async listFrameWindow(sessionID, options = {}) {
    if (!sessionID)
      throw new TypeError('listFrameWindow() requires sessionID');

    // A filtered window is a different question from a raw window: matches are
    // not contiguous, so a fixed slice of raw rows can come back empty while
    // thousands of matches sit just below it. Answer it with the bounded match
    // scan instead, so paging walks matches and `hasMore` stays truthful. The
    // default view never enters this branch, so its cost is unchanged.
    if (!windowFiltersAreDefault(options.filters, options.query)) {
      return await listFilteredFrameWindow(this, sessionID, options, {
        interactionsPath: `${this.rootPath}/sessions/${encodeSegment(sessionID)}/interactions`,
        // Deliberately NOT `isPreviewVisibleFrame`: the filter predicate has
        // already decided visibility, and re-applying the default gate here
        // would drop exactly the soft-deleted frames the user asked to see.
        project: (frames) => projectFrameMessages(frames).map(projectClientFrameForWindow),
      });
    }

    let limit = normalizeLargeLimit(options.limit, DEFAULT_FRAME_LIST_LIMIT);
    let before = normalizeOptionalOrder(options.before);
    let after = normalizeOptionalOrder(options.after);
    let startID = typeof options.start === 'string' ? options.start.trim() : '';
    let frameTypes = Array.isArray(options.frameTypes)
      ? new Set(options.frameTypes.filter((type) => typeof type === 'string' && type.trim() !== ''))
      : null;
    let interactionsPath = `${this.rootPath}/sessions/${encodeSegment(sessionID)}/interactions`;
    // Push a single-type filter into the directory range scan. Draft lookups are
    // the hot case: without this they list every frame path in a large session
    // just to discard all but a few UserDraft entries.
    let frameTypeGlob = frameTypes?.size === 1 && !startID
      ? `**/frames/*-${encodeSegment([ ...frameTypes ][0])}-*.json`
      : '';
    let listOptions = { depth: -1, glob: frameTypeGlob || '**/frames/*.json' };
    let probe;

    try {
      probe = await this.aeordb.listDirectory(interactionsPath, {
        ...listOptions,
        limit: 1,
        offset: 0,
      });
    } catch (error) {
      if (error?.status === 404)
        return emptyFrameWindow();

      throw error;
    }

    // The window must anchor to the true tail of the session. Scanning with the
    // default limit would silently stop after the first page, so the newest frames
    // (everything after the cap) would be unreachable in large sessions. Use the
    // directory total to seek the tail, and binary-search the `before` boundary.
    let total = normalizePreviewTotal(probe?.total);
    let windowPaths;
    let startOffset;
    let cursorWindow = null;

    if (total > 0) {
      // Cursor/newest pages are keyset reads on the frame basename order:
      // descending for the tail and `before`, inclusive minBasename for
      // `after`. This avoids loading every frame path to find an offset and
      // avoids an OFFSET scan on 100k-frame sessions. Older/fake drivers that
      // ignore descending/min/max fail validation and take the offset path.
      cursorWindow = await readCursorFrameWindow(this, {
        interactionsPath,
        listOptions,
        total,
        limit,
        before,
        after,
        startID,
      });
    }

    if (cursorWindow) {
      windowPaths = cursorWindow.paths;
      startOffset = cursorWindow.startOffset;
    } else if (total > 0) {
      let startByID = startID
        ? await this.findFrameOffsetByID(interactionsPath, startID, total)
        : null;

      if (startByID != null && startByID < 0)
        return { ...emptyFrameWindow(), total, startFound: false };

      let endOffset;
      if (startByID != null) {
        startOffset = startByID;
        endOffset = Math.min(total, startOffset + limit);
      } else if (after != null) {
        startOffset = await this.findFrameOffsetAtOrAfter(interactionsPath, after + 1, total);
        endOffset = Math.min(total, startOffset + limit);
      } else {
        endOffset = before == null
          ? total
          : await this.findFrameOffsetAtOrAfter(interactionsPath, before, total);
        startOffset = Math.max(0, endOffset - limit);
      }

      windowPaths = await this.listDirectoryPaths(interactionsPath, {
        ...listOptions,
        limit: endOffset - startOffset,
        offset: startOffset,
      });
    } else {
      // No pagination metadata: fall back to a full (uncapped) scan.
      let allPaths = await this.listDirectoryPaths(interactionsPath, { ...listOptions, limit: MAX_FRAME_LIST_LIMIT });
      let allSorted = sortFramePathsByOrder(allPaths.filter((path) => path.includes('/frames/')));
      total = allSorted.length;
      let endOffset = before == null ? total : findOrderBoundary(allSorted, before);
      startOffset = Math.max(0, endOffset - limit);
      windowPaths = allSorted.slice(startOffset, endOffset);
    }

    windowPaths = sortFramePathsByOrder(windowPaths.filter((path) => path.includes('/frames/')));

    if (total === 0 || windowPaths.length === 0)
      return { ...emptyFrameWindow(), total };

    let readPaths = frameTypes
      ? windowPaths.filter((path) => [ ...frameTypes ].some((type) => path.includes(`-${type}-`)))
      : windowPaths;

    let frames = [];
    let reads = await readJSONFiles(this.aeordb, readPaths, {
      fallbackOnBatchError: true,
      continueOnError: true,
    });
    for (let read of reads) {
      if (read.error) {
        // Never silently drop a frame: surface it as a visible load-error so the
        // projected stream stays truthful about what could not be read.
        frames.push(createFrameLoadError(sessionID, read.path, read.error));
        continue;
      }

      let frame = read.value;
      if (frame?.id && frame.type)
        frames.push(frame);
    }

    let outputFrames = options.raw === true
      ? frames
      : projectFrameMessages(frames).filter(isPreviewVisibleFrame).map(projectClientFrameForWindow);

    let pagedFromCursor = Boolean(startID) || after != null;
    return {
      frames: outputFrames,
      total,
      startOffset,
      hasMore: startOffset > 0,
      ...(pagedFromCursor ? { hasMoreNewer: startOffset + (windowPaths.length || 0) < total } : {}),
      ...(startID ? { startFound: true } : {}),
      oldestOrder: frameOrderFromPath(windowPaths[0]),
      newestOrder: frameOrderFromPath(windowPaths[windowPaths.length - 1]),
    };
  }

  // Whole-session page index for the lazy thread scrollview. Pages are raw
  // frame ranges counted from the oldest frame, so appending new frames grows
  // the page count without changing existing page tokens. Bodies are read only
  // by listFramePage(); this method is path/total work only.
  async listFramePageIndex(sessionID, options = {}) {
    if (!sessionID)
      throw new TypeError('listFramePageIndex() requires sessionID');

    let pageSize = normalizeLargeLimit(options.pageSize, 120);
    let interactionsPath = `${this.rootPath}/sessions/${encodeSegment(sessionID)}/interactions`;
    let probe;
    try {
      probe = await this.aeordb.listDirectory(interactionsPath, {
        depth: -1,
        glob: '**/frames/*.json',
        limit: 1,
        offset: 0,
      });
    } catch (error) {
      if (error?.status === 404)
        return { pageSize, totalRawFrames: 0, totalPages: 0, oldestOrder: null, newestOrder: null };
      throw error;
    }

    let totalRawFrames = normalizePreviewTotal(probe?.total);
    return {
      pageSize,
      totalRawFrames,
      totalPages: totalRawFrames > 0 ? Math.ceil(totalRawFrames / pageSize) : 0,
      oldestOrder: null,
      newestOrder: null,
    };
  }

  async listFramePage(sessionID, options = {}) {
    if (!sessionID)
      throw new TypeError('listFramePage() requires sessionID');

    let pageSize = normalizeLargeLimit(options.pageSize, 120);
    let pageIndex = Math.max(0, Math.trunc(Number(options.pageIndex) || 0));
    let index = await this.listFramePageIndex(sessionID, { pageSize });
    if (index.totalPages === 0)
      return { ...index, pageIndex, frames: [], hasMoreBefore: false, hasMoreAfter: false, oldestOrder: null, newestOrder: null };
    if (pageIndex >= index.totalPages)
      throw Object.assign(new Error('frame page is out of range'), { status: 404 });

    let interactionsPath = `${this.rootPath}/sessions/${encodeSegment(sessionID)}/interactions`;
    let paths = await this.listDirectoryPaths(interactionsPath, {
      depth: -1,
      glob: '**/frames/*.json',
      limit: pageSize,
      offset: pageIndex * pageSize,
    });
    paths = sortFramePathsByOrder(paths.filter((path) => path.includes('/frames/')));
    if (paths.length === 0)
      return { ...index, pageIndex, frames: [], hasMoreBefore: pageIndex > 0, hasMoreAfter: pageIndex + 1 < index.totalPages };
    let frames = [];
    let reads = await readJSONFiles(this.aeordb, paths, {
      fallbackOnBatchError: true,
      continueOnError: true,
    });
    for (let read of reads) {
      if (read.error) {
        frames.push(createFrameLoadError(sessionID, read.path, read.error));
        continue;
      }
      if (read.value?.id && read.value.type)
        frames.push(read.value);
    }

    return {
      ...index,
      pageIndex,
      frames,
      startOffset: pageIndex * pageSize,
      endOffset: pageIndex * pageSize + paths.length,
      hasMoreBefore: pageIndex > 0,
      hasMoreAfter: pageIndex + 1 < index.totalPages,
      oldestOrder: frameOrderFromPath(paths[0]),
      newestOrder: frameOrderFromPath(paths[paths.length - 1]),
    };
  }

  // Per-row counts for the whole session, derived from frame paths only.
  //
  // Counting the loaded page instead is what made the popup report a page-sized
  // Agent number beside zeros for kinds that happened to fall outside it. See
  // `countFilterMatches` for why the count ignores the current selection and
  // why Soft-deleted comes back `null` (it is a body field).
  async countSessionFrames(sessionID) {
    if (typeof sessionID !== 'string' || sessionID.trim() === '')
      throw new TypeError('countSessionFrames() requires sessionID');

    let interactionsPath = `${this.rootPath}/sessions/${encodeSegment(sessionID)}/interactions`;
    return await countSessionFrames(this, {
      interactionsPath,
      listOptions: { depth: -1, glob: '**/frames/*.json' },
    });
  }

  // Find a frame by its stable id in the raw directory. Frame paths end with
  // `-<encoded id>.json`; scan names only (never frame bodies) in bounded pages.
  async findFrameOffsetByID(interactionsPath, frameID, total) {
    let suffix = `-${encodeSegment(frameID)}.json`;

    // The frame id is in the filename. Ask the directory provider for that one
    // path instead of walking every frame in 500-path pages; a 24k-frame session
    // used to spend ~7 seconds locating a deep-linked message this way.
    let direct = await this.listDirectoryPaths(interactionsPath, {
      depth: -1,
      glob: `**/frames/*${suffix}`,
      limit: 1,
      offset: 0,
    });
    if (direct.length > 0 && String(direct[0]).endsWith(suffix)) {
      // One full ordered path read is cheaper than a binary search here: the
      // PostgreSQL directory query applies pagination in JS, so each binary
      // probe would fetch and sort the whole session again.
      let all = await this.aeordb.listDirectory(interactionsPath, {
        depth: -1,
        glob: '**/frames/*.json',
        limit: total,
        offset: 0,
      });
      let paths = pathsFromItems(all?.items);
      let offset = paths.indexOf(direct[0]);
      if (offset >= 0)
        return offset;
    }

    let cursor = 0;

    while (cursor < total) {
      let paths = await this.listDirectoryPaths(interactionsPath, {
        depth: -1,
        glob: '**/frames/*.json',
        limit: DIRECTORY_PAGE_LIMIT,
        offset: cursor,
      });
      if (paths.length === 0)
        return -1;

      for (let index = 0; index < paths.length; index++) {
        if (String(paths[index]).endsWith(suffix))
          return cursor + index;
      }

      if (paths.length < DIRECTORY_PAGE_LIMIT)
        return -1;
      cursor += paths.length;
    }

    return -1;
  }

  // First directory offset whose frame order is >= `before`. The directory lists
  // frame paths in ascending basename (zero-padded order) order, so a binary search
  // finds the boundary with O(log total) one-entry probes instead of a full scan.
  async findFrameOffsetAtOrAfter(interactionsPath, before, total) {
    // PostgreSQL's directory pagination is applied after the query, so a
    // binary search over offsets would refetch the whole session on every
    // probe. Read the ordered path list once and search locally instead.
    let all = await this.aeordb.listDirectory(interactionsPath, {
      depth: -1,
      glob: '**/frames/*.json',
      limit: total,
      offset: 0,
    });
    let paths = pathsFromItems(all?.items);
    let low = 0;
    let high = paths.length;

    while (low < high) {
      let mid = Math.floor((low + high) / 2);
      let order = frameOrderFromPath(paths[mid]);
      if (order >= before)
        high = mid;
      else
        low = mid + 1;
    }

    return low;
  }

  async loadSessionPreviewHeads(sessionID, { maxRawLimit, previewCount }) {
    let interactionsPath = `${this.rootPath}/sessions/${encodeSegment(sessionID)}/interactions`;
    let baseOptions = { depth: -1, glob: '**/frames/*.json', limit: 1, offset: 0 };
    let probe = await this.aeordb.listDirectory(interactionsPath, baseOptions);
    let total = normalizePreviewTotal(probe?.total);

    if (total <= 0)
      return { heads: [], truncated: false };

    // Start with a small tail and expand only when hidden/tool frames did not
    // project to enough visible heads. Most sessions stop after 2x previewCount
    // instead of always reading the 8x worst-case window.
    let rawLimit = Math.min(maxRawLimit, Math.max(previewCount, previewCount * 2));
    let allHeads = [];
    let offset = 0;

    while (true) {
      offset = Math.max(0, total - rawLimit);
      let fastTail = await readCursorFrameWindow(this, {
        interactionsPath,
        listOptions: { depth: -1, glob: '**/frames/*.json' },
        total,
        limit: rawLimit,
        before: null,
        after: null,
        startID: null,
      });
      let tailPaths;
      if (fastTail) {
        tailPaths = fastTail.paths;
      } else {
        tailPaths = await this.listDirectoryPaths(interactionsPath, {
          depth: -1,
          glob: '**/frames/*.json',
          limit: rawLimit,
          offset,
        });
        tailPaths = tailPaths.filter((path) => path.includes('/frames/'));
      }
      let sortedPaths = sortFramePathsByOrder(tailPaths);

      let reads = await readJSONFiles(this.aeordb, sortedPaths, {
        fallbackOnBatchError: true,
        continueOnError: true,
      });
      let frames = [];
      for (let read of reads) {
        if (read.error) {
          // Never silently drop a frame: surface it as a visible load-error so the
          // projected stream stays truthful about what could not be read.
          frames.push(createFrameLoadError(sessionID, read.path, read.error));
          continue;
        }

        let frame = read.value;
        if (frame?.id && frame.type)
          frames.push(frame);
      }

      allHeads = projectFrameMessages(frames).filter(isPreviewVisibleFrame);
      if (allHeads.length >= previewCount || offset === 0 || rawLimit >= maxRawLimit)
        break;

      rawLimit = Math.min(maxRawLimit, rawLimit * 2);
    }

    let truncated = allHeads.length > previewCount || offset > 0;
    return {
      heads: allHeads.slice(-previewCount).map(projectClientFrameForWindow),
      truncated,
    };
  }
}

function emptyFrameWindow() {
  return {
    frames: [],
    total: 0,
    hasMore: false,
    oldestOrder: null,
    newestOrder: null,
  };
}

// First index in a frame-path array whose order is >= `before` (paths are sorted
// ascending by zero-padded order). Returns the array length when none match.
function findOrderBoundary(sortedPaths, before) {
  let index = sortedPaths.findIndex((path) => frameOrderFromPath(path) >= before);
  return index === -1 ? sortedPaths.length : index;
}

// The HTTP frame window is display state, not model memory. Completed thinking
// traces, per-response tool result copies, compaction frame-id lists, and stored
// output previews are all large and either unused by the client or fetched
// lazily when a tool card is expanded. Keep them in raw windows (model/context
// callers) and in SSE frames; only trim the projected client window.
export function projectClientFrameForWindow(frame) {
  let content = frame?.content;
  if (!content || typeof content !== 'object' || Array.isArray(content))
    return frame;

  // `contentText` is a persisted search projection, not client display data.
  // Frame pages used to send it in addition to `content`, doubling the largest
  // pages; the browser never reads it.
  let result = frame;
  if ('contentText' in frame) {
    result = { ...frame };
    delete result.contentText;
  }

  let next = { ...content };
  let changed = false;

  if (frame.type === 'AgentMessage' && content.status !== 'streaming') {
    if ('thinking' in next) {
      delete next.thinking;
      changed = true;
    }
    if ('toolResults' in next) {
      delete next.toolResults;
      changed = true;
    }
  }

  if (frame.type === 'CompactionFrame' && Array.isArray(next.frameIDs)) {
    delete next.frameIDs;
    changed = true;
  }

  if (next.toolOutputID && typeof next.preview === 'string') {
    delete next.preview;
    changed = true;
  }

  return changed ? { ...result, content: next } : result;
}
