'use strict';

// Coordinator resolution across the session tree, and the authority predicate
// derived from it.
//
// THE RULE (owner Vision 2026-12-21, §3.1.2 — agent-level coordinator role):
//
//   1. A session's coordinator is the highest-ranked participant whose agent
//      record carries the coordinator flag (`isCoordinator === true`):
//        candidates = participants.filter(isCoordinator)
//        sorted by agentRank (leadership_score descending, crown/master order),
//        tie-breaker: earliest createdAt (then id for determinism).
//      Picking one is purely derived — nothing is written to the session.
//   2. If the session has no coordinator-flagged participant, walk up to the
//      parent session, repeat, and continue upward until the closest
//      coordinator is found.
//   3. If no session on the chain has one, the answer is null (`none`) — there
//      is NO forced promotion of an arbitrary participant. A session of only
//      worker characters is legal and has no coordinator.
//
// The session-level `coordinatorAgentID` pointer is retired. Authority still
// flows DOWN the tree: a coordinator-flagged agent participating in a session
// may act on that session and every descendant of it, whether or not it
// participates in the descendant.
//
// ---------------------------------------------------------------------------
// Two walks that look alike and are not
// ---------------------------------------------------------------------------
// The predicate below walks UP from the *target* session, checking whether the
// actor participates in any session on that chain. The near-identical-looking
// `resolveVisibleSessionIDs` (src/core/questions/question-dedupe.mjs:120)
// computes the DESCENDANTS of a viewer, and `visibleOwnerIDsFor`
// (src/core/ownership/session-ownership.mjs) walks up from a *viewer* for the
// ownership rule. Both are the opposite direction from what authority needs.
//
// ---------------------------------------------------------------------------
// Purity
// ---------------------------------------------------------------------------
// Every function takes lookups (`getSession`, `getAgent`) and reads facts off
// the records; nothing here reaches into a store. Callers load agents into a
// synchronously-readable map (see coordinator-resolution.mjs) or pass direct
// lookups. `getAgent(id)` returns an agent-like record:
//   { id, isCoordinator, enabled, createdAt, tags?, crownedAt?, crownedClock? }

// ---------------------------------------------------------------------------
// Small normalizers (local; this module imports nothing)
// ---------------------------------------------------------------------------

