'use strict';

export class FrameManager {
  constructor(options = {}) {
    this._messages = [];
    if (Array.isArray(options.frames))
      this.hydrate(options.frames);
  }

  hydrate(frames = []) {
    this._messages = projectFrameMessages(frames);
    return this;
  }

  consume(frame) {
    this._messages = upsertFrameMessages(this._messages, [ frame ]);
    return this;
  }

  consumeAll(frames = []) {
    this._messages = upsertFrameMessages(this._messages, frames);
    return this;
  }

  toMessages() {
    return this._messages.slice();
  }

  toArray() {
    return this.toMessages();
  }

  get messageCount() {
    return countMessageFrames(this._messages);
  }
}

export function projectFrameMessages(frames = []) {
  return collapseToolDisplayFrames(sortFrames(Array.isArray(frames) ? [ ...frames ] : []));
}

export function upsertFrameMessages(messages = [], frames = []) {
  let nextMessages = Array.isArray(messages) ? messages.slice() : [];
  for (let frame of Array.isArray(frames) ? frames : []) {
    if (!frame?.id)
      continue;

    nextMessages = upsertFrameArray(nextMessages, frame);
  }

  return projectFrameMessages(nextMessages);
}

export function countMessageFrames(frames = []) {
  // This is used on every frame commit to maintain session.messageCount. The
  // full projection above is O(n^2) once tool frames are present (each tool
  // frame scans and copies the growing output), which made a 5k-frame session
  // spend ~600ms per commit. Count the same collapsed tool display entries with
  // indexed call/result lookup instead; visible non-tool frames are unchanged.
  let sorted = sortFrames(Array.isArray(frames) ? [ ...frames ] : []);
  let entries = new Map();
  let callsByID = new Map();
  let callsByToolCallID = new Map();
  let resultsByID = new Map();
  let resultsByToolCallID = new Map();
  let count = 0;

  let addEntry = (entry) => {
    entries.set(entry.id, entry);
    if (entry.kind === 'call') {
      callsByID.set(entry.id, entry);
      if (entry.toolCallID)
        callsByToolCallID.set(entry.toolCallID, entry);
      return;
    }

    resultsByID.set(entry.id, entry);
    if (entry.toolCallID)
      resultsByToolCallID.set(entry.toolCallID, entry);
  };

  let removeEntry = (entry) => {
    if (entries.get(entry.id) === entry)
      entries.delete(entry.id);

    if (entry.kind === 'call') {
      if (callsByID.get(entry.id) === entry)
        callsByID.delete(entry.id);
      if (entry.toolCallID && callsByToolCallID.get(entry.toolCallID) === entry)
        callsByToolCallID.delete(entry.toolCallID);
      return;
    }

    if (resultsByID.get(entry.id) === entry)
      resultsByID.delete(entry.id);
    if (entry.toolCallID && resultsByToolCallID.get(entry.toolCallID) === entry)
      resultsByToolCallID.delete(entry.toolCallID);
  };

  let createEntry = (frame, kind) => ({
    id: frame.id,
    kind,
    toolCallID: stringOr(frame.content?.toolCallID),
    hidden: frame.hidden ?? false,
    deleted: frame.deleted,
    phantom: frame.phantom,
  });

  let mergeResultVisibility = (target, frame) => {
    target.hidden = frame.hidden ?? false;
    target.deleted = frame.deleted ?? target.deleted;
  };

  let mergeCallVisibility = (target, frame) => {
    target.hidden = frame.hidden ?? false;
    target.deleted = frame.deleted ?? target.deleted;
    if (frame.phantom !== undefined)
      target.phantom = frame.phantom;
  };

  for (let frame of sorted) {
    if (!isToolFrame(frame)) {
      if (isVisibleThreadFrame(frame))
        count++;
      continue;
    }

    let content = frame.content || {};
    let toolCallID = stringOr(content.toolCallID);

    if (isToolResultFrame(frame)) {
      let callFrameID = stringOr(content.toolCallFrameID) || stringOr(frame.parentID);
      let target = callFrameID ? callsByID.get(callFrameID) || entries.get(callFrameID) : null;
      if (!target && toolCallID)
        target = callsByToolCallID.get(toolCallID) || resultsByToolCallID.get(toolCallID) || null;

      if (target && target.id !== frame.id) {
        mergeResultVisibility(target, frame);
        continue;
      }

      let existing = resultsByID.get(frame.id);
      if (existing)
        mergeResultVisibility(existing, frame);
      else
        addEntry(createEntry(frame, 'result'));
      continue;
    }

    let result = resultsByID.get(frame.id)
      || (toolCallID ? resultsByToolCallID.get(toolCallID) : null);
    let existing = callsByID.get(frame.id);

    if (result && result.id !== frame.id) {
      removeEntry(result);
      if (!existing) {
        existing = createEntry(frame, 'call');
        addEntry(existing);
      }

      // A merged call/result frame takes the call frame's phantom flag but the
      // result frame's newer hidden/deleted state.
      existing.hidden = result.hidden ?? existing.hidden ?? false;
      existing.deleted = result.deleted ?? existing.deleted;
      continue;
    }

    if (existing) {
      mergeCallVisibility(existing, frame);
      continue;
    }

    addEntry(createEntry(frame, 'call'));
  }

  for (let entry of entries.values()) {
    if (isVisibleThreadFrame(entry))
      count++;
  }

  return count;
}

