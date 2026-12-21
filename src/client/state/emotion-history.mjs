'use strict';

// What state the character should be in for a given agent, given that agent's
// persisted frames.
//
// Why this exists at all: the live thinking buffer is emptied the moment a turn
// ends (that is its job — it drives the live-text window). The owner's contract
// is that the CHARACTER persists between turns showing the last mood, so its
// state cannot come from the live buffer. It comes from the frames the agent
// actually committed, each of which carries `authorID` and, for progress, the
// {mood, moodWord} the agent reported.
//
// The rules, in precedence order, all applied to frames authored by THIS agent:
//
//   1. Turn end (`EndTurnToolFrame`, or an AgentMessage with turnReport) puts
//      the character to 'sleeping'. Checked before any mood, because a turn
//      report can inherit the last update's mood and inheriting it must not keep
//      the character awake.
//   2. A progress/agent frame that carries a mood sets the character to that
//      mood — this is what wakes it up at the start of the next turn.
//   3. A frame that carries no mood leaves the last known mood alone. A closing
//      message is not evidence of a mood change.
//
// No frames at all → the default face, so an agent that has not reported yet
// still has something to show.

import { DEFAULT_EMOTION_ID, mapEmotionForMood } from '../../shared/emotion-states.mjs';

const TURN_END_STATE_ID = mapEmotionForMood({ phase: 'end' });

// A frame that ends the turn. Mirrors the contract in
// `frameEmotionStateID` (kikx-frame-item-helpers.mjs): EndTurnToolFrame, or an
// AgentMessage flagged as the turn report. Kept here as an explicit predicate
// rather than inferred from a mapping result, so the reason a character sleeps
// is in the code the rack reads.
export function isTurnEndFrame(frame) {
  if (!frame)
    return false;
  return frame.type === 'EndTurnToolFrame'
    || (frame.type === 'AgentMessage' && frame.content?.turnReport === true);
}

// The mood a frame reports, or null when it reports none.
function moodOf(frame) {
  let content = frame?.content || {};
  let hasMood = Number.isFinite(content.mood);
  let hasWord = typeof content.moodWord === 'string' && content.moodWord.trim() !== '';
  if (!hasMood && !hasWord)
    return null;
  return {
    mood: hasMood ? content.mood : undefined,
    moodWord: hasWord ? content.moodWord : undefined,
  };
}

// Frames are committed in order, so the LAST matching frame wins.
export function emotionStateForAgent(frames = [], agentID = '') {
  let id = typeof agentID === 'string' ? agentID : '';
  let list = Array.isArray(frames) ? frames : [];

  let state = '';
  for (let frame of list) {
    if (!frame || frame.deleted === true)
      continue;

    // Only this agent's frames describe this agent's mood. A coordinator's
    // report must not put another agent's character to sleep.
    let frameAgent = frame.authorID || frame.content?.agentID || '';
    if (id && frameAgent !== id)
      continue;
    if (!id && !frameAgent)
      continue;

    if (isTurnEndFrame(frame)) {
      state = TURN_END_STATE_ID;
      continue;
    }

    if (frame.type !== 'AgentProgress' && frame.type !== 'AgentMessage')
      continue;

    let mood = moodOf(frame);
    if (!mood)
      continue; // no evidence of a mood change; keep what we had
    state = mapEmotionForMood(mood);
  }

  return state || DEFAULT_EMOTION_ID;
}

// Every agent that should have a character on screen: the ones with a live
// thinking entry, plus the ones whose persisted frames show a recent emotion
// (so the character survives the turn boundary).
//
// `live` entries win on name/text because they are the fresher copy.
export function characterAgents(live = [], frames = [], sessionID = '') {
  let list = Array.isArray(live) ? live : [];
  let out = [];
  let seen = new Set();

  for (let entry of list) {
    if (!entry?.id || seen.has(entry.id))
      continue;
    seen.add(entry.id);
    out.push(entry);
  }

  for (let frame of Array.isArray(frames) ? frames : []) {
    if (!frame || frame.deleted === true)
      continue;
    if (sessionID && frame.sessionID && frame.sessionID !== sessionID)
      continue;

    let agentID = frame.authorID || '';
    if (!agentID || seen.has(agentID))
      continue;

    let state = emotionStateForAgent(frames, agentID);
    // An agent whose frames say nothing about a mood and that is not thinking
    // right now has no reason to occupy the rack.
    if (state === DEFAULT_EMOTION_ID)
      continue;

    seen.add(agentID);
    out.push({
      id: agentID,
      agentID,
      sessionID: frame.sessionID || sessionID,
      name: frame.authorDisplayName || agentID,
      text: '',
    });
  }

  return out;
}
