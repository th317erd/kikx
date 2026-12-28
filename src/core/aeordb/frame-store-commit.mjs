'use strict';

import { pathsFromItems, readJSONFiles } from './aeordb-file-utils.mjs';
import { FrameStoreSessionBase } from './frame-store-base.mjs';
import { DEFAULT_FRAME_LIST_LIMIT, DIRECTORY_PAGE_LIMIT } from './frame-store-constants.mjs';
import { createFrameLoadError } from './frame-store-errors.mjs';
import { normalizeLargeLimit, normalizeOffset, uniqueStrings } from './frame-store-normalizers.mjs';
import { compareCommitOrder, compareFrameOrder, frameOrderFromPath, orderFramesByCommits, sortFramePathsByOrder } from './frame-store-ordering.mjs';
import { encodeSegment, padOrder } from './frame-store-paths.mjs';
import { serializeCommit, serializeFrame } from './frame-store-serialization.mjs';
import { stripFrameMemoryPayload } from '../frames/frame-memory.mjs';

export class FrameStoreCommitBase extends FrameStoreSessionBase {
  async listFrames(sessionID, options = {}) {
    if (!sessionID)
      throw new TypeError('listFrames() requires sessionID');

    let limit = normalizeLargeLimit(options.limit, DEFAULT_FRAME_LIST_LIMIT);
    let offset = normalizeOffset(options.offset);
    if (options.latest === true)
      return await this.listLatestFrames(sessionID, { limit });

    // Frames live under interaction directories as `**/frames/*.json`. The
    // older `**/*.json` glob also admitted .aeordb-config JSON and missed the
    // partial frame-order index predicate; frames are filtered below anyway, so
    // ask for the exact frame glob up front.
    let paths = await this.listDirectoryPaths(`${this.rootPath}/sessions/${encodeSegment(sessionID)}/interactions`, {
      depth: -1,
      glob: '**/frames/*.json',
      limit,
      offset,
    });
    let framePaths = paths.filter((path) => path.includes('/frames/'));
    let frames = [];
    let reads = await readJSONFiles(this.aeordb, framePaths, {
      fallbackOnBatchError: true,
      continueOnError: true,
    });

    for (let read of reads) {
      if (read.error) {
        frames.push(createFrameLoadError(sessionID, read.path, read.error));
        continue;
      }

      let frame = read.value;
      if (frame?.id && frame.type)
        frames.push(frame);
    }

    let commits = await this.listCommits(sessionID, { limit, offset });
    if (commits.length === 0)
      return frames.sort(compareFrameOrder);

    return orderFramesByCommits(sessionID, frames, commits);
  }

  // Hydrate a live runtime from the newest frame window, not the oldest. The
  // default directory order is ascending; using it for `ensureSessionEntry()`
  // leaves the runtime's frame-order watermark below the durable tail, so new
  // frames and compaction boundaries receive stale orders and disappear from
  // the newest client window after a reload. Paging APIs keep the legacy
  // offset semantics and use the normal listFrames() path above.
  async listLatestFrames(sessionID, options = {}) {
    let limit = normalizeLargeLimit(options.limit, DEFAULT_FRAME_LIST_LIMIT);
    let interactionsPath = `${this.rootPath}/sessions/${encodeSegment(sessionID)}/interactions`;
    let listOptions = { depth: -1, glob: '**/frames/*.json' };
    let paths = null;
    let descendingSupported = false;

    // New drivers support descending order directly. Old/legacy/fake drivers
    // ignore the option; detect an ascending answer and fall back to the probe
    // path so hydration still gets the newest window there.
    try {
      let result = await this.aeordb.listDirectory(interactionsPath, {
        ...listOptions,
        limit,
        offset: 0,
        descending: true,
        includeTotal: false,
      });
      let candidatePaths = pathsFromItems(result?.items).filter((path) => path.includes('/frames/'));
      descendingSupported = isDescendingFramePathList(candidatePaths);
      if (descendingSupported)
        paths = candidatePaths;
    } catch (error) {
      if (error?.status !== 404)
        throw error;
      return [];
    }

    if (!descendingSupported) {
      try {
        let probe = await this.aeordb.listDirectory(interactionsPath, {
          ...listOptions,
          limit: 1,
          offset: 0,
        });
        let total = Number(probe?.total);
        if (Number.isFinite(total) && total > 0) {
          let offset = Math.max(0, Math.trunc(total) - limit);
          paths = await this.listDirectoryPaths(interactionsPath, {
            ...listOptions,
            limit,
            offset,
          });
        }
      } catch (error) {
        if (error?.status !== 404)
          throw error;
        return [];
      }

      if (!paths) {
        paths = await this.listDirectoryPaths(interactionsPath, {
          ...listOptions,
          limit: 5000,
        });
        paths = sortFramePathsByOrder(paths).slice(-limit);
      }
    }

    paths = sortFramePathsByOrder(paths.filter((path) => path.includes('/frames/')));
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

      let frame = read.value;
      if (frame?.id && frame.type)
        frames.push(frame);
    }