function upsertFrameArray(frames, frame) {
  let normalizedFrame = normalizeLiveFrame(frame);
  if (isResponseFramePhantom(normalizedFrame))
    return upsertResponseFramePhantom(frames, normalizedFrame);

  if (isToolFrame(normalizedFrame))
    return upsertToolDisplayFrame(frames, normalizedFrame);

  let transitionFrames = removeFramesForLiveTransition(frames, normalizedFrame);
  let existingIndex = transitionFrames.findIndex((candidate) => candidate?.id === normalizedFrame.id);

  if (normalizedFrame.type === 'EndTyping')
    return transitionFrames;

  let nextFrame = {
    ...normalizedFrame,
    hidden: normalizedFrame.hidden ?? false,
  };

  if (existingIndex !== -1) {
    let existingFrame = transitionFrames[existingIndex] || {};
    for (let fieldName of STABLE_FRAME_FIELDS) {
      if (nextFrame[fieldName] == null && existingFrame[fieldName] != null)
        nextFrame[fieldName] = existingFrame[fieldName];
    }

    if (!nextFrame.authorDisplayName && existingFrame.authorDisplayName)
      nextFrame.authorDisplayName = existingFrame.authorDisplayName;

    if (isPlainObject(nextFrame.content))
      nextFrame.content = mergeContent(existingFrame.content || {}, nextFrame.content);
  }

  if (normalizedFrame.phantom && LIVE_VISIBLE_PHANTOM_TYPES.has(normalizedFrame.type))
    nextFrame.hidden = false;

  return existingIndex === -1
    ? [ ...transitionFrames, nextFrame ]
    : transitionFrames.map((candidate, index) => index === existingIndex ? nextFrame : candidate);
}

function collapseToolDisplayFrames(frames) {
  let output = [];
  for (let frame of frames) {
    if (isToolFrame(frame))
      output = upsertToolDisplayFrame(output, frame);
    else if (!isMessageDoneFrame(frame))
      output.push(frame);
  }

  return output;
}

function upsertToolDisplayFrame(frames, frame) {
  let normalizedFrame = {
    ...frame,
    hidden: frame.hidden ?? false,
  };

  if (isToolResultFrame(normalizedFrame)) {
    let callIndex = findToolCallFrameIndex(frames, normalizedFrame);
    if (callIndex !== -1) {
      let callFrame = frames[callIndex];
      let mergedFrame = mergeToolCallAndResultFrame(callFrame, normalizedFrame);
      return frames.map((candidate, index) => index === callIndex ? mergedFrame : candidate);
    }
  }

  if (isToolCallFrame(normalizedFrame)) {
    let resultIndex = findToolResultFrameIndex(frames, normalizedFrame);
    if (resultIndex !== -1) {
      let resultFrame = frames[resultIndex];
      let mergedFrame = mergeToolCallAndResultFrame(normalizedFrame, resultFrame);
      let existingCallIndex = frames.findIndex((candidate) => candidate?.id === normalizedFrame.id);
      let withoutResult = frames.filter((_candidate, index) => index !== resultIndex);

      if (existingCallIndex !== -1)
        return withoutResult.map((candidate) => candidate?.id === normalizedFrame.id ? mergedFrame : candidate);

      return [
        ...withoutResult.slice(0, resultIndex),
        mergedFrame,
        ...withoutResult.slice(resultIndex),
      ];
    }
  }

  let existingIndex = frames.findIndex((candidate) => candidate?.id === normalizedFrame.id);
  if (existingIndex === -1)
    return [ ...frames, normalizedFrame ];

  let existingFrame = frames[existingIndex];
  let nextFrame = mergeToolFrame(existingFrame, normalizedFrame);
  return frames.map((candidate, index) => index === existingIndex ? nextFrame : candidate);
}

