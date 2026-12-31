'use strict';

import {
  COMPACTION_ROLE_ID,
  COORDINATOR_ROLE_ID,
  DEFAULT_ROLE_ID,
  OCR_ROLE_ID,
  cloneRole,
  createBuiltinRoles,
  isRoleSelfAssignable,
  normalizeRoleID,
  normalizeRoleRecord,
  roleError,
  roleHasAuthority,
  slugifyRoleName,
} from './role.mjs';
import { normalizeString } from './context.mjs';
import { SocialRoleStore } from './store.mjs';
import { selectAgentsByRole } from './selection.mjs';

export const SERVICE_NAME = 'socialRoles';

function agentTagValue(agent, name) {
  let tags = Array.isArray(agent?.tags) ? agent.tags : [];
  let tag = tags.find((item) => item?.name === name && (!item.target_type || item.target_type === 'agent'));
  let value = Number(tag?.value);
  return Number.isFinite(value) ? value : 0;
}

// TODO(owner-deferred 2026-12-30): REMOVE LEGACY SPECIAL-ROLE INFERENCE LATER.
// isCoordinator / compaction_score|crown / ocr_score remain supported by owner
// ruling while agents migrate to explicit role bindings. Tracked in
// docs/kanban.md section 6 (DEFERRED — LATER).
function inferLegacySpecialRoleID(agent) {
  if (!agent || typeof agent !== 'object')
    return null;
  if (agent.isCoordinator === true)
    return COORDINATOR_ROLE_ID;
  if (agent.compactionCrownedClock || agentTagValue(agent, 'compaction_score') > 0)
    return COMPACTION_ROLE_ID;
  if (agentTagValue(agent, 'ocr_score') > 0)
    return OCR_ROLE_ID;
  return null;
}

export class SocialRoleService {
  constructor({ properties = null, context = null, now = () => new Date().toISOString() } = {}) {
    this.properties = properties || null;
    this.appContext = context || null;
    this.now = typeof now === 'function' ? now : () => new Date().toISOString();
    this.builtinRoles = createBuiltinRoles(this._now());
    this.store = new SocialRoleStore(properties);
    this.state = {
      version: 1,
      roles: {},
      agentBindings: {},
      sessionBindings: {},
    };
    this.providers = new Map();
    this.listeners = new Set();
    this.persistenceWarning = null;
    this.persistenceEnabled = this.store.enabled;
  }

  _now() {
    try {
      return this.now();
    } catch {
      return new Date().toISOString();
    }
  }

  async initialize() {
    this.state = await this.store.loadState(this._now());
    this.persistenceWarning = this.store.warning;
    this.persistenceEnabled = this.store.enabled;
    return this;
  }

  async shutdown() {
    this.listeners.clear();
    this.providers.clear();
  }

  _notify(event) {
    for (let listener of [ ...this.listeners ]) {
      try {
        listener(event);
      } catch {}
    }
  }

