'use strict';

// Owner Vision 2026-12-21 (§3.3): a subordinate's completed todo notifies the
// nearest coordinator automatically so its coordinator prompting can verify the
// work and push back when it is incomplete, undone, or untested. Same plumbing
// as end-turn-notification (agent-level coordinator resolution + session
// message), best-effort at the call site.

import { resolveNextCoordinatorFor } from './coordinator-resolution.mjs';
import { postAgentSessionMessage } from '../tools/session-tool-helpers.mjs';

export function buildTodoCompleteNotice({ agentID, sessionID, item } = {}) {
  let bot = normalizeID(agentID) || '(unknown bot)';
  let session = normalizeID(sessionID) || '(unknown session)';
  let title = typeof item?.title === 'string' && item.title.trim() !== ''
    ? item.title.trim()
    : '(untitled todo)';
  let lines = [
    `Bot ${bot} in session ${session} completed TODO item "${title}" (id: ${item?.id || 'unknown'}).`,
  ];

  let notes = normalizeID(item?.notes);
  if (notes !== '') lines.push(`Notes: ${notes}`);
  let definitionOfDone = normalizeID(item?.definitionOfDone);
  if (definitionOfDone !== '') lines.push(`Definition of done: ${definitionOfDone}`);
  let requiredProof = normalizeID(item?.requiredProof);
  if (requiredProof !== '') lines.push(`Required proof: ${requiredProof}`);
  let proof = normalizeID(item?.proof);
  if (proof !== '') lines.push(`Recorded proof: ${proof}`);

  lines.push(
    '',
    'Coordinator validation required: verify this completed work with evidence (run or inspect the checks yourself where needed). If the item is incomplete, undone, or untested — or its recorded proof does not satisfy its definition of done — push back: reopen the todo item or send follow-up work, and do not accept the claim without proof.',
  );
  return lines.join('\n');
}

export async function notifyCoordinatorOfTodoComplete({
  context = {},
  agentID = '',
  session = null,
  runtime = null,
  agentManager = null,
  item = null,
  postMessage = postAgentSessionMessage,
} = {}) {
  let actorID = normalizeID(agentID) || normalizeID(context.agent?.id);
  let currentSession = session || context.session || null;
  let sessionID = normalizeID(currentSession?.id);
  if (!actorID || !sessionID || !item)
    return { posted: false, reason: 'missing-context' };

  let frameRuntime = runtime
    || context.frameRuntime
    || context.services?.frameRuntime
    || null;
  if (!frameRuntime)
    return { posted: false, reason: 'missing-frame-runtime' };

  let manager = agentManager
    || context.agentManager
    || context.services?.agentManager
    || null;

  let resolved = await resolveNextCoordinatorFor({
    sessionID,
    excludeAgentID: actorID,
    session: currentSession,
    runtime: frameRuntime,
    agentManager: manager,
  });
  let target = resolved.target;
  if (!target)
    return { posted: false, reason: 'no-coordinator' };

  let text = buildTodoCompleteNotice({ agentID: actorID, sessionID, item });
  let result = await postMessage({
    runtime: frameRuntime,
    context,
    agentManager: manager,
    sessionID: target.sessionID,
    targetAgentID: target.agentID,
    text,
    sourceSessionID: sessionID,
    sourceFrameID: context.frame?.id || null,
    coordinatorNoticeKind: 'todo-complete',
  });

  return {
    posted: true,
    coordinatorAgentID: target.agentID,
    coordinatorSessionID: target.sessionID,
    frameID: result?.frame?.id || null,
  };
}

function normalizeID(value) {
  return typeof value === 'string' ? value.trim() : '';
}
