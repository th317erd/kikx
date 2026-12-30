'use strict';

import {
  normalizeRoleID,
  normalizeStringArray,
  roleHasAuthority,
} from './role.mjs';
import { normalizeString, resolveContextService } from './context.mjs';

export async function loadSelectionAgents(appContext, query = {}) {
  let sessionID = normalizeString(query.sessionID ?? query.session_id);
  let agentManager = resolveContextService(appContext, 'agentManager');
  if (Array.isArray(query.agents)) {
    let out = [];
    for (let raw of query.agents) {
      if (typeof raw === 'string') {
        let agentID = normalizeString(raw);
        let agent = null;
        if (agentID && typeof agentManager?.getAgent === 'function') {
          try {
            agent = await agentManager.getAgent(agentID);
          } catch {}
        }
        out.push(agent || { id: agentID, name: agentID });
      } else {
        out.push(raw);
      }
    }
    return out;
  }
  if (sessionID) {
    let runtime = resolveContextService(appContext, 'frameRuntime');
    let session = runtime?.getSession?.(sessionID) || null;
    if (!session && typeof runtime?.frameStore?.loadSession === 'function') {
      try {
        session = await runtime.frameStore.loadSession(sessionID);
      } catch {
        session = null;
      }
    }
    let ids = Array.isArray(session?.participantAgentIDs) ? session.participantAgentIDs : [];
    let agents = [];
    for (let rawID of ids) {
      let agentID = normalizeString(rawID);
      if (!agentID)
        continue;
      let agent = null;
      if (typeof agentManager?.getAgent === 'function') {
        try {
          agent = await agentManager.getAgent(agentID);
        } catch {}
      }
      agents.push(agent || { id: agentID, name: agentID });
    }
    return agents;
  }

  if (typeof agentManager?.listAgents === 'function') {
    try {
      let list = await agentManager.listAgents({ limit: 10000 });
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }
  return [];
}

export async function selectAgentsByRole({ appContext, query = {}, resolveRole }) {
  let sessionID = normalizeString(query.sessionID ?? query.session_id);
  let roleID = normalizeRoleID(query.roleID ?? query.role_id ?? query.role);
  let authority = query.authority == null
    ? null
    : (Array.isArray(query.authority)
      ? normalizeStringArray(query.authority, 'authority')
      : normalizeStringArray([ query.authority ], 'authority'));
  let includeInactive = query.includeInactive === true;
  let agents = await loadSelectionAgents(appContext, { ...query, sessionID });
  let results = [];

  for (let raw of agents) {
    let agent = typeof raw === 'string' ? { id: raw, name: raw } : raw;
    let agentID = normalizeString(agent?.id ?? agent?.agentID);
    if (!agentID)
      continue;
    if (!includeInactive && agent?.enabled === false)
      continue;
    let resolved = resolveRole({ sessionID, agentID, agent, legacyFallback: query.legacyFallback });
    if (!resolved.role)
      continue;
    if (roleID && resolved.role.id !== roleID)
      continue;
    if (authority && !roleHasAuthority(resolved.role, authority))
      continue;
    results.push({
      agentID,
      id: agentID,
      name: typeof agent?.name === 'string' && agent.name.trim() ? agent.name.trim() : agentID,
      roleID: resolved.role.id,
      roleName: resolved.role.name,
      rank: resolved.role.rank,
      authority: [ ...resolved.role.authority ],
      source: resolved.source,
      enabled: agent?.enabled !== false,
    });
  }

  results.sort((a, b) => {
    let rankA = Number.isFinite(a.rank) ? a.rank : -Infinity;
    let rankB = Number.isFinite(b.rank) ? b.rank : -Infinity;
    if (rankA !== rankB)
      return rankB - rankA;
    return a.name.localeCompare(b.name) || a.agentID.localeCompare(b.agentID);
  });
  return results;
}
