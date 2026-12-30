'use strict';

// Async bridge between the pure coordinator resolver (coordinator-scope.mjs)
// and the runtime's session/agent stores.
//
// `coordinator-scope.mjs` stays pure: it reads sessions and agents through
// synchronous lookups. Runtime call sites are async and hold a `runtime`
// (FrameRuntime) and an `agentManager`; this module walks the ancestor chain
// and loads the participant agents into Maps, then exposes the same lookups to
// the pure resolver.

import {
  COORDINATOR_MAX_ANCESTOR_DEPTH,
  hasCoordinatorAuthority,
  normalizeID,
  resolveCoordinatorCandidatesOnChain,
  resolveSessionCoordinator,
} from './coordinator-scope.mjs';
import { resolveService } from '../runtime/frame-runtime-normalize.mjs';
import { isCoordinatorRoleAgent, resolveSocialRoleService } from './social-role-resolution.mjs';

export { COORDINATOR_MAX_ANCESTOR_DEPTH };

/** Resolve an agent manager from an explicit option, runtime services, or context. */
export function resolveAgentManager(runtime, agentManager = null) {
  if (agentManager)
    return agentManager;

  let services = runtime?.services || {};
  let resolved = resolveService(services, 'agentManager');
  if (resolved)
    return resolved;

  if (typeof services?.context?.require === 'function') {
    try {
      return services.context.require('agentManager');
    } catch (_error) {
      // fall through
    }
  }

  return null;
}

async function loadSession(runtime, sessionID) {
  if (typeof runtime?.getSession === 'function') {
    let found = runtime.getSession(sessionID);
    if (found)
      return found;
  }

  if (runtime?.sessions?.get?.(sessionID)?.session)
    return runtime.sessions.get(sessionID).session;

  if (typeof runtime?.ensureSessionEntry === 'function') {
    try {
      let entry = await runtime.ensureSessionEntry(sessionID, { loadFrames: false });
      if (entry?.session)
        return entry.session;
    } catch (_error) {
      // Fall through to the read-only lookup below.
    }
  }

  if (typeof runtime?.frameStore?.loadSession === 'function') {
    try {
      return await runtime.frameStore.loadSession(sessionID);
    } catch (_error) {
      return null;
    }
  }

  return null;
}

/**
 * Load the session chain for `session` (nearest first, including itself).
 * Returns a Map of sessionID -> session record. Mirrors the historical
 * end-turn-notification loader.
 */
export async function loadSessionChain(runtime, session) {
  let sessions = new Map();
  let current = normalizeID(session?.id);
  let seen = new Set();

  if (current && session)
    sessions.set(current, session);

  for (let depth = 0; current && depth < COORDINATOR_MAX_ANCESTOR_DEPTH; depth += 1) {
    if (seen.has(current))
      break;

    seen.add(current);

    if (!sessions.has(current)) {
      let loaded = await loadSession(runtime, current);
      if (loaded)
        sessions.set(current, loaded);
    }

    let record = sessions.get(current);
    if (!record)
      break;

    current = normalizeID(record.parentSessionID || record.parentSessionId);
  }

  return sessions;
}

async function loadAgentMap({ agentManager, agentIDs = [] }) {
  let byID = new Map();
  let ids = [ ...new Set((Array.isArray(agentIDs) ? agentIDs : [])
    .map((id) => normalizeID(id))
    .filter(Boolean)) ];

  if (!agentManager || typeof agentManager.getAgent !== 'function' || ids.length === 0)
    return byID;

  let loaded = await Promise.all(ids.map(async (id) => {
    try {
      return await agentManager.getAgent(id);
    } catch (_error) {
      return null;
    }
  }));

  for (let agent of loaded) {
    if (agent?.id)
      byID.set(agent.id, agent);
  }

  return byID;
}

/**
 * Build synchronous lookups for coordinator resolution from async stores.
 *
 * Options:
 *   sessionID / session — the session to resolve for (either is enough when the
 *                         session record is already in hand)
 *   runtime             — FrameRuntime (for sessions/ancestors)
 *   agentManager        — AgentManager (defaults to runtime.services.agentManager)
 *   getSession/getAgent — explicit synchronous lookups (tests / preloaded maps)
 *
 * Returns `{ getSession, getAgent, sessions, agents, resolution }`.
 */