function mergeToolCallAndResultFrame(callFrame, resultFrame) {
  let content = mergeContent(callFrame?.content || {}, resultFrame?.content || {});
  return {
    ...(callFrame || {}),
    type: resultFrame?.type || callFrame?.type,
    updatedAt: resultFrame?.updatedAt || callFrame?.updatedAt,
    updatedClock: resultFrame?.updatedClock || callFrame?.updatedClock,
    commitOrder: resultFrame?.commitOrder ?? callFrame?.commitOrder,
    hidden: resultFrame?.hidden ?? callFrame?.hidden ?? false,
    deleted: resultFrame?.deleted ?? callFrame?.deleted ?? false,
    state: {
      ...(callFrame?.state || {}),
      ...(resultFrame?.state || {}),
    },
    content: {
      ...content,
      phase: 'result',
      toolResultFrameID: resultFrame?.id || content.toolResultFrameID || null,
    },
  };
}

function mergeToolFrame(existingFrame, nextFrame) {
  if (isToolCallFrame(nextFrame) && isToolResultFrame(existingFrame))
    return mergeToolCallAndResultFrame(nextFrame, existingFrame);

  let output = {
    ...existingFrame,
    ...nextFrame,
  };

  for (let fieldName of STABLE_FRAME_FIELDS) {
    if (output[fieldName] == null && existingFrame?.[fieldName] != null)
      output[fieldName] = existingFrame[fieldName];
  }

  if (!output.authorDisplayName && existingFrame?.authorDisplayName)
    output.authorDisplayName = existingFrame.authorDisplayName;

  if (isPlainObject(output.content) && isPlainObject(existingFrame?.content))
    output.content = mergeContent(existingFrame.content, output.content);

  return output;
}

function findToolCallFrameIndex(frames, resultFrame) {
  let content = resultFrame?.content || {};
  let resultParentID = stringOr(resultFrame?.parentID);
  let callFrameID = stringOr(content.toolCallFrameID) || resultParentID;
  let toolCallID = stringOr(content.toolCallID);

  return frames.findIndex((candidate) => {
    if (!isToolFrame(candidate) || candidate?.id === resultFrame?.id)
      return false;

    if (callFrameID && candidate.id === callFrameID)
      return true;

    return toolCallID && candidate.content?.toolCallID === toolCallID;
  });
}

function findToolResultFrameIndex(frames, callFrame) {
  let content = callFrame?.content || {};
  let callFrameID = stringOr(callFrame?.id);
  let toolCallID = stringOr(content.toolCallID);

  return frames.findIndex((candidate) => {
    if (!isToolResultFrame(candidate) || candidate?.id === callFrame?.id)
      return false;

    if (callFrameID && (candidate.content?.toolCallFrameID === callFrameID || candidate.parentID === callFrameID))
      return true;

    return toolCallID && candidate.content?.toolCallID === toolCallID;
  });
}

export function isToolFrame(frame) {
  return Boolean(frame?.content?.toolName)
    && (
      frame.type === 'ToolCall'
      || frame.type === 'ToolResult'
      || frame.content.phase === 'call'
      || frame.content.phase === 'result'
      || /ToolFrame$/.test(String(frame.type || ''))
    );
}

function isToolCallFrame(frame) {
  return isToolFrame(frame) && (frame.content?.phase === 'call' || frame.type === 'ToolCall');
}

function isToolResultFrame(frame) {
  return isToolFrame(frame) && (frame.content?.phase === 'result' || frame.type === 'ToolResult');
}

