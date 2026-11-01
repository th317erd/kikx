'use strict';

import * as coordinatorLoop from './library/coordinator-loop.mjs';

const REGISTRY = new Map([
  [ coordinatorLoop.id, coordinatorLoop ],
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
