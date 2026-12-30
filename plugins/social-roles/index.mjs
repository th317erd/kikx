'use strict';

import { createRoleTools } from './tools.mjs';
import { SERVICE_NAME, createSocialRoleService } from './service.mjs';

export { SERVICE_NAME, SocialRoleService, createSocialRoleService } from './service.mjs';
export { DEFAULT_ROLE_ID, COORDINATOR_ROLE_ID, COMPACTION_ROLE_ID, OCR_ROLE_ID, DRONE_ROLE_ID } from './role.mjs';

export const TOOL_NAMES = Object.freeze([
  'role-list',
  'role-get',
  'role-create',
  'role-update',
  'role-delete',
  'role-bind',
  'role-select',
  'role-whoami',
]);

export function setup(provide) {
  provide(({ registry, registerService, properties, context } = {}) => {
    registerService?.(SERVICE_NAME, {
      factory: async () => {
        let service = createSocialRoleService({
          properties: properties || null,
          context: context || null,
        });
        await service.initialize();
        return service;
      },
      shutdown: async (instance) => {
        if (instance && typeof instance.shutdown === 'function')
          await instance.shutdown();
      },
    });

    let PluginInterface = registry?.getClass?.('PluginInterface');
    if (!PluginInterface)
      return;

    let tools = createRoleTools(PluginInterface);
    for (let [ name, ToolClass ] of Object.entries(tools))
      registry.registerTool?.(name, ToolClass);
  });
}

export default setup;
