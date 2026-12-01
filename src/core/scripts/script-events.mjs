'use strict';

// P6 slice (c) (plan section 7 P6, section 12.2(7)): the event layer.
// Lookup order for script event handlers: the ACTIVE phase's handlers first,
// then the script-global block, then a per-event fallback marker. The
// teleprompter rule: handler text IS the message the bot is shown — the
// refusal and event prompts are read from script content, not hardcoded.

export const SCRIPT_EVENT_NAMES = [ 'endTurn', 'todoListEmpty', 'userResponded' ];

function sayOf(handler) {
  if (handler == null || typeof handler !== 'object')
    return null;
  return typeof handler.say === 'string' && handler.say.trim() !== '' ? handler.say : null;
}

export function resolveScriptEvent(agent, event) {
  if (typeof event !== 'string' || event === '')
    return null;

  const ir = agent?.behaviorScriptIR;
  if (ir && Array.isArray(ir.phases)) {
    const phaseID = typeof agent.behaviorScriptPC?.phase === 'string'
      ? agent.behaviorScriptPC.phase
      : null;
    const phase = phaseID ? ir.phases.find((entry) => entry.id === phaseID) : null;

    const phaseSay = sayOf(phase?.events?.[event]);
    if (phaseSay !== null)
      return { source: 'phase', say: phaseSay };

    const globalSay = sayOf(ir.events?.[event]);
    if (globalSay !== null)
      return { source: 'global', say: globalSay };
  }

  // endTurn always has a fallback so a scripted agent is never left without
  // a refusal line; other events resolve to null when the script is silent.
  if (event === 'endTurn')
    return { source: 'fallback', say: null };

  return null;
}
