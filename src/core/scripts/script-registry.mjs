'use strict';

import * as coordinatorLoop from './library/coordinator-loop.mjs';
import * as engineer from './library/engineer.mjs';
import * as qa from './library/qa.mjs';
import * as design from './library/design.mjs';
import * as coordinatorV6 from './library/coordinator-v6.mjs';

const REGISTRY = new Map([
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
  };
}

export function listBehaviorScripts() {
  return [ ...REGISTRY.values() ].map((entry) => ({
    id: entry.id,
    name: entry.name,
    description: entry.description,
  }));
}

export function isBehaviorScriptID(id) {
  return typeof id === 'string' && REGISTRY.has(id.trim());
}
