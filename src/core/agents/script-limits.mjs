'use strict';

export const BEHAVIOR_SCRIPT_FIELD = 'behaviorScript';
export const BEHAVIOR_SCRIPT_IR_FIELD = 'behaviorScriptIR';
export const BEHAVIOR_SCRIPT_COMPILED_AT_FIELD = 'behaviorScriptCompiledAt';
export const BEHAVIOR_SCRIPT_PC_FIELD = 'behaviorScriptPC';
export const BEHAVIOR_SCRIPT_ORIGIN_FIELD = 'behaviorScriptOrigin';
export const SCRIPT_STALL_GUARD_FIELD = 'scriptStallGuard';

export const MAX_BEHAVIOR_SCRIPT_LENGTH = 16384;

export function normalizeBehaviorScript(value, fieldName = BEHAVIOR_SCRIPT_FIELD) {
  if (value == null)
    return '';

  if (typeof value !== 'string')
    throw new TypeError(`${fieldName} must be a string`);

  if (value.length > MAX_BEHAVIOR_SCRIPT_LENGTH)
    throw new TypeError(`${fieldName} must be ${MAX_BEHAVIOR_SCRIPT_LENGTH} characters or fewer`);

  return value;
}


// Provenance of an agent's Agentic Script (Owner Vision 2026-12-21 §3.1):
// distinguishes an untouched role default from an authored/cleared script.
export const BEHAVIOR_SCRIPT_ORIGINS = Object.freeze([
  'default-coordinator',
  'default-worker',
  'custom',
  'none',
]);

export function normalizeBehaviorScriptOrigin(value, script = '') {
  if (typeof value === 'string' && BEHAVIOR_SCRIPT_ORIGINS.includes(value.trim()))
    return value.trim();

  // Legacy / unspecified: derive from the text (empty => none, otherwise custom).
  return typeof script === 'string' && script.trim() !== '' ? 'custom' : 'none';
}
