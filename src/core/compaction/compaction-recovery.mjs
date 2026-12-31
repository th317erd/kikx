'use strict';

// P8 retry recovery (ruling Q3): re-run compaction for the SAME boundary a prior
// frame used. Frames are immutable history — the stored `frameIDs` still exist,
// so the window is rebuilt from the frame's metadata, not re-selected. The
// compactor and its window are recomputed from the CURRENT session (a newly
// joined smaller bot must change the effective window). The result overwrites
// the SAME frame id via `runCompaction`/`writeTrimmedBoundary`; it is never a
// bare null and the original boundary metadata is restored on the overwritten
// frame. The prior guide (if any) is re-applied unless the caller overrides it.

import { buildRetryWindow, readCompactionMetadata } from './retry-window.mjs';

export async function retryCompaction(service, { session, frameEngine, compactionFrameID, services, ...input } = {}) {
  if (!compactionFrameID || typeof frameEngine?.get !== 'function')
    throw new Error('Retry compaction requires a compaction frame id and frame engine');

  let existing = frameEngine.get(compactionFrameID);
  if (!existing)
    throw new Error(`Unknown compaction frame: ${compactionFrameID}`);

  let compactionWindow = buildRetryWindow(existing, frameEngine);
  if (!compactionWindow) {
    // Memory keeps only the latest compaction boundary + following frames;
    // retrying an older boundary re-reads its window from durable storage by
    // the frame IDs recorded on the compaction frame.
    let metadata = readCompactionMetadata(existing);
    let store = services?.frameRuntime?.frameStore
      || input.frameStore
      || service.frameRuntime?.frameStore
      || null;
    if (store?.loadFramesByIDs && metadata.frameIDs.length > 0) {
      let frames = await store.loadFramesByIDs(session?.id || existing.sessionID, metadata.frameIDs);
      compactionWindow = buildRetryWindow(existing, frames);
    }
  }
  if (!compactionWindow)
    return existing;

  let storedInstructions = existing.compaction?.instructions ?? existing.content?.instructions ?? null;
  let retryInput = {
    ...input,
    session,
    frameEngine,
    compactionWindow,
    compactionFrameID,
    ...(input.instructions === undefined && storedInstructions != null ? { instructions: storedInstructions } : {}),
    services: services || input.services || {},
  };

  return await service.startCompaction(retryInput);
}
