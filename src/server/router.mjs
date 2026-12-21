'use strict';

import { writeJSON } from './http-helpers.mjs';
import { serveStaticRequest } from './static-files.mjs';
import { handlePluginRoutes } from './routes/plugin-routes.mjs';
import { handlePluginAssetRoutes } from './routes/plugin-asset-routes.mjs';
import { handleInfraRoutes } from './routes/infra-routes.mjs';
import { handleAccountRoutes } from './routes/account-routes.mjs';
import { handleSessionRoutes } from './routes/session-routes.mjs';
import { handleQuestionRoutes } from './routes/question-routes.mjs';
import { handleFrameFeedRoutes } from './routes/frame-feed-routes.mjs';
import { handleAgentRoutes } from './routes/agent-routes.mjs';
import { handleAgentScriptRoutes } from './routes/agent-scripts-routes.mjs';
import { handleTagRoutes } from './routes/tag-routes.mjs';
import { handleImageProxyRoute } from './routes/image-proxy-route.mjs';
import { handleDatabaseRoutes } from './routes/database-routes.mjs';
import { handleTeamRoutes } from './routes/team-routes.mjs';
import { handleAuthRoutes } from './routes/auth-routes.mjs';
import { handlePropertiesRoutes } from './routes/properties-routes.mjs';

export async function routeRequest({ request, response, context, staticRoots }) {
  if (context.has('pluginLoadPromise'))
    await context.require('pluginLoadPromise');

  if (context.has('tokenUsageLoadPromise'))
    await context.require('tokenUsageLoadPromise');

  let url = new URL(request.url, 'http://localhost');

  let handlers = [
      // Plugin routes run first so a built-in path cannot shadow a plugin route.
      handlePluginRoutes,
    handlePluginAssetRoutes,
    handleInfraRoutes,
    handleAccountRoutes,
    handleSessionRoutes,
    handleQuestionRoutes,
    handleFrameFeedRoutes,
    handleAgentRoutes,
    handleAgentScriptRoutes,
    handleTagRoutes,
    handleImageProxyRoute,
    handleDatabaseRoutes,
    handleTeamRoutes,
    handleAuthRoutes,
    handlePropertiesRoutes,
  ];

  for (let handler of handlers) {
    let handled = await handler({ request, response, url, context });
    if (handled)
      return;
  }

  if (request.method === 'GET' || request.method === 'HEAD') {
    let handled = await serveStaticRequest({ request, response, url, staticRoots });
    if (handled)
      return;
  }

  writeJSON(response, 404, {
    error: {
      message: 'Not Found',
    },
  });
}