    return frames.sort(compareFrameOrder);
  }

  // Runtime hydration memory contract: retain ONLY the latest boundary
  // compaction frame plus the frames that follow it, never up to 5,000 frames
  // of compacted history. Sessions with no compaction boundary fall back to the
  // bounded newest-window behavior (so old/small sessions still hydrate).
  async listRuntimeFrames(sessionID, options = {}) {
    let limit = normalizeLargeLimit(options.limit, DEFAULT_FRAME_LIST_LIMIT);
    let interactionsPath = `${this.rootPath}/sessions/${encodeSegment(sessionID)}/interactions`;
    let boundary = await this.findLatestBoundaryCompactionFrame(interactionsPath);

    if (!boundary?.frame) {
      let frames = await this.listLatestFrames(sessionID, { limit });
      return {
        frames: frames.map((frame) => stripFrameMemoryPayload(frame)),
        bounded: frames.length >= limit,
        boundaryFrameID: null,
      };
    }

    let boundaryFrame = boundary.frame;
    let boundaryOrder = normalizeBoundaryOrder(boundaryFrame);
    let minBasename = padOrder(Math.max(0, boundaryOrder + 1));
    let paths = [];
    try {
      let result = await this.aeordb.listDirectory(interactionsPath, {
        depth: -1,
        glob: '**/frames/*.json',
        minBasename,
        offset: 0,
        includeTotal: false,
      });
      paths = pathsFromItems(result?.items).filter((path) => path.includes('/frames/'));
    } catch (error) {
      if (error?.status !== 404)
        throw error;
    }

    if (!paths.includes(boundary.path))
      paths.push(boundary.path);
    paths = sortFramePathsByOrder(uniqueStrings(paths));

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
      let frame = read.value;
      if (!frame?.id || !frame.type)
        continue;
      if (frame.id !== boundaryFrame.id && Number(frame.order || 0) <= boundaryOrder)
        continue;
      frames.push(frame);
    }

    return {
      frames: frames.sort(compareFrameOrder).map((frame) => stripFrameMemoryPayload(frame)),
      bounded: true,
      boundaryFrameID: boundaryFrame.id,
    };
  }

  async findLatestBoundaryCompactionFrame(interactionsPath) {
    let paths = [];
    try {
      // Newest first: a long-lived session can accumulate thousands of
      // compactions, and the ascending first page would otherwise inspect the
      // OLDEST 5000 and pick a stale boundary, hydrating huge compacted history.
      let result = await this.aeordb.listDirectory(interactionsPath, {
        depth: -1,
        glob: '**/frames/*-CompactionFrame-*.json',
        descending: true,
        limit: 5000,
        offset: 0,
        includeTotal: false,
      });
      paths = pathsFromItems(result?.items)
        .filter((path) => path.includes('/frames/') && path.includes('-CompactionFrame-'));
    } catch (error) {
      if (error?.status === 404)
        return null;
      throw error;
    }

    if (paths.length === 0)
      return null;
    let newestFirst = sortFramePathsByOrder(paths).reverse();
    for (let path of newestFirst) {
      let reads = await readJSONFiles(this.aeordb, [ path ], {
        fallbackOnBatchError: true,
        continueOnError: true,
      });
      let read = reads[0];
      if (!read || read.error)
        continue;
      let frame = read.value;
      if (!frame?.id || frame.type !== 'CompactionFrame')
        continue;
      let status = frame.content?.status;
      if (status === 'started' || status === 'running')
        continue;
      return { path, frame };
    }
    return null;
  }

  // Re-read specific frames by stable id (used by compaction retry after the
  // in-memory boundary prune drops old frames). Paths carry the id suffix, so
  // the database finds each frame directly without loading the session.
  async loadFramesByIDs(sessionID, frameIDs = []) {
    let ids = [ ...new Set((Array.isArray(frameIDs) ? frameIDs : [])
      .map((id) => typeof id === 'string' ? id.trim() : '')
      .filter(Boolean)) ];
    if (ids.length === 0)
      return new Map();

    let interactionsPath = `${this.rootPath}/sessions/${encodeSegment(sessionID)}/interactions`;
    let paths = [];
    for (let id of ids) {
      let suffix = `-${encodeSegment(id)}.json`;
      let matches = await this.listDirectoryPaths(interactionsPath, {
        depth: -1,
        glob: `**/frames/*${suffix}`,
        limit: 1,
        offset: 0,
        includeTotal: false,
      });
      let match = matches.find((path) => String(path).endsWith(suffix));
      if (match)
        paths.push(match);
    }

    let frames = new Map();
    let reads = await readJSONFiles(this.aeordb, uniqueStrings(paths), {
      fallbackOnBatchError: true,
      continueOnError: true,
    });
    for (let read of reads) {
      if (read.error || !read.value?.id || !read.value.type)
        continue;
      frames.set(read.value.id, read.value);
    }
    return frames;
  }

  async listCommits(sessionID, options = {}) {
    let limit = normalizeLargeLimit(options.limit, DEFAULT_FRAME_LIST_LIMIT);
    let offset = normalizeOffset(options.offset);
    let commitPaths;

    try {
      commitPaths = await this.listDirectoryPaths(`${this.rootPath}/sessions/${encodeSegment(sessionID)}/commits`, {
        depth: -1,
        glob: '**/*.json',
        limit,
        offset,
      });
    } catch (error) {
      if (error?.status === 404)
        return [];

      throw error;
    }

    let commits = [];
    let reads = await readJSONFiles(this.aeordb, commitPaths, {
      fallbackOnBatchError: true,
      continueOnError: true,
    });

    for (let read of reads) {
      if (read.error)
        continue;

      let commit = read.value;
      if (commit?.id && typeof commit.order === 'number')
        commits.push(commit);
    }

    return commits.sort(compareCommitOrder);
  }

  async listDirectoryPaths(path, options = {}) {
    let limit = normalizeLargeLimit(options.limit, DEFAULT_FRAME_LIST_LIMIT);
    let offset = normalizeOffset(options.offset);
    let paths = [];
    let remaining = limit;
    let cursor = offset;

    while (remaining > 0) {
      let pageLimit = Math.min(DIRECTORY_PAGE_LIMIT, remaining);
      let result = await this.aeordb.listDirectory(path, {
        includeTotal: false,
        ...options,
        limit: pageLimit,
        offset: cursor,
      });
      let pagePaths = pathsFromItems(result?.items);

      paths.push(...pagePaths);

      if (pagePaths.length < pageLimit)
        break;

      cursor += pageLimit;
      remaining -= pageLimit;
    }

    return uniqueStrings(paths);
  }

  async saveCommit(sessionID, commit, frames, frameEngine = null) {
    if (!sessionID)
      throw new TypeError('sessionID is required to save a commit');

    if (!commit?.id || typeof commit.order !== 'number')
      throw new TypeError('saveCommit() requires a commit with id and order');

    let changedFrames = Array.isArray(frames) ? frames : [];
    let operations = [];
    for (let frame of changedFrames) {
      operations.push({
        type: 'put',
        path: this.framePath(sessionID, frame),
        body: serializeFrame(sessionID, frame),
      });
    }
    operations.push({
      type: 'put',
      path: this.commitPath(sessionID, commit),
      body: serializeCommit(commit, changedFrames),
    });
    if (frameEngine) {
      for (let [ name, commitOrder ] of frameEngine.listRefs()) {
        operations.push({
          type: 'put',
          path: this.refPath(sessionID, name),
          body: { name, commitOrder },
        });
      }
    }

    // Drivers with real transactions (PostgreSQL/SQLite) write the frame rows,
    // commit, and refs atomically in one round-trip; the legacy loop remains
    // for simple/fake stores.
    if (typeof this.aeordb.batch === 'function') {
      await this.aeordb.batch(operations);
      return;
    }
    for (let operation of operations)
      await this.aeordb.putFile(operation.path, operation.body);
  }

  async saveFrame(sessionID, frame) {
    if (!sessionID)
      throw new TypeError('sessionID is required to save a frame');

    if (!frame?.id || !frame.type)
      throw new TypeError('saveFrame() requires frame.id and frame.type');

    await this.aeordb.putFile(this.framePath(sessionID, frame), serializeFrame(sessionID, frame));
  }

  async saveRefs(sessionID, frameEngine) {
    for (let [name, commitOrder] of frameEngine.listRefs())
      await this.aeordb.putFile(this.refPath(sessionID, name), { name, commitOrder });
  }
}

function isDescendingFramePathList(paths = []) {
  if (paths.length <= 1)
    return true;
  for (let index = 1; index < paths.length; index++) {
    if (frameOrderFromPath(paths[index - 1]) < frameOrderFromPath(paths[index]))
      return false;
  }
  return true;
}

function normalizeBoundaryOrder(frame) {
  let value = frame?.compaction?.boundaryOrder ?? frame?.content?.boundaryOrder ?? frame?.order;
  let number = Number(value);
  if (!Number.isFinite(number) || number < 0)
    return 0;
  return Math.trunc(number);
}
