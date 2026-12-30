'use strict';

// Per-participant visibility filters.
//
// The Participants menu is a visibility FILTER over the loaded thread, not a
// transport filter: the participant roster and authorship live in frame bodies,
// and the control must hide/show already-mounted frames reactively without a
// refetch. The three states are:
//
//   full    - every frame authored by that participant
//   partial - only the "important" frames: Questions, Progress, End-Turn
//   none    - absolutely nothing authored by that participant
//
// Frame authorship is carried by authorType + authorID. A projected tool display
// frame inherits the call frame's author fields (frame-manager merge); system
// and internal frames have no participant key, so a participant filter never
// hides them.

export const PARTICIPANT_FILTER_FULL = 'full';
export const PARTICIPANT_FILTER_PARTIAL = 'partial';
export const PARTICIPANT_FILTER_NONE = 'none';

export const PARTICIPANT_FILTER_STATES = Object.freeze([
  PARTICIPANT_FILTER_FULL,
  PARTICIPANT_FILTER_PARTIAL,
  PARTICIPANT_FILTER_NONE,
]);

// The types the codebase treats as "important" messages:
//   - Question        (ask-user-tool.mjs emitQuestionFrames; persisted type)
//   - AgentProgress   (agent-self-tools.mjs recordAgentProgress)
//   - EndTurnToolFrame (agent-loop-tools.mjs end-turn report)
// The historical/pre-split end-turn report is an AgentMessage carrying
// content.turnReport === true; the rest of the app (ordering, emotion, compact
// view, frame-manager) still recognises that variant, so a participant filter
// must keep it under partial as well.
const IMPORTANT_FRAME_TYPES = Object.freeze(new Set([
  'Question',
  'AgentProgress',
  'EndTurnToolFrame',
]));

// Legacy/question renderer naming. Persisted frames use type `Question`, but
// accepting the older `QuestionFrame` name costs nothing and keeps historical
// records in the important set.
const QUESTION_FRAME_TYPES = Object.freeze(new Set([ 'Question', 'QuestionFrame' ]));

const USER_MESSAGE_TYPES = Object.freeze(new Set([ 'UserMessage', 'UserDraft' ]));
const AGENT_AUTHORED_TYPES = Object.freeze(new Set([
  'AgentMessage',
  'AgentMessageDelta',
  'AgentProgress',
  'AgentThinking',
  'AgentError',
  'BeginTyping',
  'EndTyping',
  'Question',
  'EndTurnToolFrame',
]));

export function participantKey(participant) {
  let kind = typeof participant?.kind === 'string' ? participant.kind : '';
  let id = typeof participant?.id === 'string' ? participant.id : '';
  if (!kind || !id)
    return '';
  return `${kind}:${id}`;
}

export function normalizeParticipantFilterState(value) {
  let text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return PARTICIPANT_FILTER_STATES.includes(text) ? text : PARTICIPANT_FILTER_FULL;
}

export function normalizeParticipantFilters(input) {
  let source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  let normal = {};
  for (let [ key, value ] of Object.entries(source)) {
    if (typeof key !== 'string' || key.trim() === '')
      continue;
    let state = normalizeParticipantFilterState(value);
    if (state !== PARTICIPANT_FILTER_FULL)
      normal[key] = state;
  }
  return normal;
}

export function participantFiltersForSession(state, sessionID) {
  if (!state || typeof state !== 'object' || !sessionID)
    return {};
  let bySession = state.participantFiltersBySessionID;
  if (!bySession || typeof bySession !== 'object')
    return {};
  return normalizeParticipantFilters(bySession[sessionID]);
}

export function hasActiveParticipantFilters(filters) {
  return Object.keys(normalizeParticipantFilters(filters)).length > 0;
}

export function hasParticipantFiltersForSession(state, sessionID) {
  return hasActiveParticipantFilters(participantFiltersForSession(state, sessionID));
}

export function setParticipantFilterState(filters, participantOrKey, state) {
  let key = typeof participantOrKey === 'string' ? participantOrKey : participantKey(participantOrKey);
  let next = { ...normalizeParticipantFilters(filters) };
  let normal = normalizeParticipantFilterState(state);
  if (!key)
    return next;
  if (normal === PARTICIPANT_FILTER_FULL)
    delete next[key];
  else
    next[key] = normal;
  return next;
}

export function nextParticipantFilterState(state) {
  let current = normalizeParticipantFilterState(state);
  if (current === PARTICIPANT_FILTER_FULL)
    return PARTICIPANT_FILTER_PARTIAL;
  if (current === PARTICIPANT_FILTER_PARTIAL)
    return PARTICIPANT_FILTER_NONE;
  return PARTICIPANT_FILTER_FULL;
}

export function frameParticipantKey(frame) {
  if (!frame || typeof frame !== 'object')
    return null;

  let id = typeof frame.authorID === 'string' ? frame.authorID.trim() : '';
  if (!id)
    return null;

  let authorType = typeof frame.authorType === 'string' ? frame.authorType.trim().toLowerCase() : '';
  if (authorType === 'user')
    return `user:${id}`;
  if (authorType === 'agent')
    return `agent:${id}`;

  // Legacy frames predating authorType are attributable from the type family.
  if (authorType === '') {
    let type = String(frame.type || '');
    if (USER_MESSAGE_TYPES.has(type))
      return `user:${id}`;
    if (AGENT_AUTHORED_TYPES.has(type))
      return `agent:${id}`;
  }

  return null;
}

export function isImportantParticipantFrame(frame) {
  if (!frame || typeof frame !== 'object')
    return false;

  let type = String(frame.type || '');
  if (IMPORTANT_FRAME_TYPES.has(type) || QUESTION_FRAME_TYPES.has(type))
    return true;

  // End-turn reports committed before the dedicated EndTurnToolFrame type won
  // the merge: the frame type stayed AgentMessage but turnReport marked it.
  return type === 'AgentMessage' && frame.content?.turnReport === true;
}

export function participantFilterStateForFrame(frame, filters) {
  let key = frameParticipantKey(frame);
  if (!key)
    return PARTICIPANT_FILTER_FULL;

  let source = filters && typeof filters === 'object' ? filters : {};
  return normalizeParticipantFilterState(source[key]);
}

export function participantFilterAllowsFrame(frame, filters) {
  let state = participantFilterStateForFrame(frame, filters);
  if (state === PARTICIPANT_FILTER_FULL)
    return true;
  if (state === PARTICIPANT_FILTER_NONE)
    return false;
  return isImportantParticipantFrame(frame);
}

export function filterParticipantFrames(frames, filters) {
  let list = Array.isArray(frames) ? frames : [];
  return list.filter((frame) => participantFilterAllowsFrame(frame, filters));
}
