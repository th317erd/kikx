'use strict';

import { BEHAVIOR_SCRIPT_FIELD } from '../agents/script-limits.mjs';
import { DEFAULT_BEHAVIOR_SCRIPT_ID, getBehaviorScript } from './script-registry.mjs';

// The one rule for "a coordinator that has no script gets the default one".
//
// This lived inside designation-command.mjs, which meant it only ran when a
// person typed /set-coordinator-bot. But designation is not the only door that
// creates a coordinator: session-create with `includeSelf` writes
// `coordinatorAgentID` directly (session-tools.mjs), and that path applied no
// template at all. The result was the exact thing the owner asked us to stop
// shipping: a brand new coordinator holding a team with a role and no
// discipline.
//
// Two properties matter and both are load-bearing:
//
//   1. It is a DEFAULT, not an override. An agent that already carries its own
//      script keeps it — the same derive/override rule the Vision uses. An
//      authored script is the deliberate override, so silently replacing it
//      would erase an agent's discipline at the exact moment it was trusted
//      with a team.
//   2. It never throws. By the time this runs the session already points at
//      this agent, so a failure here cannot un-appoint the coordinator; it can
//      only mean the agent stays scriptless. Callers report the problem; they
//      do not treat it as the designation failing.
//
// Returns {applied, scriptID?, reason?, error?} and never rejects.
export async function applyCoordinatorDefaultScript({ agent, agentManager } = {}) {
  let own = typeof agent?.[BEHAVIOR_SCRIPT_FIELD] === 'string' ? agent[BEHAVIOR_SCRIPT_FIELD].trim() : '';
  if (own !== '')
    return { applied: false, reason: 'agent already has its own behavior script' };

  if (typeof agentManager?.updateAgentScript !== 'function')
    return { applied: false, reason: 'agent manager cannot set behavior scripts' };

  let template = getBehaviorScript(DEFAULT_BEHAVIOR_SCRIPT_ID);
  if (!template?.script)
    return { applied: false, reason: `default template ${DEFAULT_BEHAVIOR_SCRIPT_ID} is unavailable` };

  try {
    await agentManager.updateAgentScript(agent.id, template.script, {
      ...(template.ir ? { ir: template.ir } : {}),
      ...(template.compiledAt ? { compiledAt: template.compiledAt } : {}),
    });
    return { applied: true, scriptID: DEFAULT_BEHAVIOR_SCRIPT_ID };
  } catch (error) {
    let message = error && typeof error.message === 'string' && error.message !== ''
      ? error.message
      : String(error);
    return { applied: false, error: message };
  }
}
