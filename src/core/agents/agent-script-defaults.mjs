'use strict';

import {
  BEHAVIOR_SCRIPT_FIELD,
  BEHAVIOR_SCRIPT_COMPILED_AT_FIELD,
  BEHAVIOR_SCRIPT_IR_FIELD,
  BEHAVIOR_SCRIPT_ORIGIN_FIELD,
  BEHAVIOR_SCRIPT_PC_FIELD,
  SCRIPT_STALL_GUARD_FIELD,
  normalizeBehaviorScript,
  normalizeBehaviorScriptOrigin,
} from './script-limits.mjs';
import { resolveScriptIRForSet } from '../scripts/script-compile-on-set.mjs';
import { initializeScriptPC } from '../scripts/script-ir.mjs';
import { CHAIN_DEPTH_RESET_FIELD } from '../runtime/autonomous-chain.mjs';
import {
  DEFAULT_COORDINATOR_SCRIPT_ID,
  DEFAULT_WORKER_SCRIPT_ID,
  getBehaviorScript,
} from '../scripts/script-registry.mjs';

export function scriptOriginForText(script) {
  let text = typeof script === 'string' ? script : '';
  if (text.trim() === '')
    return 'none';

  let coordinator = getBehaviorScript(DEFAULT_COORDINATOR_SCRIPT_ID);
  if (coordinator?.script === text)
    return 'default-coordinator';

  let worker = getBehaviorScript(DEFAULT_WORKER_SCRIPT_ID);
  if (worker?.script === text)
    return 'default-worker';

  return 'custom';
}

export function clearedScriptPatch() {
  return {
    [BEHAVIOR_SCRIPT_FIELD]: '',
    [BEHAVIOR_SCRIPT_IR_FIELD]: null,
    [BEHAVIOR_SCRIPT_COMPILED_AT_FIELD]: null,
    [BEHAVIOR_SCRIPT_PC_FIELD]: null,
    [BEHAVIOR_SCRIPT_ORIGIN_FIELD]: 'none',
    [SCRIPT_STALL_GUARD_FIELD]: null,
    [CHAIN_DEPTH_RESET_FIELD]: false,
  };
}

export function scriptPatchForTemplate(template) {
  if (!template?.script)
    return clearedScriptPatch();

  let now = new Date().toISOString();
  let resolved = resolveScriptIRForSet({ source: template.script, templateIR: template.ir });
  let origin = template.id === DEFAULT_COORDINATOR_SCRIPT_ID
    ? 'default-coordinator'
    : template.id === DEFAULT_WORKER_SCRIPT_ID
      ? 'default-worker'
      : scriptOriginForText(template.script);

  return {
    [BEHAVIOR_SCRIPT_FIELD]: template.script,
    [BEHAVIOR_SCRIPT_IR_FIELD]: resolved.ir,
    [BEHAVIOR_SCRIPT_COMPILED_AT_FIELD]: now,
    [BEHAVIOR_SCRIPT_PC_FIELD]: initializeScriptPC(resolved.ir, now),
    [BEHAVIOR_SCRIPT_ORIGIN_FIELD]: origin,
    [SCRIPT_STALL_GUARD_FIELD]: null,
    [CHAIN_DEPTH_RESET_FIELD]: true,
  };
}

export function scriptPatchForSource({ source, explicitIR = undefined, compiledAt = undefined, origin = undefined } = {}) {
  let text = normalizeBehaviorScript(source ?? '');
  if (text.trim() === '')
    return clearedScriptPatch();

  let resolved = resolveScriptIRForSet({
    source: text,
    ...(explicitIR !== undefined && explicitIR !== null ? { ir: explicitIR } : {}),
  });
  let now = new Date().toISOString();

  return {
    [BEHAVIOR_SCRIPT_FIELD]: text,
    [BEHAVIOR_SCRIPT_IR_FIELD]: resolved.ir,
    [BEHAVIOR_SCRIPT_COMPILED_AT_FIELD]: typeof compiledAt === 'string' && compiledAt !== ''
      ? compiledAt
      : now,
    [BEHAVIOR_SCRIPT_PC_FIELD]: initializeScriptPC(resolved.ir, now),
    [BEHAVIOR_SCRIPT_ORIGIN_FIELD]: typeof origin === 'string'
      ? normalizeBehaviorScriptOrigin(origin, text)
      : scriptOriginForText(text),
    [SCRIPT_STALL_GUARD_FIELD]: null,
    [CHAIN_DEPTH_RESET_FIELD]: true,
  };
}
