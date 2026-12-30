'use strict';

import {
  normalizeOptionalPromptString,
  normalizeStringArray,
} from './agent-normalizers.mjs';
import { isCoordinatorRoleAgent, resolveSocialRoleService } from '../agents/social-role-resolution.mjs';

export function normalizeMentions(mentions) {
  if (!mentions || typeof mentions !== 'object' || Array.isArray(mentions))
    return {};

  return mentions;
}

export function normalizeParticipantAgents(participantAgents, options = {}) {
  let participantAgentIDs = normalizeStringArray(options.participantAgentIDs);
  let coordinatorAgentID = normalizeOptionalPromptString(options.coordinatorAgentID);
  let selfAgentID = normalizeOptionalPromptString(options.selfAgentID);
  let byID = new Map();

  for (let participant of Array.isArray(participantAgents) ? participantAgents : []) {
    let id = normalizeOptionalPromptString(participant?.id || participant);
    if (!id)
      continue;

    byID.set(id, normalizeParticipantAgent(participant, {
      coordinatorAgentID,
      selfAgentID,
      roleService: options.roleService || null,
      sessionID: options.sessionID || null,
    }));
  }

  let orderedIDs = participantAgentIDs.slice();
  for (let id of byID.keys()) {
    if (!orderedIDs.includes(id))
      orderedIDs.push(id);
  }

  return orderedIDs.map((id) => byID.get(id) || normalizeParticipantAgent({ id }, {
    coordinatorAgentID,
    selfAgentID,
    roleService: options.roleService || null,
    sessionID: options.sessionID || null,
  }));
}

export function normalizeParticipantAgent(agent, options = {}) {
  let id = normalizeOptionalPromptString(agent?.id || agent);
  let name = normalizeOptionalPromptString(agent?.name || agent?.displayName || id);
  let pluginID = normalizeOptionalPromptString(agent?.pluginID || agent?.pluginId);
  // When the session's resolved primary coordinator is known, ONLY that
  // participant is the coordinator in this roster; a second coordinator-flagged
  // agent does not get the coordinator role in this session.
  let isCoordinator = options.coordinatorAgentID
    ? id === options.coordinatorAgentID
    : isCoordinatorRoleAgent({
      agent,
      agentID: id,
      sessionID: options.sessionID || null,
      roleService: options.roleService || null,
    });
  let item = {
    id,
    type: 'agent',
    name: name || id,
    isSelf: id === options.selfAgentID,
    isCoordinator,
  };

  if (pluginID)
    item.pluginID = pluginID;

  return item;
}

// Collect every party in the session for the coordinator/party-count rule
// (decision D3: parties include users). Agents come from the normalized roster;
// users come from `session.participantUserIDs` plus the triggering user frame.
export function collectPartyActors(context = {}) {
  let agents = normalizeParticipantAgents(context.participantAgents || context.sessionAgents, {
    participantAgentIDs: context.participantAgentIDs || context.session?.participantAgentIDs,
    coordinatorAgentID: context.coordinatorAgentID,
    selfAgentID: context.agent?.id,
    roleService: resolveSocialRoleService(context),
    sessionID: context.session?.id || null,
  });

  let users = normalizeStringArray(context.session?.participantUserIDs);
  let authorID = normalizeOptionalPromptString(context.frame?.authorID);
  if (context.frame?.authorType === 'user' && authorID && !users.includes(authorID))
    users.push(authorID);

  return { agents, users };
}

// Total party count counting both agents and users.
export function countParties(context = {}) {
  let { agents, users } = collectPartyActors(context);
  return agents.length + users.length;
}

// Whether more than one party is present. At 2+ parties a character-aware agent
// should defer to silence unless it genuinely adds value.
export function hasMultiparty(context = {}) {
  return countParties(context) >= 2;
}

// Whether the coordinator role applies: 3+ parties (decision D3).
export function hasCoordinatorParties(context = {}) {
  return countParties(context) >= 3;
}

export function isCoordinatedMentionTarget(context = {}) {
  if (context.frame?.coordinated !== true)
    return false;

  let agentID = normalizeOptionalPromptString(context.agent?.id);
  if (!agentID)
    return false;

  if (normalizeStringArray(context.frame?.recipients).includes(agentID))
    return true;

  let mentions = normalizeMentions(context.mentions || context.frame?.mentions);
  return Object.prototype.hasOwnProperty.call(mentions, agentID);
}

export function resolveParticipantName(context = {}, actorID = '') {
  let id = normalizeOptionalPromptString(actorID);
  if (!id)
    return '';

  for (let agent of normalizeParticipantAgents(context.participantAgents || context.sessionAgents, {
    participantAgentIDs: context.participantAgentIDs || context.session?.participantAgentIDs,
    coordinatorAgentID: context.coordinatorAgentID,
    selfAgentID: context.agent?.id,
    roleService: resolveSocialRoleService(context),
    sessionID: context.session?.id || null,
  })) {
    if (agent.id === id)
      return agent.name || '';
  }

  return '';
}
