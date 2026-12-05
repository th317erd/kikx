'use strict';

// Acknowledge an Update frame (filter-system §1, spec 21's frame half):
// AgentProgress / end-turn frames carry `acknowledged_at`, stamped ONLY by an
// Acknowledge or Respond action — rendering never. Absent = pending; set =
// acknowledged (the `read` widen row gates feed inclusion off this field).
// Never touches `hidden`: acknowledgment governs Inbox-feed inclusion only,
// and the session transcript always shows the message.
//
// Same engine seam as question-frame-patch: a silent merge() so acknowledging
// is a record update, never a routed turn. Never throws — a missing frame or
// runtime is a no-op (returns false), because a cosmetic stamp failing must
// not fail the user's press.

const ACK_AUTHOR_ID = 'frame-acknowledge';

/**
 * Stamp `acknowledged_at` on a stored frame. A later qualifying action
 * advances the timestamp (spec 21: "appears/advances on action").
 *
 * Returns `true` when the frame was patched, `false` when there was nothing to
 * patch (blank ids, frame not loaded in this session's engine).
 */
export async function acknowledgeFrame(context = {}, sessionID = '', frameID = '', options = {}) {
  let sid = typeof sessionID === 'string' ? sessionID : '';
  let fid = typeof frameID === 'string' ? frameID : '';
  if (sid === '' || fid === '')
    return false;

  let runtime = options.frameRuntime || context?.services?.frameRuntime || context?.frameRuntime;
  if (!runtime || typeof runtime.ensureSessionEntry !== 'function')
    return false;

  let now = Number(options.now ?? Date.now());
  if (!Number.isFinite(now) || now <= 0)
    now = Date.now();

  try {
    let entry = await runtime.ensureSessionEntry(sid);
    let existing = entry?.frameEngine?.get?.(fid);
    if (!existing || typeof entry.frameEngine.merge !== 'function')
      return false;

    entry.frameEngine.merge([ {
      ...existing,
      acknowledged_at: now,
      // `content` must travel whole: a same-id merge REPLACES the frame, so a
      // partial content would drop the Update's text (the exact trap
      // question-frame-patch documents).
      content: { ...existing.content },
    } ], {
      authorType: 'system',
      authorID: ACK_AUTHOR_ID,
      silent: true,
    });
    return true;
  } catch {
    return false;
  }
}