function isVisibleThreadFrame(frame) {
  return Boolean(frame?.id)
    && frame.hidden !== true
    && frame.deleted !== true
    && frame.phantom !== true
    && !isMessageDoneFrame(frame);
}

function normalizeLiveFrame(frame) {
  if (frame?.type === 'BeginTyping' || frame?.type === 'EndTyping') {
    let agentID = frame.authorID || frame.content?.agentID || 'default';
    return {
      ...frame,
      id: `typing:${agentID}`,
      authorID: agentID,
      hidden: false,
    };
  }

  if (frame?.phantom && frame.groupID)
    return { ...frame, id: frame.groupID };

  return frame;
}

function removeFramesForLiveTransition(frames, frame) {
  if (!Array.isArray(frames))
    return [];

  if (frame.type === 'EndTyping')
    return frames.filter((candidate) => candidate?.id !== frame.id);

  if (frame.type === 'AgentMessage')
    return frames.filter((candidate) => {
      if (!candidate)
        return false;

      if (candidate.id === frame.id)
        return true;

      if (candidate.parentID !== frame.parentID)
        return true;

      return candidate.type !== 'AgentThinking' && candidate.type !== 'AgentMessageDelta';
    });

  return frames.slice();
}

function isResponseFramePhantom(frame) {
  return frame?.phantom === true
    && typeof frame.responseFrameID === 'string'
    && frame.responseFrameID.trim() !== ''
    && (frame.type === 'AgentThinking' || frame.type === 'AgentMessageDelta');
}

function upsertResponseFramePhantom(frames, frame) {
  let responseFrameID = frame.responseFrameID.trim();
  let transitionFrames = removeResponseFramePhantoms(frames, frame);
  let existingIndex = transitionFrames.findIndex((candidate) => candidate?.id === responseFrameID);
  let existing = existingIndex === -1 ? null : transitionFrames[existingIndex];
  if (isCompletedResponseFrame(existing))
    return transitionFrames;

  let nextFrame = mergeResponseFramePhantom(existing, frame, responseFrameID);
  return existingIndex === -1
    ? [ ...transitionFrames, nextFrame ]
    : transitionFrames.map((candidate, index) => index === existingIndex ? nextFrame : candidate);
}

function removeResponseFramePhantoms(frames, frame) {
  if (!Array.isArray(frames))
    return [];

  let responseFrameID = frame.responseFrameID;
  return frames.filter((candidate) => {
    if (!candidate)
      return false;

    if (candidate.id === frame.id && candidate.id !== responseFrameID)
      return false;

    if (candidate.phantom && candidate.responseFrameID === responseFrameID && candidate.id !== responseFrameID)
      return false;

    return true;
  });
}

function mergeResponseFramePhantom(existing, frame, responseFrameID) {
  let content = mergeContent(existing?.content || {}, responseFramePhantomContent(frame));
  let hasOutputText = typeof content.text === 'string' && content.text.length > 0;
  let shouldShow = frame.type === 'AgentMessageDelta' || existing?.hidden === false || hasOutputText;

  return {
    ...(existing || {}),
    id: responseFrameID,
    type: existing?.type || 'AgentMessage',
    sessionID: existing?.sessionID || frame.sessionID,
    interactionID: existing?.interactionID || frame.interactionID,
    parentID: existing?.parentID ?? frame.parentID ?? null,
    authorType: existing?.authorType || frame.authorType || 'agent',
    authorID: existing?.authorID || frame.authorID || frame.content?.agentID || null,
    authorDisplayName: existing?.authorDisplayName || frame.authorDisplayName || frame.content?.agentName || null,
    order: existing?.order ?? frame.order,
    commitOrder: existing?.commitOrder ?? frame.commitOrder,
    timestamp: existing?.timestamp || frame.timestamp,
    createdAt: existing?.createdAt || frame.createdAt,
    updatedAt: frame.updatedAt || existing?.updatedAt,
    createdClock: existing?.createdClock || frame.createdClock,
    updatedClock: frame.updatedClock || existing?.updatedClock,
    hidden: shouldShow ? false : existing?.hidden ?? true,
    deleted: existing?.deleted ?? frame.deleted ?? false,
    phantom: false,
    responseFrameID,
    content,
  };
}

