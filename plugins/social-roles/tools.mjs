'use strict';

import { cloneRole, normalizeRoleID, roleError } from './role.mjs';
import { resolveContextService } from './context.mjs';
import { SERVICE_NAME } from './service.mjs';

export const INTERNAL_PLUGIN_ID = 'internal:social-roles';

function normalizeString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function pickRoleID(params = {}) {
  return normalizeRoleID(params.roleID ?? params.role_id ?? params.role ?? params.id);
}

export function createRoleTools(PluginInterface) {
  class RoleTool extends PluginInterface {
    static pluginID = INTERNAL_PLUGIN_ID;
    static riskLevel = 'none';

    roleService() {
      let service = this.context?.socialRoles
        || this.context?.services?.socialRoles
        || resolveContextService(this.context, SERVICE_NAME)
        || resolveContextService(this.context?.services, SERVICE_NAME)
        || resolveContextService(this.context?.context, SERVICE_NAME);
      if (!service)
        throw new Error(`${this.constructor.featureName} requires the ${SERVICE_NAME} service`);
      return service;
    }

    actorAgentID() {
      return normalizeString(this.context?.agent?.id ?? this.context?.agentID ?? this.context?.sourceAgentID);
    }

    currentSessionID(params = {}) {
      return normalizeString(
        params.sessionID
        ?? params.session_id
        ?? this.context?.session?.id
        ?? this.context?.sourceSession?.id,
      );
    }

    mutationOptions(params = {}) {
      let sessionID = this.currentSessionID(params);
      return {
        actorAgentID: this.actorAgentID() || null,
        actorAgent: this.context?.agent || null,
        sessionID: sessionID || null,
        authorized: this.context?.authorized === true,
      };
    }
  }

  class RoleListTool extends RoleTool {
    static featureName = 'role-list';
    static frameType = 'RoleListToolFrame';
    static displayName = 'List roles';
    static description = 'List the generic social roles defined in Kikx, including built-in, custom, and plugin-provided roles.';
    static inputSchema = {
      type: 'object',
      properties: {},
      additionalProperties: false,
    };
    static help = 'Use role-list to see role ids, authority names, brief blocks, scripts, and ranks before binding or selecting agents.';

    async _execute() {
      let service = this.roleService();
      let roles = service.listRoles();
      return {
        roles,
        count: roles.length,
        built_in: roles.filter((role) => role.builtIn === true).map((role) => role.id),
      };
    }
  }

  class RoleGetTool extends RoleTool {
    static featureName = 'role-get';
    static frameType = 'RoleGetToolFrame';
    static displayName = 'Get role';
    static description = 'Get one social role by id.';
    static inputSchema = {
      type: 'object',
      properties: {
        role_id: { type: 'string', description: 'Role id.' },
      },
      required: [ 'role_id' ],
      additionalProperties: false,
    };
    static help = 'Use role-get with a role_id from role-list to read its full definition.';

    async _execute(params = {}) {
      let roleID = pickRoleID(params);
      if (!roleID)
        throw roleError('role-get requires role_id');
      let role = this.roleService().getRole(roleID);
      if (!role)
        throw roleError(`role "${roleID}" not found`, 404);
      return role;
    }
  }

  class RoleCreateTool extends RoleTool {
    static featureName = 'role-create';
    static frameType = 'RoleCreateToolFrame';
    static displayName = 'Create role';
    static description = 'Create a custom social role with optional prompt briefBlock, authority names, default behavior script, rank, and self-assignability.';
    static inputSchema = {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Optional role id slug; derived from name when omitted.' },
        name: { type: 'string', description: 'Display name for the role.' },
        description: { type: 'string', description: 'What the role is for.' },
        script: {
          description: 'Optional default behavior script: { templateID } or a compiled script object.',
        },
        authority: {
          type: 'array',
          items: { type: 'string' },
          description: 'Authority names the role may exercise, for example route or role.manage.',
        },
        briefBlock: { type: 'string', description: 'Role instructions injected into the agent start brief.' },
        rank: { type: [ 'number', 'null' ], description: 'Optional numeric precedence for selection.' },
        selfAssignable: { type: 'boolean', description: 'Whether an agent may assume this role itself (authority-bearing roles always require role.manage).' },
      },
      required: [ 'name' ],
      additionalProperties: false,
    };
    static help = 'Use role-create to define a new role (for example engineer, qa, or security) without touching core code. Then role-bind agents to it.';

    async _execute(params = {}) {
      let service = this.roleService();
      let input = { ...params };
      return await service.createRole(input, this.mutationOptions(params));
    }
  }

  class RoleUpdateTool extends RoleTool {
    static featureName = 'role-update';
    static frameType = 'RoleUpdateToolFrame';
    static displayName = 'Update role';
    static description = 'Update a role definition by id.';
    static inputSchema = {
      type: 'object',
      properties: {
        role_id: { type: 'string', description: 'Role id to update.' },
        name: { type: 'string' },
        description: { type: 'string' },
        script: {},
        authority: { type: 'array', items: { type: 'string' } },
        briefBlock: { type: 'string' },
        rank: { type: [ 'number', 'null' ] },
        selfAssignable: { type: 'boolean' },
      },
      required: [ 'role_id' ],
      additionalProperties: false,
    };
    static help = 'Use role-update to change a role\'s briefBlock, authority, script, rank, or display fields. Built-in roles can be updated but never deleted.';

    async _execute(params = {}) {
      let roleID = pickRoleID(params);
      if (!roleID)
        throw roleError('role-update requires role_id');
      let patch = { ...params };
      delete patch.role_id;
      delete patch.roleID;
      delete patch.id;
      return await this.roleService().updateRole(roleID, patch, this.mutationOptions(params));
    }
  }

  class RoleDeleteTool extends RoleTool {
    static featureName = 'role-delete';
    static frameType = 'RoleDeleteToolFrame';
    static displayName = 'Delete role';
    static description = 'Delete an unbound custom role. Built-in and still-bound roles are refused.';
    static inputSchema = {
      type: 'object',
      properties: {
        role_id: { type: 'string', description: 'Role id to delete.' },
      },
      required: [ 'role_id' ],
      additionalProperties: false,
    };
    static help = 'Use role-delete only after re-binding or clearing any agents bound to the role.';

    async _execute(params = {}) {
      let roleID = pickRoleID(params);
      if (!roleID)
        throw roleError('role-delete requires role_id');
      return await this.roleService().deleteRole(roleID, this.mutationOptions(params));
    }
  }

  class RoleBindTool extends RoleTool {
    static featureName = 'role-bind';
    static frameType = 'RoleBindToolFrame';
    static displayName = 'Bind role';
    static description = 'Bind a role to an agent, either as its agent default or as a per-session role override.';
    static inputSchema = {
      type: 'object',
      properties: {
        role_id: { type: 'string', description: 'Role id to bind.' },
        agent_id: { type: 'string', description: 'Agent id; defaults to the calling agent.' },
        session_id: { type: 'string', description: 'When set, binds the role only in this session.' },
        clear: { type: 'boolean', description: 'Clear the binding instead of setting it.' },
      },
      required: [],
      additionalProperties: false,
    };
    static help = 'Use role-bind without session_id to set an agent default role, or with session_id to set a per-session role (an agent may coordinate one session and drone another). Self-binding to authority-bearing roles requires role.manage.';

    async _execute(params = {}) {
      let service = this.roleService();
      let agentID = normalizeString(params.agent_id ?? params.agentID) || this.actorAgentID();
      if (!agentID)
        throw roleError('role-bind requires agent_id or a calling agent');
      // Only an EXPLICIT session_id creates a per-session override; omitting it
      // sets the agent's default role even when the tool runs inside a session.
      let sessionID = normalizeString(params.session_id ?? params.sessionID) || null;
      if (params.clear === true) {
        return await service.clearRoleBinding({
          sessionID,
          agentID,
        }, this.mutationOptions(params));
      }
      let roleID = pickRoleID(params);
      if (!roleID)
        throw roleError('role-bind requires role_id');
      return await service.bindRole({
        sessionID,
        agentID,
        roleID,
      }, this.mutationOptions(params));
    }
  }

  class RoleSelectTool extends RoleTool {
    static featureName = 'role-select';
    static frameType = 'RoleSelectToolFrame';
    static displayName = 'Select agents by role';
    static description = 'Select agents matching a role and/or required authority, optionally limited to a session.';
    static inputSchema = {
      type: 'object',
      properties: {
        role_id: { type: 'string', description: 'Match agents whose resolved role id is this.' },
        authority: {
          anyOf: [ { type: 'string' }, { type: 'array', items: { type: 'string' } } ],
          description: 'Match agents whose resolved role has this authority (or all listed authorities).',
        },
        session_id: { type: 'string', description: 'Limit selection to participants of this session.' },
        agent_ids: { type: 'array', items: { type: 'string' }, description: 'Explicit candidate agent ids instead of all agents/participants.' },
        include_inactive: { type: 'boolean', description: 'Include disabled agents.' },
      },
      additionalProperties: false,
    };
    static help = 'Use role-select to pick the right bot for a job (coordinator, compactor, engineer, qa, etc.).';

    async _execute(params = {}) {
      let service = this.roleService();
      let query = {
        roleID: normalizeRoleID(params.role_id ?? params.roleID ?? params.role),
        authority: params.authority,
        sessionID: this.currentSessionID(params),
        includeInactive: params.include_inactive === true || params.includeInactive === true,
      };
      if (Array.isArray(params.agent_ids) || Array.isArray(params.agentIDs)) {
        let ids = Array.isArray(params.agent_ids) ? params.agent_ids : params.agentIDs;
        query.agents = ids.map((id) => ({ id: normalizeString(id), name: normalizeString(id) })).filter((agent) => agent.id);
      }
      let agents = await service.selectAgents(query);
      return {
        agents,
        count: agents.length,
        role_id: query.roleID || null,
        authority: query.authority || null,
        session_id: query.sessionID || null,
      };
    }
  }

  class RoleWhoAmITool extends RoleTool {
    static featureName = 'role-whoami';
    static frameType = 'RoleWhoAmIToolFrame';
    static displayName = 'Resolve my role';
    static description = 'Resolve the calling agent\'s active role in the current or given session.';
    static inputSchema = {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Session to resolve in; defaults to the current session.' },
      },
      additionalProperties: false,
    };
    static help = 'Use role-whoami to check which role and authority names are in effect for you.';

    async _execute(params = {}) {
      let service = this.roleService();
      let agentID = this.actorAgentID();
      let sessionID = this.currentSessionID(params) || null;
      if (!agentID)
        throw roleError('role-whoami requires a calling agent');
      let resolved = service.resolveRole({
        sessionID,
        agentID,
        agent: this.context?.agent || null,
      });
      return {
        agentID,
        sessionID,
        roleID: resolved.roleID,
        name: resolved.role?.name || null,
        role: resolved.role ? cloneRole(resolved.role) : null,
        source: resolved.source,
        authority: resolved.role ? [ ...resolved.role.authority ] : [],
      };
    }
  }

  return {
    'role-list': RoleListTool,
    'role-get': RoleGetTool,
    'role-create': RoleCreateTool,
    'role-update': RoleUpdateTool,
    'role-delete': RoleDeleteTool,
    'role-bind': RoleBindTool,
    'role-select': RoleSelectTool,
    'role-whoami': RoleWhoAmITool,
  };
}
