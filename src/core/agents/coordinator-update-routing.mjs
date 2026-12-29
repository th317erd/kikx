'use strict';

// Owner Vision 2026-12-21 (R4): Questions and Updates ALL go through the
// coordinator first. Subordinate Update frames (AgentProgress / EndTurn
// summaries) are stamped `coordinatorRouted` so the user's Inbox facet hides
// them; the coordinator receives a notice and summarizes team progress into one
// consolidated update for the user.

import { resolveNextCoordinatorFor } from './coordinator-resolution.mjs';
import { postAgentSessionMessage } from '../tools/session-tool-helpers.mjs';

export async function resolveCoordinatorUpdateTarget({
  context = {},
  agentID = '',
  sessionID = '',
  runtime = null,
  agentManager = null,
} = {}) {
  let actorID = normalizeID(agentID) || normalizeID(context.agent?.id);
  let resolvedSessionID = normalizeID(sessionID) || normalizeID(context.session?.id);
  let frameRuntime = runtime || context.frameRuntime || context.services?.frameRuntime || null;
  if (!actorID || !resolvedSessionID || !frameRuntime)
    return null;

  try {
    let resolved = await resolveNextCoordinatorFor({
      sessionID: resolvedSessionID,
      excludeAgentID: actorID,
      session: context.session || { id: resolvedSessionID },
      runtime: frameRuntime,
      agentManager: agentManager || context.agentManager || context.services?.agentManager || null,
    });
    return resolved?.target || null;
  } catch (_error) {
    return null;
  }
}

export function markCoordinatorRoutedContent(content = {}, target) {
  if (!target?.agentID)
    return content;
  return {
    ...content,
    coordinatorRouted: true,
    coordinatorAgentID: target.agentID,
    coordinatorSessionID: target.sessionID,
  };
}

export async function stampCoordinatorRoutedFrame(context = {}, frame = null) {
  if (!frame || (frame.type !== 'EndTurnToolFrame' && frame.type !== 'AgentProgress'))
    return frame;
  let authorID = normalizeID(frame.authorID) || normalizeID(context.agent?.id);
  let sessionID = normalizeID(context.session?.id) || normalizeID(frame.sessionID);
  let target = await resolveCoordinatorUpdateTarget({ context, agentID: authorID, sessionID });
  if (!target || (authorID && authorID === target.agentID))
    return frame;
  return { ...frame, content: markCoordinatorRoutedContent(frame.content || {}, target) };
}

export function buildProgressUpdateNotice({ agentID, sessionID, text, summary } = {}) {
  let bot = normalizeID(agentID) || '(unknown bot)';
  let session = normalizeID(sessionID) || '(unknown session)';
  let headline = typeof summary === 'string' && summary.trim() !== ''
    ? summary.trim()
    : (typeof text === 'string' && text.trim() !== '' ? text.trim() : '(no text)');
  let lines = [
    `Bot ${bot} in session ${session} posted a progress update:`,
    headline,
  ];
  if (typeof summary === 'string' && summary.trim() !== ''
    && typeof text === 'string' && text.trim() !== '' && text.trim() !== summary.trim())
    lines.push('', text.trim());
  lines.push(
    '',
    'This update is coordinator-routed: do not relay the raw worker update to the user. Verify the claim if it matters and summarize your team\'s progress into ONE consolidated update for the user.',
  );
  return lines.join('\n');
}

export async function notifyCoordinatorOfProgressUpdate({
  context = {},
  agentID = '',
  sessionID = '',
  text = '',
  summary = '',
  target = null,
  runtime = null,
  agentManager = null,
  postMessage = postAgentSessionMessage,
} = {}) {
  let frameRuntime = runtime || context.frameRuntime || context.services?.frameRuntime || null;
  let resolvedTarget = target || await resolveCoordinatorUpdateTarget({
    context,
    agentID,
    sessionID,
    runtime: frameRuntime,
    agentManager,
  });
  if (!frameRuntime || !resolvedTarget?.agentID)
    return { posted: false, reason: 'no-coordinator' };

  let noticeText = buildProgressUpdateNotice({ agentID, sessionID, text, summary });
  let result = await postMessage({
    runtime: frameRuntime,
    context,
    agentManager: agentManager || context.agentManager || context.services?.agentManager || null,
    sessionID: resolvedTarget.sessionID,
    targetAgentID: resolvedTarget.agentID,
    text: noticeText,
    sourceSessionID: sessionID,
    sourceFrameID: context.frame?.id || null,
    coordinatorNoticeKind: 'progress',
  });
  return {
    posted: true,
    coordinatorAgentID: resolvedTarget.agentID,
    coordinatorSessionID: resolvedTarget.sessionID,
    frameID: result?.frame?.id || null,
  };
}

function normalizeID(value) {
  return typeof value === 'string' ? value.trim() : '';
}