  subscribe(listener) {
    if (typeof listener !== 'function')
      throw roleError('role listener must be a function');
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  registerRoleProvider(provider) {
    if (!provider)
      throw roleError('role provider is required');
    if (typeof provider === 'function')
      provider = { id: `provider-${this.providers.size + 1}`, listRoles: provider };
    if (typeof provider !== 'object' || typeof provider.listRoles !== 'function')
      throw roleError('role provider must expose listRoles()');
    let id = normalizeString(provider.id) || `provider-${this.providers.size + 1}`;
    this.providers.set(id, provider);
    return () => {
      if (this.providers.get(id) === provider)
        this.providers.delete(id);
    };
  }

  _normalizeProviderRole(record) {
    if (!record || typeof record !== 'object')
      return null;
    try {
      let id = normalizeRoleID(record.id);
      if (!id)
        return null;
      let now = this._now();
      return normalizeRoleRecord({ ...record, id }, {
        builtIn: false,
        now,
        preserveTimestamps: true,
        existing: {
          ...record,
          id,
          builtIn: false,
          name: record.name || id,
          createdAt: record.createdAt || now,
          updatedAt: record.updatedAt || record.createdAt || now,
        },
      });
    } catch {
      return null;
    }
  }

  _providerRoles() {
    let roles = [];
    for (let provider of this.providers.values()) {
      let result;
      try {
        result = provider.listRoles();
      } catch {
        continue;
      }
      if (!result || typeof result.then === 'function')
        continue;
      for (let record of Array.isArray(result) ? result : [ result ]) {
        let role = this._normalizeProviderRole(record);
        if (role)
          roles.push(role);
      }
    }
    return roles;
  }

  _internalRole(roleID) {
    let id = normalizeRoleID(roleID);
    if (!id)
      return null;
    let role = this.state.roles[id] || this.builtinRoles[id] || null;
    return role ? cloneRole(role) : null;
  }

  _roleByID(roleID) {
    let id = normalizeRoleID(roleID);
    if (!id)
      return null;
    let internal = this._internalRole(id);
    if (internal)
      return internal;
    for (let role of this._providerRoles()) {
      if (role.id === id)
        return cloneRole(role);
    }
    return null;
  }

  getRole(roleID) {
    return this._roleByID(roleID);
  }

  listRoles() {
    let merged = new Map();
    for (let role of Object.values(this.builtinRoles))
      merged.set(role.id, cloneRole(role));
    for (let role of Object.values(this.state.roles))
      merged.set(role.id, cloneRole(role));
    for (let role of this._providerRoles()) {
      if (!merged.has(role.id))
        merged.set(role.id, cloneRole(role));
    }
    return [ ...merged.values() ].sort((a, b) => {
      if (a.builtIn !== b.builtIn)
        return a.builtIn ? -1 : 1;
      return a.id.localeCompare(b.id);
    });
  }

  _assertActorAuthority(options = {}, authority) {
    if (!options || !options.actorAgentID || options.authorized === true)
      return;
    let resolved = this.resolveRole({
      sessionID: normalizeString(options.sessionID),
      agentID: normalizeString(options.actorAgentID),
      agent: options.actorAgent || null,
    });
    if (!roleHasAuthority(resolved.role, authority))
      throw roleError(`agent ${normalizeString(options.actorAgentID)} lacks authority "${authority}"`, 403);
  }

  _assertRoleMutationAllowed(input, options = {}, { builtIn = false } = {}) {
    if (!options.actorAgentID || options.authorized === true)
      return;
    let hasAuthorityField = Object.prototype.hasOwnProperty.call(input, 'authority');
    let touchesAuthority = hasAuthorityField
      && (!Array.isArray(input.authority) || input.authority.length > 0);
    if (builtIn || touchesAuthority)
      this._assertActorAuthority(options, 'role.manage');
  }

  async createRole(input = {}, options = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw roleError('role input must be an object');
    let name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name)
      throw roleError('role name is required');
    let id = normalizeRoleID(input.id) || slugifyRoleName(name);
    if (!id)
      throw roleError('role id could not be derived from name');
    if (this._roleByID(id))
      throw roleError(`role "${id}" already exists`, 409);
    let role = normalizeRoleRecord({ ...input, id }, { builtIn: false, now: this._now() });
    this._assertRoleMutationAllowed(input, options, { builtIn: false });
    this.state.roles[role.id] = role;
    await this.store.writeRole(cloneRole(role));
    let copy = cloneRole(role);
    this._notify({ type: 'role-created', role: copy });
    return copy;
  }

  async updateRole(roleID, patch = {}, options = {}) {
    let existing = this.getRole(roleID);
    if (!existing)
      throw roleError(`role "${normalizeRoleID(roleID)}" not found`, 404);
    if (!patch || typeof patch !== 'object' || Array.isArray(patch))
      throw roleError('role patch must be an object');
    if (patch.id !== undefined && normalizeRoleID(patch.id) !== existing.id)
      throw roleError('role id cannot be changed');
    if (patch.builtIn !== undefined)
      delete patch.builtIn;
    let next = normalizeRoleRecord({ ...existing, ...patch, id: existing.id }, {
      existing,
      builtIn: existing.builtIn,
      now: this._now(),
    });
    this._assertRoleMutationAllowed(patch, options, { builtIn: existing.builtIn });
    this.state.roles[next.id] = next;
    await this.store.writeRole(cloneRole(next));
    let copy = cloneRole(next);
    this._notify({ type: 'role-updated', role: copy });
    return copy;
  }

