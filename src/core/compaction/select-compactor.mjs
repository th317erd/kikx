'use strict';

// Compactor selection (P1, ruling R3).
//
// A pure function that chooses which agent performs a session's compaction, in
// the owner's four-step order:
//
//   1. the session's assigned compaction bot (`session.compactionAgentID`),
//   2. a user-designated compaction bot (the parallel top-3 crown list — see the
//      P3 TODO below),
//   3. the session coordinator (agent-level coordinator role, ranked),
//   4. the participant with the LARGEST effective context window.
//
// The compactor is chosen for *capability*, independent of the smallest-window
// trigger rule (R1): the trigger follows the smallest bot, while selection can
// move to a larger model.

import { resolveLocalCoordinatorAgentID } from '../agents/coordinator-scope.mjs';
import { isCoordinatorRoleAgent, roleHasAuthority } from '../agents/social-role-resolution.mjs';
import { resolveEffectiveContextWindow } from './effective-windows.mjs';
import { tagNumber } from '../tags/tag-definitions.mjs';

// Reasons returned in the result, one per rung plus the empty case.
export const COMPACTOR_REASON = {
  SESSION: 'session',
  ROLE: 'role',
  DESIGNATED: 'designated',
  COORDINATOR: 'coordinator',
  LARGEST: 'largest',
};

export function selectCompactor({
  session,
  participantAgentsWithMeta,
  agentManager,
  pluginRegistry,
  catalog,
  coordinatorAgentID = null,
  getSession = null,
  explicitRoleByID = null,
  roleService = null,
} = {}) {
  let participants = normalizeParticipants(participantAgentsWithMeta, { pluginRegistry, catalog });
  if (participants.length === 0)
    return { agentID: null, reason: null };

  let byID = new Map(participants.map((participant) => [ participant.id, participant ]));
  let explicitBlocksLegacy = (agentID) => {
    if (!(explicitRoleByID instanceof Map))
      return false;
    let resolved = explicitRoleByID.get(agentID);
    if (!resolved)
      return false;
    return !(resolved.roleID === 'compaction' || roleHasAuthority(resolved.role, 'compaction'));
  };

  // 1. Session-assigned compaction bot.
  let sessionCompactionAgentID = normalizeOptionalString(session?.compactionAgentID);
  if (sessionCompactionAgentID && byID.has(sessionCompactionAgentID))
    return { agentID: sessionCompactionAgentID, reason: COMPACTOR_REASON.SESSION };

  // 1b. Explicit social role: a participant bound to the `compaction` role (or
  // any custom role carrying the `compaction` authority). Explicit bindings
  // override legacy scores/crowns; unbound legacy bots still flow through the
  // score/designated rungs below via the role's legacy inference.
  if (explicitRoleByID instanceof Map) {
    let roleCandidates = participants
      .map((participant) => ({ ...participant, roleResolution: explicitRoleByID.get(participant.id) || null }))
      .filter((participant) => {
        let resolved = participant.roleResolution;
        return resolved && (resolved.roleID === 'compaction' || roleHasAuthority(resolved.role, 'compaction'));
      })
      .sort((a, b) => {
        let rankA = Number.isFinite(a.roleResolution.role?.rank) ? a.roleResolution.role.rank : -Infinity;
        let rankB = Number.isFinite(b.roleResolution.role?.rank) ? b.roleResolution.role.rank : -Infinity;
        if (rankA !== rankB)
          return rankB - rankA;
        let scoreDiff = tagNumber(agentTag(b.agent, 'compaction_score')) - tagNumber(agentTag(a.agent, 'compaction_score'));
        if (scoreDiff !== 0)
          return scoreDiff;
        return a.id.localeCompare(b.id);
      });
    if (roleCandidates.length > 0)
      return { agentID: roleCandidates[0].id, reason: COMPACTOR_REASON.ROLE };
  }

  // 2. Typed `compaction_score` tags on participants. Higher scores win; this
  // is the generic tag layer that replaces the old role-specific list when set.
  let tagged = participants
    .filter((participant) => !explicitBlocksLegacy(participant.id))
    .map((participant) => ({ ...participant, score: tagNumber(agentTag(participant.agent, 'compaction_score')) }))
    .filter((participant) => participant.score > 0)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  if (tagged.length > 0)
    return { agentID: tagged[0].id, reason: COMPACTOR_REASON.DESIGNATED };

  // 3. User-designated compaction bots (top-3, newest first). The list is the
  // parallel-but-independent crown clone: a rolling top-3 keyed on
  // `compactionCrownedClock`. `listCompactionBots()` is synchronous (the manager
  // keeps a refreshed in-memory snapshot), so selection stays a pure function.
  // The first entry that is a session participant wins.
  let designated = callListCompactionBots(agentManager);
  if (Array.isArray(designated)) {
    for (let agent of designated) {
      let agentID = normalizeOptionalString(agent?.id);
      if (agentID && byID.has(agentID) && !explicitBlocksLegacy(agentID))
        return { agentID, reason: COMPACTOR_REASON.DESIGNATED };
    }
  }

  // 4. The session coordinator (agent-level coordinator role, Vision §3.1.2).
  // The async caller resolves the tree-aware coordinator by rank and passes it
  // in; without one, the best-ranked coordinator-flagged participant here is
  // used. No coordinator => fall through to the largest window.
  let coordinatorID = normalizeOptionalString(coordinatorAgentID);
  if (!coordinatorID) {
    let participantIDs = participants.map((participant) => participant.id);
    let agentMap = new Map(participants.map((participant) => [ participant.id, participant.agent ]));
    coordinatorID = resolveLocalCoordinatorAgentID(
      { ...(session || {}), participantAgentIDs: participantIDs },
      participantIDs,
      agentMap,
      { roleService, isCoordinatorRoleAgent },
    );
  }
  if (coordinatorID && byID.has(coordinatorID))
    return { agentID: coordinatorID, reason: COMPACTOR_REASON.COORDINATOR };

  // 5. Largest effective window. Ties break by participant order (stable).
  let largest = null;
  for (let participant of participants) {
    if (largest == null || participant.window > largest.window)
      largest = participant;
  }

  return largest
    ? { agentID: largest.id, reason: COMPACTOR_REASON.LARGEST }
    : { agentID: null, reason: null };
}

