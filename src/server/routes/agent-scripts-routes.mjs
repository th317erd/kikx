'use strict';

import { writeJSON } from '../http-helpers.mjs';
import { listBuiltInAgentScripts } from '../../core/scripts/script-registry.mjs';

// Owner Vision 2026-12-21 (§3.1.1): the Agentic Script Select Box options.
// Built-ins are injected from code (always present, even on a fresh instance);
// copy-from-agent entries aggregate every agent's non-empty behaviorScript as a
// snapshot source. No template table is needed.
export async function handleAgentScriptRoutes({ request, response, url, context }) {
  if (request.method !== 'GET' || url.pathname !== '/api/v1/agent-scripts')
    return false;

  let builtIns = listBuiltInAgentScripts();
  let fromAgents = [];

  try {
    let agentManager = context.require('agentManager');
    let agents = typeof agentManager?.listAgents === 'function'
      ? await agentManager.listAgents({ limit: 500 })
      : [];
    fromAgents = (Array.isArray(agents) ? agents : [])
      .filter((agent) => typeof agent?.behaviorScript === 'string' && agent.behaviorScript.trim() !== '')
      .map((agent) => ({
        agentID: agent.id,
        name: agent.name || agent.id,
        label: `Copy from Agent: ${agent.name || agent.id}`,
        source: agent.behaviorScript,
        isCoordinator: agent.isCoordinator === true,
      }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  } catch (_error) {
    // Agent list unavailable: built-ins still populate the Select Box.
    fromAgents = [];
  }

  writeJSON(response, 200, { data: { builtIns, fromAgents } });
  return true;
}