  _roleBindings(roleID) {
    let id = normalizeRoleID(roleID);
    let agentBindings = [];
    let sessionBindings = [];
    for (let [ agentID, binding ] of Object.entries(this.state.agentBindings)) {
      if (binding?.defaultRoleID === id)
        agentBindings.push(agentID);
    }
    for (let [ sessionID, binding ] of Object.entries(this.state.sessionBindings)) {
      if (binding?.defaultRoleID === id)
        sessionBindings.push({ sessionID, scope: 'session-default' });
      for (let [ agentID, boundRoleID ] of Object.entries(binding?.rolesByAgentID || {})) {
        if (boundRoleID === id)
          sessionBindings.push({ sessionID, agentID, scope: 'session-agent' });
      }
    }
    return { agentBindings, sessionBindings };
  }

  async deleteRole(roleID, options = {}) {
    let id = normalizeRoleID(roleID);
    let existing = this.getRole(id);
    if (!existing)
      throw roleError(`role "${id}" not found`, 404);
    if (existing.builtIn)
      throw roleError('built-in roles cannot be deleted', 400);
    if (!this.state.roles[id] && !this.builtinRoles[id])
      throw roleError('provider-owned roles cannot be deleted', 400);
    let bindings = this._roleBindings(id);
    if (bindings.agentBindings.length > 0 || bindings.sessionBindings.length > 0)
      throw roleError(`role "${id}" is still bound; re-bind or clear bindings first`, 409);
    delete this.state.roles[id];
    await this.store.removeRole(id);
    this._notify({ type: 'role-deleted', roleID: id });
    return { deleted: true, id };
  }

  resolveRole(query = {}) {
    let sessionID = normalizeString(query.sessionID ?? query.session_id);
    let agentID = normalizeString(query.agentID ?? query.agent_id ?? query.agent?.id);
    let session = sessionID ? this.state.sessionBindings[sessionID] : null;
    let agentBinding = agentID ? this.state.agentBindings[agentID] : null;

    // 1. Explicit bindings win, first hit wins (session-agent > session-default >
    // agent-default). An explicit binding to `drone` also overrides a legacy
    // isCoordinator flag or score tag.
    let candidates = [];
    if (session?.rolesByAgentID?.[agentID])
      candidates.push([ session.rolesByAgentID[agentID], 'session-agent' ]);
    if (session?.defaultRoleID)
      candidates.push([ session.defaultRoleID, 'session-default' ]);
    if (agentBinding?.defaultRoleID)
      candidates.push([ agentBinding.defaultRoleID, 'agent-default' ]);

    for (let [ roleID, source ] of candidates) {
      let role = this._roleByID(roleID);
      if (role)
        return { roleID: role.id, role, source };
    }

    // 2. Legacy compatibility for unbound agents: existing coordinator flags,
    // compaction scores/crowns, and OCR scores map to the special roles until
    // the fleet is explicitly bound. Explicit bindings above always win.
    if (query.legacyFallback !== false) {
      let legacyRoleID = inferLegacySpecialRoleID(query.agent);
      if (legacyRoleID) {
        let role = this._roleByID(legacyRoleID);
        if (role)
          return { roleID: role.id, role, source: 'legacy' };
      }
    }

    // 3. Global default.
    let defaultRole = this._roleByID(DEFAULT_ROLE_ID);
    if (defaultRole)
      return { roleID: defaultRole.id, role: defaultRole, source: 'global-default' };
    return { roleID: DEFAULT_ROLE_ID, role: null, source: 'global-default' };
  }

  getPromptForAgent(query = {}) {
    let resolved = this.resolveRole(query);
    if (!resolved.role)
      return null;
    return {
      roleID: resolved.role.id,
      name: resolved.role.name,
      briefBlock: resolved.role.briefBlock || '',
      authority: [ ...resolved.role.authority ],
      script: resolved.role.script == null ? null : JSON.parse(JSON.stringify(resolved.role.script)),
      source: resolved.source,
    };
  }

  hasAuthority(query = {}, authority) {
    let resolved = this.resolveRole(query);
    return roleHasAuthority(resolved.role, authority);
  }

  getAssignableRoles(query = {}) {
    let resolved = this.resolveRole(query);
    let canManage = roleHasAuthority(resolved.role, 'role.manage');
    return this.listRoles().filter((role) => canManage || isRoleSelfAssignable(role));
  }

