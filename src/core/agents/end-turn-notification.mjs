'use strict';

import { resolveCoordinatorCandidatesOnChain } from './coordinator-scope.mjs';
import { buildCoordinatorLookups } from './coordinator-resolution.mjs';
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
    excludeAgentID: agentID,
    includeRepeatedAgents: true,
  });
  let candidates = resolved.chain;
  if (candidates.length === 0)
    return { posted: false, reason: 'no-parent-coordinator', coordinatorChain: candidates };

  let target = candidates[0];
  // A coordinator that also holds the same role in an ancestor session belongs
  // to that ancestor, not to a child-scoped run. Without this, a child worker
  // wakes the parent coordinator inside the child, and the parent session never
  // gets the completion notice it is waiting for.
  target = candidates.filter((entry) => entry.agentID === target.agentID).at(-1) || target;

  let text = buildEndTurnNotice({ agentID, sessionID, summary: body, reason });
  let result = await postMessage({
    runtime,
    context,
    sessionID: target.sessionID,
    targetAgentID: target.agentID,
    text,
    sourceSessionID: sessionID,
    sourceFrameID: context.frame?.id || null,
  });

  return {
    posted: true,
    coordinatorAgentID: target.agentID,
    coordinatorSessionID: target.sessionID,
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
