'use strict';

// Idempotent client message commit. A lost HTTP response (proxy timeout, SSE
// reconnect, non-JSON gateway error) leaves the message already committed; the
// client retries with the SAME clientMessageID. Return the existing frame rather
// than duplicating it or waking the session again.

export function userMessageFrameID({ input = {}, clientMessageID = '', idGenerator = null } = {}) {
  let requestedID = typeof input.id === 'string' ? input.id.trim() : '';
  if (requestedID)
    return requestedID;
  if (clientMessageID)
    return `user-message-${clientMessageID}`;
  return typeof idGenerator === 'function' ? idGenerator() : null;
}

export async function resolveIdempotentUserMessage({
  runtime,
  entry,
  sessionID,
  type,
  input = {},
  frameID,
  clientMessageID = '',
} = {}) {
  if (!clientMessageID || type !== 'UserMessage' || !frameID)
    return null;

  let existing = entry.frameEngine.get(frameID) || null;
  if (!existing && input.retry === true)
    existing = await findUserMessageFrameForRetry(runtime, sessionID, frameID);
  if (existing?.id !== frameID)
    return null;

  if (input.draftID && existing.authorID) {
    try {
      await runtime.deleteComposerDraft(sessionID, {
        draftID: input.draftID,
        userID: existing.authorID,
      });
    } catch (error) {
      runtime.logger?.warn?.('FrameRuntime failed to clear a retried composer draft', error);
    }
  }

  return {
    session: entry.session,
    frame: existing,
    commit: entry.frameEngine.getLatestCommit(),
    wakePending: false,
    duplicate: true,
  };
}

async function findUserMessageFrameForRetry(runtime, sessionID, frameID) {
  try {
    if (typeof runtime.frameStore?.listFrameWindow !== 'function')
      return null;
    let window = await runtime.frameStore.listFrameWindow(sessionID, {
      start: frameID,
      limit: 1,
      raw: true,
    });
    let frames = Array.isArray(window?.frames) ? window.frames : [];
    return frames.find((frame) => frame?.id === frameID) || null;
  } catch (_error) {
    return null;
  }
}
