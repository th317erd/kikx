'use strict';

import { resolveSocialRoleService } from '../agents/social-role-resolution.mjs';

export { resolveSocialRoleService };

// Optional core bridge to the bundled social-roles plugin's service. The brief
// template does not import the plugin directly: if the public `socialRoles`
// service is registered, the resolved role's briefBlock is appended to Brief A.
// If the plugin is absent or fails, the legacy brief is unchanged.

export function buildSocialRolePromptLines(context = {}) {
  let service = resolveSocialRoleService(context);
  if (!service || typeof service.getPromptForAgent !== 'function')
    return [];

  try {
    let sessionID = context.session?.id || context.frame?.sessionID || null;
    let agentID = context.agent?.id || context.agentID || null;
    let prompt = service.getPromptForAgent({
      sessionID,
      agentID,
      agent: context.agent || null,
    });
    let block = typeof prompt?.briefBlock === 'string' ? prompt.briefBlock.trim() : '';
    if (!block)
      return [];
    let label = prompt.name || prompt.roleID || 'role';
    let idSuffix = prompt.roleID ? ` (${prompt.roleID})` : '';
    return [ `[ROLE: ${label}${idSuffix}]`, ...block.split(/\r?\n/) ];
  } catch {
    return [];
  }
}
