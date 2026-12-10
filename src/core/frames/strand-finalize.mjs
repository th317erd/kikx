'use strict';

// Stranded-streaming finalize-on-load (server half of the data repair,
// mission 2026-12-10). An agent that dies mid-turn leaves its AgentMessage at
// content.status 'streaming' forever — the finalize event never lands. The
// client already normalizes on read (session-state-utils repairStrandedStreams,
// pushed 07c4afcc); the STORED truth must stop lying too, because
// agent-route/targeting.mjs treats the streaming->non-streaming transition as
// THE finalize detector and routes around still-streaming frames.
//
// The seam is acknowledge-frame's exactly: a silent, system-authored engine
// merge (content travels WHOLE — a same-id merge replaces the frame, so a
// partial content would drop the reply text). Runs once per entry hydration,
// and NEVER throws: a cosmetic data repair must not fail an entry load.
//
// LAYERING (found via the interrupted-turn recovery specs going red,
// 2026-12-10): recoverStaleRuntimeFrames owns HIDDEN streaming responses —
// its detector requires hidden===true and it does ceremony (recovered-agent
// response + turn re-drive + flush). This repair owns the OTHER half:
// VISIBLE strands the user watched stream and that boot recovery structurally
// skips — including the nine that motivated it. Hidden rows are never touched
// here; grabbing them steals recovery's job.

const STRAND_STALE_MS = 120_000;   // mirrors the client freshness gate (7695b766)
const FINALIZE_AUTHOR_ID = 'strand-finalize';

function stampMs(frame) {
  const value = Number(frame?.updatedAt || frame?.createdAt || 0);
  if (!Number.isFinite(value) || value <= 0)
    return 0;
  return value > 1e14 ? Math.floor(value / 1000) : value;   // aeordb microsecond clocks
}

export function findStrandedStreamingFrames(frames, now = Date.now()) {
  if (!Array.isArray(frames))
    return [];
  return frames.filter((frame) => {
    if (frame?.type !== 'AgentMessage' || frame?.content?.status !== 'streaming')
      return false;
    if (frame.deleted === true)
      return false;
    if (frame.hidden === true)
      return false;   // boot recovery's half (see layering note above)
    const at = stampMs(frame);
    return at > 0 && now - at > STRAND_STALE_MS;
  });
}

export async function finalizeStrandedStreamingFrames(entry, options = {}) {
  const engine = entry?.frameEngine;
  if (!engine || typeof engine.toArray !== 'function' || typeof engine.merge !== 'function')
    return 0;
  // Once per hydration: ensureSessionEntry re-arms this (entry.strandsFinalized
  // = false) whenever it re-hydrates a larger window, so strands that enter the
  // window later still heal, while the hot repeat-call path stays free.
  if (entry.strandsFinalized === true)
    return 0;
  entry.strandsFinalized = true;

  try {
    const now = Number(options.now ?? Date.now());
    const stranded = findStrandedStreamingFrames(engine.toArray(), now);
    if (stranded.length === 0)
      return 0;
    engine.merge(stranded.map((frame) => ({
      ...frame,
      content: { ...frame.content, status: 'complete' },
    })), {
      authorType: 'system',
      authorID: FINALIZE_AUTHOR_ID,
      silent: true,
    });
    return stranded.length;
  } catch {
    return 0;   // cosmetic: never fail the caller (acknowledge-frame doctrine)
  }
}