// Rung 2 reads the manager's synchronous compaction-bot snapshot. Guard the call
// so a stub manager or a misbehaving implementation cannot break selection; an
// array result is authoritative, anything else means "no list".
function callListCompactionBots(agentManager) {
  try {
    let result = agentManager?.listCompactionBots?.();
    return Array.isArray(result) ? result : null;
  } catch (_error) {
    return null;
  }
}

function agentTag(agent, name) {
  let tags = Array.isArray(agent?.tags) ? agent.tags : [];
  let tag = tags.find((item) => item?.name === name && (!item.target_type || item.target_type === 'agent'));
  return tag?.value;
}

function normalizeParticipants(entries, { pluginRegistry, catalog } = {}) {
  let list = Array.isArray(entries) ? entries : [];
  let participants = [];

  for (let entry of list) {
    let agent = entry?.agent || entry;
    let id = normalizeOptionalString(agent?.id) || normalizeOptionalString(entry?.id);
    if (!id)
      continue;

    let window = normalizePositiveInteger(entry?.window);
    if (window == null) {
      let providerClass = entry?.providerClass || pluginRegistry?.getAgentProvider?.(agent?.pluginID) || null;
      window = resolveEffectiveContextWindow({ agent: agent || { id }, providerClass, catalog });
    }

    participants.push({ id, agent, window });
  }

  return participants;
}

function normalizePositiveInteger(value) {
  if (value == null)
    return null;

  let number = Number(value);
  if (!Number.isFinite(number) || number < 1)
    return null;

  return Math.trunc(number);
}

function normalizeOptionalString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}
