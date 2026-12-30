'use strict';

import { pathsFromItems, readJSONFiles } from './aeordb-file-utils.mjs';
import { FrameStoreCommitBase } from './frame-store-commit.mjs';
import { normalizeLimit, normalizeOffset, shouldFallbackToScheduledFrameScan, isPendingScheduledFrame, uniqueStrings } from './frame-store-normalizers.mjs';
import { compareScheduledFrameOrder } from './frame-store-ordering.mjs';
import { encodeSegment } from './frame-store-paths.mjs';

export class FrameStoreScheduledBase extends FrameStoreCommitBase {
  async listScheduledFrames(options = {}) {
    let limit = normalizeLimit(options.limit, 500);
    let offset = normalizeOffset(options.offset);
    let frames = await this.searchScheduledFrames({ limit, offset });

    if (frames)
      return frames;

    return await this.listScheduledFramesFallback({ limit, offset });
  }

  async searchScheduledFrames({ limit, offset }) {
    // Scheduled frames live under each session's `interactions` directory, where
    // `scheduledAt`/`scheduledStatus` are indexed with glob `**/frames/*.json`.
    // This is a CROSS-session lookup, so the global search endpoint — which fans
    // out across every directory that indexes the requested fields — is the
    // correct API. A path-scoped `/files/query` at the sessions root has no such
    // index and returns 404 by design ("Index not found for field ... at path").
    if (typeof this.aeordb.searchFiles !== 'function')
      return null;

    let result;
    try {
      result = await this.aeordb.searchFiles({
        path: this.rootPath,
        where: {
          and: [
            { field: 'scheduledAt', op: 'gt', value: 0 },
            { not: { field: 'scheduledStatus', op: 'eq', value: 'fired' } },
            { not: { field: 'scheduledStatus', op: 'eq', value: 'cancelled' } },
          ],
        },
        limit,
        offset,
      });
    } catch (error) {
      // A missing index at a scanned path (404), an unsupported query feature
      // (400/500), or a query/search error all mean "cannot answer via the
      // index" — fall through to the authoritative per-session scan. Never treat
      // an error as an empty result set.
      if (!shouldFallbackToScheduledFrameScan(error))
        throw error;

      return null;
    }

    // `readScheduledFramePaths` re-verifies every returned frame against
    // `isPendingScheduledFrame`, so correctness does not depend on the index's
    // fired/cancelled exclusion.
    return await this.readScheduledFramePaths(pathsFromItems(result?.results || result?.items || []));
  }

  async listScheduledFramesFallback({ limit, offset }) {
    let frames = [];
    let seenFrameIDs = new Set();

    for await (let session of this.iterateSessions({ pageSize: 200, includeDeleted: true })) {
      if (!session?.id)
        continue;

      let interactionsPath = `${this.rootPath}/sessions/${encodeSegment(session.id)}/interactions`;
      let frameOffset = 0;
      let pageSize = 1000;

      while (true) {
        let paths;
        try {
          paths = await this.listDirectoryPaths(interactionsPath, {
            depth: -1,
            glob: '**/frames/*.json',
            limit: pageSize,
            offset: frameOffset,
          });
        } catch (error) {
          if (error?.status === 404)
            break;
          throw error;
        }

        if (paths.length === 0)
          break;

        let reads = await readJSONFiles(this.aeordb, paths, {
          fallbackOnBatchError: true,
          continueOnError: true,
        });
        for (let read of reads) {
          if (read.error)
            continue;

          let frame = read.value;
          if (!isPendingScheduledFrame(frame))
            continue;
          if (frame.id && seenFrameIDs.has(frame.id))
            continue;

          if (frame.id)
            seenFrameIDs.add(frame.id);
          frames.push(frame);
        }

        if (paths.length < pageSize)
          break;
        frameOffset += paths.length;
      }
    }

    return frames
      .sort(compareScheduledFrameOrder)
      .slice(offset, offset + limit);
  }

  async readScheduledFramePaths(paths) {
    let framePaths = uniqueStrings(paths)
      .filter((path) => path.includes('/frames/'));
    let reads = await readJSONFiles(this.aeordb, framePaths, {
      fallbackOnBatchError: true,
      continueOnError: true,
    });
    let frames = [];

    for (let read of reads) {
      if (read.error)
        continue;

      let frame = read.value;
      if (isPendingScheduledFrame(frame))
        frames.push(frame);
    }

    return frames.sort(compareScheduledFrameOrder);
  }
}
