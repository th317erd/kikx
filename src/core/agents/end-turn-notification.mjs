'use strict';

import { resolveAncestorChain, resolveCoordinatorCandidatesOnChain } from './coordinator-scope.mjs';
import { buildCoordinatorLookups } from './coordinator-resolution.mjs';
import { isCoordinatorRoleAgent } from './social-role-resolution.mjs';
import { postAgentSessionMessage } from '../tools/session-tool-helpers.mjs';

// Build the visible message the coordinator receives. The coordinator gets the
// stopped bot's completed summary plus an explicit validation obligation: the
// stop message is a signal to check the work, not proof that the work is done.
export function buildEndTurnNotice({ agentID, sessionID, summary, reason } = {}) {
  let bot = normalizeID(agentID) || '(unknown bot)';
  let session = normalizeID(sessionID) || '(unknown session)';
  let message = typeof summary === 'string' && summary.trim() !== ''
    ? summary.trim()
    : '(The bot ended its turn without a visible summary.)';
  let reasonLine = normalizeID(reason);

  return [
    `Bot ${bot} in session ${session} has stopped. It is either finished with its work, or needs assistance. Please check in on it. It finished its turn with the message:`,
    message,
    ...(reasonLine ? [ '', `Exit reason: ${reasonLine}` ] : []),
    '',
    'Coordinator validation required: prove that all of the bot\'s work is complete and that no gaps remain. Perform the checks needed, then list the hypotheticals, unknowns, impossible cases, not-thought-of cases, and edge cases that you tested or verified, with proof for each, as a bulleted list of all checks you performed. If you cannot prove a claim, steer the bot or resume the work.',
  ].join('\n');
}

// Find the nearest coordinator in the authority chain that is not the bot
// ending its turn, then post the notice into that coordinator's session. A bot
// that is already the highest coordinator has nobody above it to notify, so the
// operation is skipped entirely rather than messaging itself.
export async function notifyCoordinatorOfEndTurn({
  context = {},
  summary = '',
  details = '',
  reason = '',
  postMessage = postAgentSessionMessage,
} = {}) {
  let agentID = normalizeID(context.agent?.id);
  let session = context.session;
  let sessionID = normalizeID(session?.id);
  let body = normalizeID(summary) || normalizeID(details);
  let hasReason = normalizeID(reason) !== '';
  if (!agentID || !sessionID || (!body && !hasReason))
    return { posted: false, reason: 'missing-context' };

  let runtime = resolveFrameRuntime(context);
  if (!runtime)
    return { posted: false, reason: 'missing-frame-runtime' };

  // Owner Vision 2026-12-21 (§3.1.2): coordinator resolution is agent-level
  // (coordinator-flagged participants, ranked, walking ancestors). Find the next
  // coordinator candidate above the bot ending its turn — the bot's own session
  // first, then ancestors.
  let lookups = await buildCoordinatorLookups({
    sessionID,
    session,
    runtime,
    agentManager: context.agentManager || context.services?.agentManager || null,
  });
  let resolved = resolveCoordinatorCandidatesOnChain({
    sessionID,
    getSession: lookups.getSession,
    getAgent: lookups.getAgent,
    roleService: lookups.roleService,
    isCoordinatorRoleAgent,
    excludeAgentID: agentID,
    includeRepeatedAgents: true,
  });
  let candidates = resolved.chain;
  if (candidates.length === 0)
    return { posted: false, reason: 'no-parent-coordinator', coordinatorChain: candidates };

  let target = candidates[0];
  // Keep the notice in the child session where the coordinator is already a
  // participant. Promoting it to the furthest ancestor that happens to share
  // the same coordinator wakes that agent in the parent session and lets it
  // continue the child's work there, visibly merging parent and child work
  // (owner incident 2026-12-23: Kikx2 showed the child task's Molly work).

  let text = buildEndTurnNotice({ agentID, sessionID, summary: body, reason });
  let result = await postMessage({
    runtime,
    context,
    sessionID: target.sessionID,
    targetAgentID: target.agentID,
    text,
    sourceSessionID: sessionID,
    sourceFrameID: context.frame?.id || null,
    coordinatorNoticeKind: 'end-turn',
  });

  return {
    posted: true,
    coordinatorAgentID: target.agentID,
    coordinatorSessionID: target.sessionID,
    frameID: result?.frame?.id || null,
  };
}


// Build the notice sent to the agent that tried to use a failing agent
// (owner report 2026-12-22: MiMo was created with model "MiMo" and died with
// Ollama HTTP 404; Zav, the agent that created and dispatched it, was never
// woken with the error so it could not correct the model name and carry on).
export function buildAgentErrorNotice({ agentID, agentName, sessionID, errorMessage, reason = '' } = {}) {
  let botID = normalizeID(agentID) || '(unknown bot)';
  let botName = normalizeID(agentName);
  let botLabel = botName && botName !== botID ? `${botName} (${botID})` : botID;
  let session = normalizeID(sessionID) || '(unknown session)';
  let detail = typeof errorMessage === 'string' && errorMessage.trim() !== ''
    ? errorMessage.trim()
    : '(no error detail was recorded)';
  let reasonLine = normalizeID(reason);

  return [
    `Bot ${botLabel} in session ${session} FAILED before finishing its turn and did not complete its work.`,
    `Error: ${detail}`,
    ...(reasonLine ? [ '', `Exit reason: ${reasonLine}` ] : []),
    '',
    'You are the agent that tried to use this sub-agent. Please correct the cause (for example the model name or provider configuration), update the agent/session if needed, and then re-dispatch the assignment or carry on with the work. Do not wait for a completion notice — this failure is the notice.',
  ].join('\n');
}

