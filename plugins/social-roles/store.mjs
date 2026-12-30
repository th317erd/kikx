'use strict';

import {
  normalizePersistedRole,
  normalizeRoleID,
} from './role.mjs';
import { normalizeString } from './context.mjs';

export const STORAGE_KEYS = Object.freeze({
  rolesPrefix: 'roles/',
  agentBindingsPrefix: 'bindings/agents/',
  sessionBindingsPrefix: 'bindings/sessions/',
});

function emptyState() {
  return {
    version: 1,
    roles: {},
    agentBindings: {},
    sessionBindings: {},
  };
}

export function normalizeState(saved, now) {
  let state = emptyState();
  if (!saved || typeof saved !== 'object' || Array.isArray(saved))
    return state;

  for (let [ id, record ] of Object.entries(saved.roles || {})) {
    let normalized = normalizePersistedRole({ ...record, id: record?.id || id }, { now });
    if (normalized)
      state.roles[normalized.id] = normalized;
  }

  for (let [ agentID, binding ] of Object.entries(saved.agentBindings || {})) {
    let id = normalizeString(agentID);
    if (!id || !binding || typeof binding !== 'object')
      continue;
    let defaultRoleID = normalizeRoleID(binding.defaultRoleID);
    if (defaultRoleID)
      state.agentBindings[id] = { defaultRoleID };
  }

  for (let [ sessionID, binding ] of Object.entries(saved.sessionBindings || {})) {
    let id = normalizeString(sessionID);
    if (!id || !binding || typeof binding !== 'object')
      continue;
    let rolesByAgentID = {};
    for (let [ agentID, roleID ] of Object.entries(binding.rolesByAgentID || {})) {
      let cleanAgent = normalizeString(agentID);
      let cleanRole = normalizeRoleID(roleID);
      if (cleanAgent && cleanRole)
        rolesByAgentID[cleanAgent] = cleanRole;
    }
    let defaultRoleID = normalizeRoleID(binding.defaultRoleID) || null;
    if (defaultRoleID || Object.keys(rolesByAgentID).length > 0)
      state.sessionBindings[id] = { defaultRoleID, rolesByAgentID };
  }

  return state;
}

function parseKeySuffix(key, marker) {
  let text = String(key ?? '');
  let lower = text.toLowerCase();
  let index = lower.lastIndexOf(marker.toLowerCase());
  return index === -1 ? '' : text.slice(index + marker.length);
}

export class SocialRoleStore {
  constructor(properties = null) {
    this.properties = properties || null;
    this.warning = null;
    this.enabled = Boolean(
      properties
      && typeof properties.read === 'function'
      && typeof properties.write === 'function'
      && typeof properties.list === 'function'
      && typeof properties.remove === 'function',
    );
  }

  async _readValue(key) {
    let row = await this.properties.read(null, key);
    if (row && typeof row === 'object' && Object.prototype.hasOwnProperty.call(row, 'value'))
      return row.value;
    return row ?? undefined;
  }

  async loadState(now) {
    if (!this.enabled)
      return emptyState();
    try {
      return await this._loadPersistedState(now);
    } catch (error) {
      this.warning = error?.message || String(error);
      this.enabled = false;
      return emptyState();
    }
  }

  async _loadPersistedState(now) {
    let state = emptyState();
    for (let key of await this.properties.list(null, STORAGE_KEYS.rolesPrefix) || []) {
      let id = parseKeySuffix(key, STORAGE_KEYS.rolesPrefix);
      if (!id)
        continue;
      // `list()` returns namespaced absolute keys; reading one as absolute is
      // grant-gated. Re-read through the plugin's relative own-namespace key.
      let value = await this._readValue(`${STORAGE_KEYS.rolesPrefix}${id}`);
      let normalized = normalizePersistedRole({ ...(value || {}), id: value?.id || id }, { now });
      if (normalized)
        state.roles[normalized.id] = normalized;
    }

    for (let key of await this.properties.list(null, STORAGE_KEYS.agentBindingsPrefix) || []) {
      let agentID = parseKeySuffix(key, STORAGE_KEYS.agentBindingsPrefix);
      if (!agentID)
        continue;
      let value = await this._readValue(`${STORAGE_KEYS.agentBindingsPrefix}${agentID}`);
      let defaultRoleID = normalizeRoleID(value?.defaultRoleID);
      if (defaultRoleID)
        state.agentBindings[agentID] = { defaultRoleID };
    }

    for (let key of await this.properties.list(null, STORAGE_KEYS.sessionBindingsPrefix) || []) {
      let sessionID = parseKeySuffix(key, STORAGE_KEYS.sessionBindingsPrefix);
      if (!sessionID)
        continue;
      let value = await this._readValue(`${STORAGE_KEYS.sessionBindingsPrefix}${sessionID}`);
      if (!value || typeof value !== 'object')
        continue;
      let rolesByAgentID = {};
      for (let [ agentID, roleID ] of Object.entries(value.rolesByAgentID || {})) {
        let cleanAgent = normalizeString(agentID);
        let cleanRole = normalizeRoleID(roleID);
        if (cleanAgent && cleanRole)
          rolesByAgentID[cleanAgent] = cleanRole;
      }
      let defaultRoleID = normalizeRoleID(value.defaultRoleID) || null;
      if (defaultRoleID || Object.keys(rolesByAgentID).length > 0)
        state.sessionBindings[sessionID] = { defaultRoleID, rolesByAgentID };
    }
    return state;
  }

  async writeRole(role) {
    if (!this.enabled)
      return;
    await this.properties.write(null, `${STORAGE_KEYS.rolesPrefix}${role.id}`, role);
  }

  async removeRole(roleID) {
    if (!this.enabled)
      return;
    await this.properties.remove(null, `${STORAGE_KEYS.rolesPrefix}${roleID}`);
  }

  async writeAgentBinding(agentID, binding) {
    if (!this.enabled)
      return;
    await this.properties.write(null, `${STORAGE_KEYS.agentBindingsPrefix}${agentID}`, binding);
  }

  async removeAgentBinding(agentID) {
    if (!this.enabled)
      return;
    await this.properties.remove(null, `${STORAGE_KEYS.agentBindingsPrefix}${agentID}`);
  }

  async writeSessionBinding(sessionID, binding) {
    if (!this.enabled)
      return;
    await this.properties.write(null, `${STORAGE_KEYS.sessionBindingsPrefix}${sessionID}`, binding);
  }

  async removeSessionBinding(sessionID) {
    if (!this.enabled)
      return;
    await this.properties.remove(null, `${STORAGE_KEYS.sessionBindingsPrefix}${sessionID}`);
  }
}
