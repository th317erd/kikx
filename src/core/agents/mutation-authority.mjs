'use strict';

// Mutation authority: an agent may modify itself, or a coordinator-flagged
// agent may modify agents in a session it coordinates (a participant session on
// the target session's ancestor chain). Upstream coordinators (coordinator
// candidates of strict ancestor sessions) are protected from below.
//
// Owner Vision 2026-12-21 (§3.1.2): coordinator status is agent-level
// (`isCoordinator`), authority flows down the tree.

import {
  hasCoordinatorAuthority,
  normalizeID,
  participantAgentIDsOf,
  resolveAncestorChain,
} from './coordinator-scope.mjs';
import { buildCoordinatorLookups } from './coordinator-resolution.mjs';
import { isCoordinatorRoleAgent } from './social-role-resolution.mjs';

export function checkAgentMutationAllowed(options = {}) {
  let actorAgentID = normalizeID(options.actorAgentID);
  let targetAgentID = normalizeID(options.targetAgentID);
  let currentSessionID = normalizeID(options.currentSessionID);
  let getSession = options.getSession;
  let getAgent = options.getAgent;

  if (!actorAgentID || !targetAgentID)
    return { allowed: false, reason: 'missing-agent' };

  if (actorAgentID === targetAgentID)
    return { allowed: true, reason: 'self' };

  if (!currentSessionID)
    return { allowed: false, reason: 'missing-session' };

  let authority = hasCoordinatorAuthority({
    agentID: actorAgentID,
    targetSessionID: currentSessionID,
    getSession,
    getAgent,
    roleService: options.roleService || null,
    isCoordinatorRoleAgent,
  });

  if (!authority.allowed)
    return { allowed: false, reason: 'not-coordinator' };

  let session = getSession instanceof Map
    ? getSession.get(currentSessionID)
    : typeof getSession === 'function'
      ? getSession(currentSessionID)
      : null;
  let participants = participantAgentIDsOf(session);

  if (!participants.includes(targetAgentID))
    return { allowed: false, reason: 'not-in-session' };

  // Upstream coordinators: a coordinator-flagged participant of a STRICT
  // ancestor session is above this actor and may not be modified from below.
  let walk = resolveAncestorChain(currentSessionID, getSession);
  for (let index = 1; index < walk.chain.length; index += 1) {
    let ancestor = getSession(walk.chain[index]);
    let ancestorParticipants = participantAgentIDsOf(ancestor);
    if (!ancestorParticipants.includes(targetAgentID))
      continue;

    let targetAgent = typeof getAgent === 'function' ? getAgent(targetAgentID) : null;
    if (isCoordinatorRoleAgent({
      agent: targetAgent,
      agentID: targetAgentID,
      sessionID: walk.chain[index],
      roleService: options.roleService || null,
    }))
      return { allowed: false, reason: 'upstream-coordinator' };
  }

  return { allowed: true, reason: 'coordinator-descendant' };
}

export function assertAgentMutationAllowed(options = {}) {
  let result = checkAgentMutationAllowed(options);
  if (!result.allowed) {
    let actor = normalizeID(options.actorAgentID) || '(unknown)';
    let target = normalizeID(options.targetAgentID) || '(unknown)';
    throw new Error(`Mutation refused: ${actor} may not modify ${target} (${result.reason})`);
  }

  return result;
}

export async function checkAgentMutationAllowedForSession(options = {}) {
  let { actorAgentID, targetAgentID, session, runtime } = options;

  if (!runtime || !session)
    return { allowed: false, reason: 'missing-session' };

  let agentManager = options.agentManager || null;
  let lookups = await buildCoordinatorLookups({
    sessionID: normalizeID(session?.id),
    session,
    runtime,
    agentManager,
  });

  return checkAgentMutationAllowed({
    actorAgentID,
    targetAgentID,
    currentSessionID: normalizeID(session?.id),
    getSession: lookups.getSession,
    getAgent: lookups.getAgent,
    roleService: lookups.roleService,
  });
}