export async function buildCoordinatorLookups({
  sessionID = '',
  session = null,
  runtime = null,
  agentManager = null,
  getSession = null,
  getAgent = null,
  roleService = null,
  services = null,
  context = null,
  maxDepth = undefined,
} = {}) {
  let sessionLookup = getSession;

  if (typeof sessionLookup !== 'function' || sessionLookup instanceof Map) {
    let sessions = new Map();
    if (sessionLookup instanceof Map) {
      sessions = sessionLookup;
    } else {
      let startSession = session || (sessionID ? await loadSession(runtime, sessionID) : null);
      if (runtime && startSession) {
        let loaded = await loadSessionChain(runtime, startSession);
        for (let [ id, record ] of loaded)
          sessions.set(id, record);
      } else if (startSession?.id) {
        sessions.set(startSession.id, startSession);
      }
    }
    sessionLookup = (id) => sessions.get(id) || null;
  }

  let agentLookup = getAgent;
  if (typeof agentLookup !== 'function' && !(agentLookup instanceof Map)) {
    let agentMap = agentLookup || null;
    if (!agentMap) {
      // Gather every participant id across the resolved chain, then load them.
      let ids = new Set();
      let current = normalizeID(sessionID) || normalizeID(session?.id);
      let seen = new Set();
      while (current && !seen.has(current)) {
        seen.add(current);
        let record = sessionLookup(current);
        if (!record)
          break;
        for (let id of record.participantAgentIDs || [])
          ids.add(id);
        current = normalizeID(record.parentSessionID || record.parentSessionId);
      }
      agentMap = await loadAgentMap({
        agentManager: resolveAgentManager(runtime, agentManager),
        agentIDs: [ ...ids ],
      });
    }
    agentLookup = (id) => agentMap.get(id) || null;
  } else if (agentLookup instanceof Map) {
    let map = agentLookup;
    agentLookup = (id) => map.get(id) || null;
  }

  let effectiveSessionID = normalizeID(sessionID) || normalizeID(session?.id);
  let effectiveRoleService = roleService || resolveSocialRoleService(runtime, agentManager, services, context);
  let resolution = resolveSessionCoordinator({
    sessionID: effectiveSessionID,
    getSession: sessionLookup,
    getAgent: agentLookup,
    roleService: effectiveRoleService,
    isCoordinatorRoleAgent,
    maxDepth,
  });

  return {
    getSession: sessionLookup,
    getAgent: agentLookup,
    roleService: effectiveRoleService,
    resolution,
  };
}

/** Resolve the session's coordinator (async stores -> pure resolver). */
export async function resolveSessionCoordinatorFor(options = {}) {
  let { resolution } = await buildCoordinatorLookups(options);
  return resolution;
}

/** Async authority check for a tool/command actor. */
export async function hasCoordinatorAuthorityFor({
  agentID,
  targetSessionID,
  session = null,
  runtime = null,
  agentManager = null,
  getSession = null,
  getAgent = null,
} = {}) {
  let { getSession: sessionLookup, getAgent: agentLookup, roleService } = await buildCoordinatorLookups({
    sessionID: targetSessionID,
    session,
    runtime,
    agentManager,
    getSession,
    getAgent,
  });

  return hasCoordinatorAuthority({
    agentID,
    targetSessionID,
    getSession: sessionLookup,
    getAgent: agentLookup,
    roleService,
    isCoordinatorRoleAgent,
  });
}

/**
 * The next coordinator on the chain for a bot ending its turn: every ranked
 * coordinator candidate, nearest session first, excluding the bot itself.
 */
export async function resolveNextCoordinatorFor({
  sessionID,
  excludeAgentID = '',
  session = null,
  runtime = null,
  agentManager = null,
  getSession = null,
  getAgent = null,
} = {}) {
  let lookups = await buildCoordinatorLookups({
    sessionID,
    session,
    runtime,
    agentManager,
    getSession,
    getAgent,
  });

  let resolved = resolveCoordinatorCandidatesOnChain({
    sessionID: normalizeID(sessionID) || normalizeID(session?.id),
    getSession: lookups.getSession,
    getAgent: lookups.getAgent,
    roleService: lookups.roleService,
    isCoordinatorRoleAgent,
    excludeAgentID,
  });

  return {
    target: resolved.chain[0] || null,
    chain: resolved.chain,
    ancestors: resolved.ancestors,
  };
}