function responseFramePhantomContent(frame) {
  let content = frame.content || {};

  if (frame.type === 'AgentThinking') {
    return {
      thinking: content.thinking || {
        text: content.text || '',
        status: 'streaming',
      },
    };
  }

  if (frame.type === 'AgentMessageDelta') {
    return {
      ...content,
      status: content.status || 'streaming',
    };
  }

  return content;
}

function mergeContent(previous, patch) {
  let output = { ...previous };

  for (let [key, value] of Object.entries(patch || {})) {
    if (isPlainObject(value) && isPlainObject(output[key]))
      output[key] = mergeContent(output[key], value);
    else
      output[key] = value;
  }

  return output;
}

function isPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function sortFrames(frames) {
  return frames
    .map((frame, index) => ({ frame, index }))
    .sort((a, b) => {
      let order = compareFrameOrder(a.frame, b.frame);
      if (order !== 0)
        return order;

      return a.index - b.index;
    })
    .map((entry) => entry.frame);
}

function compareFrameOrder(a, b) {
  return compareNumber(liveSortWeight(a), liveSortWeight(b))
    || compareClock(visibleSortClock(a), visibleSortClock(b))
    || compareNumber(visibleSortTime(a), visibleSortTime(b))
    || compareNumber(a?.order, b?.order)
    || compareNumber(sortCommitOrder(a), sortCommitOrder(b));
}

function liveSortWeight(frame) {
  return frame?.type === 'BeginTyping' ? 1 : 0;
}

function sortCommitOrder(frame) {
  if (typeof frame?.commitOrder === 'number' && Number.isFinite(frame.commitOrder))
    return frame.commitOrder;

  if (typeof frame?.order === 'number' && Number.isFinite(frame.order))
    return frame.order;

  return Number.MAX_SAFE_INTEGER;
}

function visibleSortClock(frame) {
  if (isVisibleAgentResponseFrame(frame))
    return frame?.state?.lifecycle?.closedClock || frame?.updatedClock || frame?.createdClock;

  return frame?.createdClock;
}

function visibleSortTime(frame) {
  if (isVisibleAgentResponseFrame(frame))
    return numberOr(frame?.state?.lifecycle?.closedAt, numberOr(frame?.updatedAt, frame?.createdAt));

  return frame?.createdAt;
}

function isVisibleAgentResponseFrame(frame) {
  if (frame?.type === 'EndTurnToolFrame') {
    if (frame.hidden === true || frame.phantom === true)
      return false;

    return frame?.state?.lifecycle?.status === 'closed'
      || frame?.content?.status === 'complete'
      || frame?.content?.turnReport === true;
  }

  if (frame?.type !== 'AgentMessage' || frame.hidden === true || frame.phantom === true)
    return false;

  let content = frame.content || {};
  return content.status === 'complete'
    || (typeof content.text === 'string' && content.text.trim() !== '');
}

function isCompletedResponseFrame(frame) {
  return frame?.type === 'AgentMessage'
    && frame.phantom !== true
    && frame.content?.status === 'complete';
}

function isMessageDoneFrame(frame) {
  return frame?.type === 'MessageDone';
}

function compareClock(a, b) {
  if (!a || !b)
    return 0;

  if (a && b && a !== b)
    return String(a).localeCompare(String(b));

  return 0;
}

function compareNumber(a, b) {
  let left = (typeof a === 'number' && Number.isFinite(a)) ? a : 0;
  let right = (typeof b === 'number' && Number.isFinite(b)) ? b : 0;
  return left - right;
}

function numberOr(value, fallback) {
  return (typeof value === 'number' && Number.isFinite(value)) ? value : fallback;
}

function stringOr(value, fallback = null) {
  return (typeof value === 'string' && value.trim() !== '') ? value : fallback;
}

const LIVE_VISIBLE_PHANTOM_TYPES = new Set([
  'AgentThinking',
  'AgentMessageDelta',
]);

const STABLE_FRAME_FIELDS = [
  'order',
  'createdAt',
  'createdClock',
  'timestamp',
  'sessionID',
  'interactionID',
  'parentID',
  'authorType',
  'authorID',
];
