'use strict';

export const BEHAVIOR_SCRIPT_FIELD = 'behaviorScript';
export const BEHAVIOR_SCRIPT_IR_FIELD = 'behaviorScriptIR';
export const BEHAVIOR_SCRIPT_COMPILED_AT_FIELD = 'behaviorScriptCompiledAt';
export const BEHAVIOR_SCRIPT_PC_FIELD = 'behaviorScriptPC';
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
