'use strict';

// In-memory frame payload slimming (owner memory contract 2026-12-27).
// Durable rows keep the complete provider frame; memory only needs what the
// runtime/model/UI logic reads after a frame is done:
// - content.toolResults is a large duplicate of tool results that the client
//   window already deletes (frame-store-preview.projectClientFrameForWindow)
//   and no core model/compaction path reads.
// - completed AgentMessage/EndTurnToolFrame thinking text is likewise stripped
//   from client windows; only a live streaming/recovery frame needs it.
// - finished tool call/result payloads (input args + preview/result) are
//   flushed once the tool is done; durable frames remain inspectable by id.

export function stripFrameMemoryPayload(frame, options = {}) {
  if (!frame || !frame.content || typeof frame.content !== 'object' || Array.isArray(frame.content))
    return frame;

  let content = frame.content;
  let next = null;
  let changed = false;
  let ensure = () => {
    if (!next) {
      next = { ...content };
      changed = true;
    }
    return next;
  };

  if (Object.hasOwn(content, 'toolResults')) {
    delete ensure().toolResults;
  }

  if (frame.type === 'AgentMessage' || frame.type === 'EndTurnToolFrame') {
    let status = content.status;
    let live = status === 'streaming' || status === 'pending';
    // Live commit consumers (provider tests / in-turn routing) can still read
    // completed thinking; hydration drops it from the long-lived memory copy.
    if (!live && !options.preserveThinking && Object.hasOwn(content, 'thinking'))
      delete ensure().thinking;
  }

  if (isToolFrame(frame)) {
    let status = content.status || frame.state?.status || '';
    let finished = frame.finishedProcessingAt != null
      || content.phase === 'result'
      || status === 'complete'
      || status === 'completed'
      || status === 'success'
      || status === 'error'
      || status === 'failed';
    if (finished) {
      if (Object.hasOwn(content, 'input'))
        delete ensure().input;
      if (Object.hasOwn(content, 'preview'))
        delete ensure().preview;
    }
  }

  return changed ? { ...frame, content: next } : frame;
}

function isToolFrame(frame) {
  return /ToolFrame$/.test(String(frame?.type || ''))
    || frame?.content?.phase === 'call'
    || frame?.content?.phase === 'result'
    || Boolean(frame?.content?.toolName);
}
