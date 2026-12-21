'use strict';

import * as coordinatorDefault from './library/coordinator-default.mjs';
import * as coordinatorLoop from './library/coordinator-loop.mjs';
import * as engineer from './library/engineer.mjs';
import * as qa from './library/qa.mjs';
import * as design from './library/design.mjs';
import * as coordinatorV6 from './library/coordinator-v6.mjs';
import * as workerDefault from './library/worker-default.mjs';

// The template a coordinator bot should start from when it has no opinion.
// Designated explicitly rather than implied by insertion order, so "the
// default coordinator" is a fact the suite can assert instead of a convention
// living in the reader's head: before this, the registry was a bare map with
// no default at all, and the two coordinator candidates each covered half the
// job (v6: Vision spine, team-blind; loop: team phases, no Vision spine).
export const DEFAULT_BEHAVIOR_SCRIPT_ID = 'coordinator-default';

// Owner Vision 2026-12-21: all bots get default scripts by default — the
// coordinator role gets coordinator-default, non-coordinators get
// worker-default. These two are the built-in options injected into the Agentic
// Script Select Box (and always available, even on a fresh instance).
export const DEFAULT_COORDINATOR_SCRIPT_ID = 'coordinator-default';
export const DEFAULT_WORKER_SCRIPT_ID = 'worker-default';
export const DEFAULT_BEHAVIOR_SCRIPT_ID_FOR_ROLE = Object.freeze({
  coordinator: DEFAULT_COORDINATOR_SCRIPT_ID,
  worker: DEFAULT_WORKER_SCRIPT_ID,
});

const REGISTRY = new Map([
  [ coordinatorDefault.id, coordinatorDefault ],
  [ coordinatorLoop.id, coordinatorLoop ],
  [ engineer.id, engineer ],
  [ qa.id, qa ],
  [ design.id, design ],
  [ coordinatorV6.id, coordinatorV6 ],
  [ workerDefault.id, workerDefault ],
]);

/** The default template id for an agent role (coordinator flag => coordinator). */
export function defaultBehaviorScriptIDForRole(isCoordinator = false) {
  return isCoordinator === true ? DEFAULT_COORDINATOR_SCRIPT_ID : DEFAULT_WORKER_SCRIPT_ID;
}

/** The built-in template for an agent role, or null when unavailable. */
export function getDefaultBehaviorScriptForRole(isCoordinator = false) {
  return getBehaviorScript(defaultBehaviorScriptIDForRole(isCoordinator));
}

/**
 * The built-in Agentic Script options for the Select Box:
 * Kikx Built-in: Coordinator, Kikx Built-in: Worker.
 */
export function listBuiltInAgentScripts() {
  let entries = [
    [ DEFAULT_COORDINATOR_SCRIPT_ID, 'coordinator', 'Kikx Built-in: Coordinator' ],
    [ DEFAULT_WORKER_SCRIPT_ID, 'worker', 'Kikx Built-in: Worker' ],
  ];
  let options = [];
  for (let [ templateID, role, label ] of entries) {
    let template = getBehaviorScript(templateID);
    if (!template)
      continue;
    options.push({
      id: `builtin:${role}`,
      role,
      templateID,
      label,
      source: template.script,
    });
  }
  return options;
}

export function getBehaviorScript(id) {
  let entry = typeof id === 'string' ? REGISTRY.get(id.trim()) : undefined;
  if (!entry)
    return null;

  return {
    id: entry.id,
    name: entry.name,
    description: entry.description,
    script: entry.script,
    ir: entry.ir,
    isDefault: entry.id === DEFAULT_BEHAVIOR_SCRIPT_ID,
  };
}

export function listBehaviorScripts() {
  return [ ...REGISTRY.values() ].map((entry) => ({
    id: entry.id,
    name: entry.name,
    description: entry.description,
    isDefault: entry.id === DEFAULT_BEHAVIOR_SCRIPT_ID,
  }));
}

export function isBehaviorScriptID(id) {
  return typeof id === 'string' && REGISTRY.has(id.trim());
}