function participantAgentIDsOf(session) {
  let out = [];
  for (let value of Array.isArray(session?.participantAgentIDs) ? session.participantAgentIDs : []) {
    let id = normalizeID(value);
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

// Resolve who must be woken when `agentID` fails in its session:
//   1. the agent that tried to use it — the triggering frame's agent author,
//      or the session creator (`createdByAgentID`);
//   2. otherwise the nearest non-self coordinator on the authority chain.
// For the creator/author, use the nearest session on the chain where they
// participate. A coordinator who also participates in the parent must be woken
// in the child session where the failing bot ran; promoting the notice to the
// parent would make that agent continue child work in the parent session.
export async function resolveAgentErrorNoticeTarget({
  context = {},
  agentID = '',
  sessionID = '',
  session = null,
  runtime = null,
  agentManager = null,
} = {}) {
  let failingAgentID = normalizeID(agentID) || normalizeID(context.agent?.id);
  let targetSessionID = normalizeID(sessionID) || normalizeID(session?.id) || normalizeID(context.session?.id);
  if (!targetSessionID || !runtime)
    return null;

  let lookups = await buildCoordinatorLookups({
    sessionID: targetSessionID,
    session: session || context.session || null,
    runtime,
    agentManager,
  });
  let chain = resolveAncestorChain(targetSessionID, lookups.getSession).chain || [];
  let currentSession = lookups.getSession(targetSessionID) || session || context.session || null;

  let actorIDs = [];
  let frame = context.frame || null;
  let authorID = normalizeID(frame?.authorID);
  if (frame?.authorType === 'agent' && authorID && authorID !== failingAgentID)
    actorIDs.push(authorID);
  let creatorID = normalizeID(currentSession?.createdByAgentID);
  if (creatorID && creatorID !== failingAgentID && !actorIDs.includes(creatorID))
    actorIDs.push(creatorID);

  for (let actorID of actorIDs) {
    let containingSessionID = '';
    for (let chainSessionID of chain) {
      let record = lookups.getSession(chainSessionID);
      if (participantAgentIDsOf(record).includes(actorID)) {
        containingSessionID = chainSessionID;
        break;
      }
    }
    if (containingSessionID) {
      return {
        targetAgentID: actorID,
        targetSessionID: containingSessionID,
        via: actorID === authorID ? 'author' : 'creator',
      };
    }
  }

  let resolved = resolveCoordinatorCandidatesOnChain({
    sessionID: targetSessionID,
    getSession: lookups.getSession,
    getAgent: lookups.getAgent,
    roleService: lookups.roleService,
    isCoordinatorRoleAgent,
    excludeAgentID: failingAgentID,
    includeRepeatedAgents: true,
  });
  let candidates = resolved.chain || [];
  if (candidates.length === 0)
    return null;

  let target = candidates[0];
  return { targetAgentID: target.agentID, targetSessionID: target.sessionID, via: 'coordinator' };
}

export async function notifyParentOfAgentError({
  context = {},
  agentID = '',
  agentName = '',
  sessionID = '',
  session = null,
  errorMessage = '',
  reason = 'provider-error',
  postMessage = postAgentSessionMessage,
} = {}) {
  let failingAgentID = normalizeID(agentID) || normalizeID(context.agent?.id);
  let failingSessionID = normalizeID(sessionID) || normalizeID(session?.id) || normalizeID(context.session?.id);
  if (!failingAgentID || !failingSessionID)
    return { posted: false, reason: 'missing-context' };

  let runtime = resolveFrameRuntime(context);
  if (!runtime)
    return { posted: false, reason: 'missing-frame-runtime' };

  let target = await resolveAgentErrorNoticeTarget({
    context,
    agentID: failingAgentID,
    sessionID: failingSessionID,
    session: session || context.session || null,
    runtime,
    agentManager: context.agentManager || context.services?.agentManager || null,
  });
  if (!target)
    return { posted: false, reason: 'no-parent' };

  let failingName = normalizeID(agentName) || normalizeID(context.agent?.name) || failingAgentID;
  let detail = errorMessage instanceof Error ? errorMessage.message : String(errorMessage || '');
  let text = buildAgentErrorNotice({
    agentID: failingAgentID,
    agentName: failingName,
    sessionID: failingSessionID,
    errorMessage: detail,
    reason,
  });
  let messageContext = {
    ...context,
    agent: { ...(context.agent || {}), id: failingAgentID, name: failingName },
    frame: context.frame || null,
  };
  let result = await postMessage({
    runtime,
    context: messageContext,
    agentManager: context.agentManager || context.services?.agentManager || null,
    sessionID: target.targetSessionID,
    targetAgentID: target.targetAgentID,
    text,
    sourceSessionID: failingSessionID,
    sourceFrameID: context.frame?.id || null,
  });

  return {
    posted: true,
    targetAgentID: target.targetAgentID,
    targetSessionID: target.targetSessionID,
    via: target.via,
    frameID: result?.frame?.id || null,
  };
}

function resolveFrameRuntime(context = {}) {
  if (context.frameRuntime)
    return context.frameRuntime;

  if (context.services?.frameRuntime)
    return context.services.frameRuntime;

  let appContext = context.services?.context || context.context;
  if (appContext?.has?.('frameRuntime') && typeof appContext.require === 'function')
    return appContext.require('frameRuntime');

  if (typeof appContext?.require === 'function') {
    try {
      return appContext.require('frameRuntime');
    } catch (_error) {}
  }

  return null;
}

function normalizeID(value) {
  return typeof value === 'string' ? value.trim() : '';
}