  async bindRole(query = {}, options = {}) {
    let sessionID = normalizeString(query.sessionID ?? query.session_id);
    let agentID = normalizeString(query.agentID ?? query.agent_id);
    let roleID = normalizeRoleID(query.roleID ?? query.role_id ?? query.role);
    if (!agentID)
      throw roleError('agentID is required to bind a role');
    if (!roleID)
      throw roleError('roleID is required to bind a role');
    let role = this.getRole(roleID);
    if (!role)
      throw roleError(`role "${roleID}" not found`, 404);

    let actorAgentID = normalizeString(options.actorAgentID);
    let authorized = options.authorized === true;
    if (actorAgentID && !authorized) {
      let actorResolved = this.resolveRole({
        sessionID,
        agentID: actorAgentID,
        agent: options.actorAgent || null,
      });
      let actorCanManage = roleHasAuthority(actorResolved.role, 'role.manage');
      if (actorAgentID !== agentID) {
        if (!actorCanManage)
          throw roleError(`agent ${actorAgentID} may not bind roles for ${agentID} without role.manage`, 403);
      } else if (!isRoleSelfAssignable(role) && !actorCanManage) {
        throw roleError(`agent ${actorAgentID} may not assume authority-bearing role "${role.id}" without role.manage`, 403);
      }
    }

    if (sessionID) {
      let binding = this.state.sessionBindings[sessionID] || { defaultRoleID: null, rolesByAgentID: {} };
      binding = {
        defaultRoleID: binding.defaultRoleID || null,
        rolesByAgentID: { ...(binding.rolesByAgentID || {}), [agentID]: role.id },
      };
      this.state.sessionBindings[sessionID] = binding;
      await this.store.writeSessionBinding(sessionID, binding);
    } else {
      let binding = { ...(this.state.agentBindings[agentID] || {}), defaultRoleID: role.id };
      this.state.agentBindings[agentID] = binding;
      await this.store.writeAgentBinding(agentID, binding);
    }

    let resolved = this.resolveRole({
      sessionID,
      agentID,
      agent: options.actorAgent || null,
    });
    this._notify({ type: 'role-bound', agentID, sessionID: sessionID || null, roleID: role.id });
    return {
      agentID,
      sessionID: sessionID || null,
      scope: sessionID ? 'session-agent' : 'agent-default',
      roleID: role.id,
      resolved: resolved.role ? cloneRole(resolved.role) : null,
      source: resolved.source,
    };
  }

  async clearRoleBinding(query = {}, options = {}) {
    let sessionID = normalizeString(query.sessionID ?? query.session_id);
    let agentID = normalizeString(query.agentID ?? query.agent_id);
    if (!agentID)
      throw roleError('agentID is required to clear a role binding');

    let actorAgentID = normalizeString(options.actorAgentID);
    if (actorAgentID && actorAgentID !== agentID && options.authorized !== true) {
      let actorResolved = this.resolveRole({
        sessionID,
        agentID: actorAgentID,
        agent: options.actorAgent || null,
      });
      if (!roleHasAuthority(actorResolved.role, 'role.manage'))
        throw roleError(`agent ${actorAgentID} may not clear roles for ${agentID} without role.manage`, 403);
    }

    if (sessionID) {
      let binding = this.state.sessionBindings[sessionID];
      if (binding?.rolesByAgentID?.[agentID]) {
        delete binding.rolesByAgentID[agentID];
        if (!binding.defaultRoleID && Object.keys(binding.rolesByAgentID).length === 0) {
          delete this.state.sessionBindings[sessionID];
          await this.store.removeSessionBinding(sessionID);
        } else {
          await this.store.writeSessionBinding(sessionID, binding);
        }
      }
    } else if (this.state.agentBindings[agentID]) {
      delete this.state.agentBindings[agentID];
      await this.store.removeAgentBinding(agentID);
    }

    let resolved = this.resolveRole({ sessionID, agentID });
    this._notify({ type: 'role-unbound', agentID, sessionID: sessionID || null });
    return {
      cleared: true,
      agentID,
      sessionID: sessionID || null,
      resolved: resolved.role ? cloneRole(resolved.role) : null,
      source: resolved.source,
    };
  }

  async selectAgents(query = {}) {
    return await selectAgentsByRole({
      appContext: this.appContext,
      query,
      resolveRole: (resolution) => this.resolveRole(resolution),
    });
  }
}

export function createSocialRoleService(options = {}) {
  return new SocialRoleService(options);
}
