'use strict';

// Optional bridge to the bundled social-roles plugin's service. The core brief
// template does not import the plugin directly: if the public `socialRoles`
// service is registered, the resolved role's briefBlock is appended to Brief A.
// If the plugin is absent or fails, the legacy brief is unchanged.

export function resolveSocialRoleService(context = {}) {
  let services = context?.services || null;
  let direct = context?.socialRoles || services?.socialRoles || null;
  if (direct)
    return direct;

  for (let container of [ services?.context, context?.context, services ]) {
    if (!container)
      continue;
    if (typeof container.has === 'function' && typeof container.require === 'function') {
      try {
        if (container.has('socialRoles'))
          return container.require('socialRoles');
      } catch {}
    }
    if (typeof container.get === 'function') {
      try {
        let value = container.get('socialRoles');
        if (value)
          return value;
      } catch {}
    }
  }
  return null;
}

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
