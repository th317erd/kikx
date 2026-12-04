'use strict';

import * as coordinatorDefault from './library/coordinator-default.mjs';
import * as coordinatorLoop from './library/coordinator-loop.mjs';
import * as engineer from './library/engineer.mjs';
import * as qa from './library/qa.mjs';
import * as design from './library/design.mjs';
import * as coordinatorV6 from './library/coordinator-v6.mjs';

// The template a coordinator bot should start from when it has no opinion.
// Designated explicitly rather than implied by insertion order, so "the
// default coordinator" is a fact the suite can assert instead of a convention
// living in the reader's head: before this, the registry was a bare map with
// no default at all, and the two coordinator candidates each covered half the
// job (v6: Vision spine, team-blind; loop: team phases, no Vision spine).
export const DEFAULT_BEHAVIOR_SCRIPT_ID = 'coordinator-default';

const REGISTRY = new Map([
  [ coordinatorDefault.id, coordinatorDefault ],
  [ coordinatorLoop.id, coordinatorLoop ],
  [ engineer.id, engineer ],
  [ qa.id, qa ],
  [ design.id, design ],
  [ coordinatorV6.id, coordinatorV6 ],
]);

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