/** A trimmed non-empty string, or ''. */
export function normalizeID(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** A de-duplicated list of trimmed non-empty strings, order preserved. */
export function normalizeIDList(values) {
  let list = [];

  for (let value of Array.isArray(values) ? values : []) {
    let id = normalizeID(value);
    if (id && !list.includes(id))
      list.push(id);
  }

  return list;
}

/** The parent link on a session record, tolerating the camel-case alias. */
export function parentSessionIDOf(session) {
  if (session == null || typeof session !== 'object')
    return '';

  return normalizeID(session.parentSessionID) || normalizeID(session.parentSessionId);
}

/** The participants of a session record, in stored (join) order. */
export function participantAgentIDsOf(session) {
  return normalizeIDList(session?.participantAgentIDs);
}

function toLookup(getSession) {
  if (typeof getSession === 'function')
    return getSession;

  if (getSession instanceof Map)
    return (id) => getSession.get(id);

  let byID = new Map();
  for (let session of Array.isArray(getSession) ? getSession : []) {
    let id = normalizeID(session?.id);
    if (id && !byID.has(id))
      byID.set(id, session);
  }

  return (id) => byID.get(id);
}

function toAgentLookup(getAgent) {
  if (typeof getAgent === 'function')
    return getAgent;

  if (getAgent instanceof Map)
    return (id) => getAgent.get(id);

  let byID = new Map();
  for (let agent of Array.isArray(getAgent) ? getAgent : []) {
    let id = normalizeID(agent?.id);
    if (id && !byID.has(id))
      byID.set(id, agent);
  }

  return (id) => byID.get(id);
}

// How far ancestry may be walked before the tree is assumed corrupt. Deep enough
// for any real tree, shallow enough that a malformed cycle cannot run away even
// if the visited-set check is ever bypassed.
export const COORDINATOR_MAX_ANCESTOR_DEPTH = 64;

// ---------------------------------------------------------------------------
// Coordinator candidates and ranking (agent-level)
// ---------------------------------------------------------------------------

function coordinatorRoleMatches(agent, agentID, sessionID, options = {}) {
  if (typeof options?.isCoordinatorRoleAgent === 'function') {
    return options.isCoordinatorRoleAgent({
      agent,
      agentID,
      sessionID,
      roleService: options.roleService || null,
    });
  }
  return agent?.isCoordinator === true;
}

/** A coordinator character: the resolved coordinator role (or legacy flag). */
export function isCoordinatorAgent(agent, options = {}) {
  return coordinatorRoleMatches(agent, agent?.id || options.agentID || null, options.sessionID || options.session?.id || null, options);
}

function numericTag(agent, name) {
  let tags = Array.isArray(agent?.tags) ? agent.tags : [];
  for (let tag of tags) {
    if (!tag || tag.name !== name)
      continue;
    if (tag.target_type && tag.target_type !== 'agent')
      continue;
    let value = Number(tag.value);
    if (Number.isFinite(value) && value > 0)
      return value;
  }
  return 0;
}

/** The agent's selection rank: leadership_score (crown sets 10). */
export function coordinatorScoreOf(agent) {
  return numericTag(agent, 'leadership_score');
}

function crownTimeOf(agent) {
  let at = Number(agent?.crownedAt);
  let hasAt = Number.isFinite(at) && at > 0;
  let clock = typeof agent?.crownedClock === 'string' ? agent.crownedClock : '';
  if (!hasAt && !clock)
    return 0;
  return hasAt ? at : 0;
}

function compareCrownRank(a, b) {
  let clockA = typeof a?.crownedClock === 'string' ? a.crownedClock : '';
  let clockB = typeof b?.crownedClock === 'string' ? b.crownedClock : '';
  if (clockA !== clockB)
    return clockB.localeCompare(clockA); // newest crown first

  let atA = crownTimeOf(a);
  let atB = crownTimeOf(b);
  if (atA !== atB)
    return atB - atA;

  return 0;
}

function compareCreatedAt(a, b) {
  let createdA = Number(a?.createdAt);
  let createdB = Number(b?.createdAt);
  let hasA = Number.isFinite(createdA);
  let hasB = Number.isFinite(createdB);
  if (hasA && hasB && createdA !== createdB)
    return createdA - createdB; // earliest creation wins (owner tie-breaker)
  if (hasA !== hasB)
    return hasA ? -1 : 1;

  return String(a?.id || '').localeCompare(String(b?.id || ''));
}

/**
 * Compare two coordinator candidates: higher leadership_score first; crown
 * recency breaks equal scores; owner tie-breaker is earliest creation time.
 */
export function compareCoordinatorCandidates(a, b) {
  let scoreDiff = coordinatorScoreOf(b) - coordinatorScoreOf(a);
  if (scoreDiff !== 0)
    return scoreDiff;

  let crownDiff = compareCrownRank(a, b);
  if (crownDiff !== 0)
    return crownDiff;

  return compareCreatedAt(a, b);
}

/** The coordinator-role participants of one session, best candidate first. */
export function sessionCoordinatorCandidates(session, getAgent, options = {}) {
  let lookup = toAgentLookup(getAgent);
  let participants = participantAgentIDsOf(session);
  let sessionID = normalizeID(session?.id);
  let candidates = [];

  for (let agentID of participants) {
    let agent = lookup(agentID);
    if (coordinatorRoleMatches(agent, agentID, sessionID, options))
      candidates.push(agent);
  }

  candidates.sort(compareCoordinatorCandidates);
  return candidates;
}

/** The best coordinator-role participant of one session, or null. */
export function pickSessionCoordinatorAgent(session, getAgent, options = {}) {
  return sessionCoordinatorCandidates(session, getAgent, options)[0] || null;
}

// ---------------------------------------------------------------------------
// The ancestor chain
// ---------------------------------------------------------------------------

/**
 * The ancestry chain of `sessionID`, nearest first, including the session
 * itself. Terminates on a missing record, a dangling parent link, or a cycle,
 * and reports which of those stopped it rather than throwing or hanging.
 *
 * Returns `{ chain, stopped, cycleDetected, missingSessionID, truncated }`.
 * `chain` holds session ids; `stopped` is one of 'root' | 'missing' | 'cycle' |
 * 'depth'.
 */
export function resolveAncestorChain(sessionID, getSession, options = {}) {
  let start = normalizeID(sessionID);
  let maxDepth = Number.isFinite(Number(options.maxDepth)) && Number(options.maxDepth) > 0
    ? Math.trunc(Number(options.maxDepth))
    : COORDINATOR_MAX_ANCESTOR_DEPTH;

  let chain = [];
  let seen = new Set();
  let current = start;

  if (!start) {
    return { chain, stopped: 'missing', cycleDetected: false, missingSessionID: null, truncated: false };
  }

  for (;;) {
    if (chain.length >= maxDepth)
      return { chain, stopped: 'depth', cycleDetected: false, missingSessionID: null, truncated: true };

    if (seen.has(current)) {
      return { chain, stopped: 'cycle', cycleDetected: true, missingSessionID: null, truncated: false };
    }

    seen.add(current);

    let session = getSession(current);
    // A record that is not loaded ends the walk. For the start session that is
    // a genuinely unknown session; further up it is a dangling parent link. Both
    // are reported as 'missing' with the id that could not be loaded.
    if (session == null) {
      return { chain, stopped: 'missing', cycleDetected: false, missingSessionID: current, truncated: false };
    }

    chain.push(current);

    let parent = parentSessionIDOf(session);
    if (!parent) {
      return { chain, stopped: 'root', cycleDetected: false, missingSessionID: null, truncated: false };
    }

    current = parent;
  }
}

/** Just the ids from `resolveAncestorChain`, nearest first. */
export function ancestorSessionIDs(sessionID, getSession, options = {}) {
  return resolveAncestorChain(sessionID, getSession, options).chain;
}

// ---------------------------------------------------------------------------
// The resolver
// ---------------------------------------------------------------------------

/**
 * Resolve a session's coordinator per the agent-level rule above.
 *
 * `options.getSession` (id) => session | null   [required]
 * `options.getAgent`   (id) => agent | null     [required]
 *
 * Returns:
 *   coordinatorAgentID  string | null
 *   source              'explicit' | 'inherited' | 'none'
 *   ownerSessionID      the session the coordinator was taken from
 *   chain               ancestor ids walked, nearest first
 *   stopped             why the walk ended (see resolveAncestorChain)
 *   cycleDetected       boolean
 *   missingSessionID    string | null
 */
export function resolveSessionCoordinator(options = {}) {
  let sessionID = normalizeID(options.sessionID);
  let getSession = toLookup(options.getSession);
  let getAgent = toAgentLookup(options.getAgent);

  let walk = resolveAncestorChain(sessionID, getSession, options);
  let result = {
    sessionID,
    coordinatorAgentID: null,
    source: 'none',
    ownerSessionID: null,
    chain: walk.chain,
    stopped: walk.stopped,
    cycleDetected: walk.cycleDetected,
    missingSessionID: walk.missingSessionID,
  };

  if (walk.chain.length === 0)
    return result;

  for (let index = 0; index < walk.chain.length; index += 1) {
    let chainSessionID = walk.chain[index];
    let session = getSession(chainSessionID);
    let agent = pickSessionCoordinatorAgent(session, getAgent, options);
    if (!agent)
      continue;

    result.coordinatorAgentID = agent.id;
    result.source = index === 0 ? 'explicit' : 'inherited';
    result.ownerSessionID = chainSessionID;
    return result;
  }

  return result;
}

/** Convenience: the resolved coordinator id, or null. */
export function coordinatorAgentIDFor(sessionID, options = {}) {
  return resolveSessionCoordinator({ ...options, sessionID }).coordinatorAgentID;
}

/**
 * Every coordinator candidate along the chain, nearest session first, ranked
 * within each session. Excludes `options.excludeAgentID` when given (used to
 * find the next coordinator above a bot ending its turn). Distinct agents only
 * unless `includeRepeatedAgents` is true.
 */
export function resolveCoordinatorCandidatesOnChain(options = {}) {
  let sessionID = normalizeID(options.sessionID);
  let getSession = toLookup(options.getSession);
  let getAgent = toAgentLookup(options.getAgent);
  let excludeAgentID = normalizeID(options.excludeAgentID);
  let includeRepeatedAgents = options.includeRepeatedAgents === true;
  let walk = resolveAncestorChain(sessionID, getSession, options);

  let seen = new Set();
  let chain = [];
  for (let chainSessionID of walk.chain) {
    let session = getSession(chainSessionID);
    for (let agent of sessionCoordinatorCandidates(session, getAgent, options)) {
      let agentID = normalizeID(agent?.id);
      if (!agentID || agentID === excludeAgentID)
        continue;
      if (!includeRepeatedAgents && seen.has(agentID))
        continue;
      seen.add(agentID);
      chain.push({ agentID, sessionID: chainSessionID });
    }
  }

  return { sessionID, chain, ancestors: walk };
}

/**
 * The coordinators responsible for `sessionID`, nearest first. Each entry is a
 * coordinator-flagged participant of a session on the chain (ranked first
 * within its session); distinct agents unless `includeRepeatedAgents`.
 */
export function resolveCoordinatorChain(options = {}) {
  return resolveCoordinatorCandidatesOnChain(options);
}

/**
 * The nearest ancestor session (excluding `sessionID` itself) where `agentID`
 * is a coordinator-flagged participant. Used to report *why* an ancestor grants
 * authority, which refusal messages need.
 */
export function nearestAncestorCoordinator(options = {}) {
  let sessionID = normalizeID(options.sessionID);
  let agentID = normalizeID(options.agentID);
  let getSession = toLookup(options.getSession);
  let getAgent = toAgentLookup(options.getAgent);
  let walk = resolveAncestorChain(sessionID, getSession, options);

  for (let ancestorID of walk.chain.slice(1)) {
    let ancestor = getSession(ancestorID);
    let participants = participantAgentIDsOf(ancestor);
    if (!participants.includes(agentID))
      continue;

    let agent = getAgent(agentID);
    if (coordinatorRoleMatches(agent, agentID, ancestorID, options)) {
      return { found: true, sessionID: ancestorID, agentID, ancestors: walk };
    }
  }

  return { found: false, sessionID: null, agentID: null, ancestors: walk };
}

// ---------------------------------------------------------------------------
// The authority predicate
// ---------------------------------------------------------------------------

/**
 * May `actorAgentID` exercise coordinator authority over `targetSessionID`?
 *
 *   hasCoordinatorAuthority(actor, target)
 *     actor must be a coordinator-flagged agent (agent.isCoordinator === true),
 *     AND must participate in target or some ancestor of target.
 *
 * The walk goes UP from the target, so the actor's own session must be an
 * ANCESTOR-OR-SELF of the target: authority flows down.
 *
 * Returns `{ allowed, reason, ownerSessionID, chain }` where `reason` is one of
 *   'self'            -- actor coordinates the target session itself
 *   'ancestor'        -- actor coordinates an ancestor of the target
 *   'not-coordinator' -- the actor is not a coordinator-flagged participant on
 *                        the chain
 *   'unknown-session' -- the target session could not be loaded
 * and `ownerSessionID` names the session that actually grants the authority.
 */
export function hasCoordinatorAuthority(options = {}) {
  let actorAgentID = normalizeID(options.agentID);
  let targetSessionID = normalizeID(options.targetSessionID ?? options.sessionID);
  let getSession = toLookup(options.getSession);
  let getAgent = toAgentLookup(options.getAgent);

  let empty = { allowed: false, reason: 'unknown-session', ownerSessionID: null, chain: [] };

  if (!actorAgentID || !targetSessionID)
    return empty;

  let walk = resolveAncestorChain(targetSessionID, getSession, options);
  if (walk.chain.length === 0)
    return { ...empty, chain: walk.chain };

  let actor = getAgent(actorAgentID);

  for (let index = 0; index < walk.chain.length; index += 1) {
    let chainSessionID = walk.chain[index];
    let session = getSession(chainSessionID);
    let participants = participantAgentIDsOf(session);

    if (!participants.includes(actorAgentID))
      continue;

    if (coordinatorRoleMatches(actor, actorAgentID, chainSessionID, options)) {
      return {
        allowed: true,
        reason: index === 0 ? 'self' : 'ancestor',
        ownerSessionID: chainSessionID,
        chain: walk.chain,
      };
    }
  }

  return {
    allowed: false,
    reason: 'not-coordinator',
    ownerSessionID: null,
    chain: walk.chain,
  };
}

// ---------------------------------------------------------------------------
// The local (single-session) rule
// ---------------------------------------------------------------------------

/**
 * The single-session rule, with no tree walk: the highest-ranked
 * coordinator-flagged participant of THIS session, or null.
 */
export function resolveLocalCoordinatorAgentID(session, participantAgentIDs, getAgent, options = {}) {
  let participants = normalizeIDList(participantAgentIDs ?? session?.participantAgentIDs);
  let scoped = { ...(session || {}), participantAgentIDs: participants };
  let agent = pickSessionCoordinatorAgent(scoped, getAgent, options);
  return agent ? agent.id : null;
}
