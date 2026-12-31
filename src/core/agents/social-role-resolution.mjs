'use strict';

// TODO(owner-deferred 2026-12-30): REMOVE THE SOCIAL-ROLE LEGACY FALLBACK LATER.
// Owner ruling: keep the legacy isCoordinator / compaction-score-or-crown /
// ocr_score compatibility inference for now while explicit role bindings
// migrate; revisit and delete this fallback when the owner sets migration
// timing. Tracked in docs/kanban.md section 6 (DEFERRED — LATER).
//
// Core bridge to the internal social-roles plugin service.
//
// The role service is the source of truth when present: an explicit session or
// agent binding wins, and custom roles can carry the same authority names as the
// built-in special roles. When the plugin is absent (unit specs, hand-built
// runtimes) or an agent is still unbound, the legacy signals
// (isCoordinator / compaction score or crown / ocr_score) keep existing
// behavior alive until those agents are explicitly bound.
//
// Special roles known to core:
//   coordinator — route/session-control/session-merge/question-answer/role.manage/
//                 mutation.descendants authority, plus the legacy isCoordinator flag
//   compaction  — the compactor selection role, plus compaction_score / crown
//   ocr         — the OCR roster role, plus positive ocr_score

export const SPECIAL_ROLE = Object.freeze({
  COORDINATOR: 'coordinator',
  COMPACTION: 'compaction',
  OCR: 'ocr',
  DRONE: 'drone',
});

const EXPLICIT_SOURCES = new Set([ 'session-agent', 'session-default', 'agent-default' ]);

function normalizeString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function agentTagValue(agent, name) {
  let tags = Array.isArray(agent?.tags) ? agent.tags : [];
  let tag = tags.find((item) => item?.name === name && (!item.target_type || item.target_type === 'agent'));
  let value = Number(tag?.value);
  return Number.isFinite(value) ? value : 0;
}

export function legacySpecialRoleHints(agent) {
  let hints = new Set();
  if (!agent || typeof agent !== 'object')
    return hints;
  if (agent.isCoordinator === true)
    hints.add(SPECIAL_ROLE.COORDINATOR);
  if (agent.compactionCrownedClock || agentTagValue(agent, 'compaction_score') > 0)
    hints.add(SPECIAL_ROLE.COMPACTION);
  if (agentTagValue(agent, 'ocr_score') > 0)
    hints.add(SPECIAL_ROLE.OCR);
  return hints;
}

export function inferLegacySpecialRole(agent) {
  let hints = legacySpecialRoleHints(agent);
  if (hints.has(SPECIAL_ROLE.COORDINATOR))
    return SPECIAL_ROLE.COORDINATOR;
  if (hints.has(SPECIAL_ROLE.COMPACTION))
    return SPECIAL_ROLE.COMPACTION;
  if (hints.has(SPECIAL_ROLE.OCR))
    return SPECIAL_ROLE.OCR;
  return null;
}

function findRoleService(value, seen, depth = 0) {
  if (!value || typeof value !== 'object' || seen.has(value) || depth > 4)
    return null;
  seen.add(value);

  if (typeof value.resolveRole === 'function' && typeof value.getRole === 'function')
    return value;

  if (value.socialRoles && typeof value.socialRoles.resolveRole === 'function')
    return value.socialRoles;

  if (typeof value.require === 'function') {
    try {
      if (typeof value.has !== 'function' || value.has('socialRoles')) {
        let service = value.require('socialRoles');
        if (service)
          return service;
      }
    } catch {}
  }

  if (typeof value.get === 'function') {
    try {
      let service = value.get('socialRoles');
      if (service)
        return service;
    } catch {}
  }

  for (let key of [ 'services', 'context', 'runtime', 'frameRuntime', 'routerContext', 'input' ]) {
    if (!value[key])
      continue;
    let found = findRoleService(value[key], seen, depth + 1);
    if (found)
      return found;
  }

  return null;
}

export function resolveSocialRoleService(...sources) {
  for (let source of sources) {
    let found = findRoleService(source, new Set());
    if (found)
      return found;
  }
  return null;
}

export function roleHasAuthority(role, authority) {
  if (!role || !Array.isArray(role.authority))
    return false;
  let required = Array.isArray(authority) ? authority : [ authority ];
  let wanted = required.map(normalizeString).filter(Boolean);
  if (wanted.length === 0)
    return false;
  return wanted.every((item) => role.authority.includes(item));
}

export function resolveAgentRole({
  agent = null,
  agentID = null,
  sessionID = null,
  roleService = null,
  legacyFallback = true,
} = {}) {
  let id = normalizeString(agentID ?? agent?.id);
  let normalizedSessionID = normalizeString(sessionID);

  if (roleService && typeof roleService.resolveRole === 'function') {
    try {
      let resolved = roleService.resolveRole({
        sessionID: normalizedSessionID || null,
        agentID: id || null,
        agent,
      });
      if (resolved?.roleID) {
        let source = typeof resolved.source === 'string' ? resolved.source : 'unknown';
        if (source !== 'global-default') {
          return {
            roleID: resolved.roleID,
            role: resolved.role || null,
            source,
            explicit: EXPLICIT_SOURCES.has(source),
          };
        }
      }
    } catch {}
  }

  if (legacyFallback && agent) {
    let legacyRoleID = inferLegacySpecialRole(agent);
    if (legacyRoleID) {
      return {
        roleID: legacyRoleID,
        role: roleService?.getRole?.(legacyRoleID) || null,
        source: 'legacy',
        explicit: false,
      };
    }
  }

  return {
    roleID: SPECIAL_ROLE.DRONE,
    role: roleService?.getRole?.(SPECIAL_ROLE.DRONE) || null,
    source: 'global-default',
    explicit: false,
  };
}

export function isCoordinatorRoleAgent(options = {}) {
  let resolved = resolveAgentRole(options);
  if (resolved.roleID === SPECIAL_ROLE.COORDINATOR || roleHasAuthority(resolved.role, 'route'))
    return true;
  if (!resolved.explicit && options.legacyFallback !== false && options.agent?.isCoordinator === true)
    return true;
  return false;
}

export function isCompactionRoleAgent(options = {}) {
  let resolved = resolveAgentRole(options);
  if (resolved.roleID === SPECIAL_ROLE.COMPACTION || roleHasAuthority(resolved.role, 'compaction'))
    return true;
  if (!resolved.explicit && options.legacyFallback !== false
    && legacySpecialRoleHints(options.agent).has(SPECIAL_ROLE.COMPACTION))
    return true;
  return false;
}

export function isOcrRoleAgent(options = {}) {
  let resolved = resolveAgentRole(options);
  if (resolved.roleID === SPECIAL_ROLE.OCR || roleHasAuthority(resolved.role, 'ocr'))
    return true;
  if (!resolved.explicit && options.legacyFallback !== false
    && legacySpecialRoleHints(options.agent).has(SPECIAL_ROLE.OCR))
    return true;
  return false;
}
