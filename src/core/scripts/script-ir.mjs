'use strict';

import { MAX_BEHAVIOR_SCRIPT_LENGTH } from '../agents/script-limits.mjs';
import { SCRIPT_EVENT_NAMES } from './script-events.mjs';
import { BRANCH_PREDICATE_TYPES, isKnownBranchPredicate } from './script-predicates.mjs';

// P5(a) — deterministic structural validation of compiled script IR
// (plan §12.2(5), §7 P5). The model is the compiler; this proves SHAPE only:
// every goto resolves, no empty handlers, size within the script cap,
// known version. Semantics stay with the model at execution time.

export const SCRIPT_IR_VERSION = 1;

// Carry-through normalizer for the agent-record field: accepts a plain
// object or null, drops anything else (validation is validateScriptIR's job).
export function normalizeScriptIRFieldValue(value) {
  if (value == null)
    return null;
  if (typeof value === 'object' && !Array.isArray(value))
    return value;
  return null;
}

// Program counter for stepped execution (plan §12.2(7)): which phase the
// script is at, which lap (outer-loop pass), and when it last moved.
// Storing valid IR starts a fresh run at the first phase, lap 1.
export function initializeScriptPC(ir, now = new Date().toISOString()) {
  let first = Array.isArray(ir?.phases) && ir.phases.length > 0 ? ir.phases[0] : null;
  let phase = first && typeof first.id === 'string' && first.id !== '' ? first.id : null;
  return { phase, lap: 1, updatedAt: now };
}

export function normalizeScriptPCFieldValue(value) {
  if (value == null || typeof value !== 'object' || Array.isArray(value))
    return null;
  return {
    phase: typeof value.phase === 'string' && value.phase !== '' ? value.phase : null,
    lap: Number.isFinite(value.lap) && value.lap >= 1 ? Math.trunc(value.lap) : 1,
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : null,
  };
}

const DIRECTIVE_KEYS = new Set([ 'goto', 'say', 'continue', 'ask', 'end' ]);

// Event names the runtime can actually raise. Imported from script-events.mjs
// rather than copied: a second hardcoded list would reject a newly added event
// as "unknown" while the runtime happily raised it. That module has no imports
// of its own, so this cannot form a cycle. An unknown name is still worth
// surfacing, because a handler the runtime never looks up is dead text that
// reads like a working guard.
const KNOWN_EVENTS = new Set(SCRIPT_EVENT_NAMES);

// Shared directive check, used for BOTH branch arms and event handlers. Before
// this the validator never walked `events` at all, so every rule below was
// bypassable one line away inside `events { }`: a dangling goto, a banned
// "end", an empty handler, a duplicate key. One function, one rule set.
function validateDirective(directive, labels, errors, where) {
  if (directive == null || typeof directive !== 'object' || Array.isArray(directive)) {
    errors.push(`${where}: directive must be an object`);
    return;
  }
  const keys = Object.keys(directive);
  if (keys.length === 0) {
    errors.push(`${where}: empty directive`);
    return;
  }
  if (!keys.some((k) => DIRECTIVE_KEYS.has(k))) {
    errors.push(`${where}: unknown directive ${truncate(JSON.stringify(directive))}`);
    return;
  }
  if ('goto' in directive) {
    const target = directive.goto;
    if (typeof target !== 'string' || target.trim() === '')
      errors.push(`${where}: goto requires a label string`);
    else if (!labels.has(target))
      errors.push(`${where}: unknown label "${target}" in goto`);
  }
  if ('end' in directive)
    errors.push(`${where}: "end" is not permitted — v1 has no terminal branch (§12.2(7))`);
  if ('say' in directive && (typeof directive.say !== 'string' || directive.say.trim() === ''))
    errors.push(`${where}: say requires a non-empty string`);
}

function validateEventBlock(events, labels, errors, where) {
  if (events == null)
    return false;
  if (typeof events !== 'object' || Array.isArray(events)) {
    errors.push(`${where}: events must be an object when present`);
    return false;
  }
  const names = Object.keys(events);
  for (const name of names) {
    if (!KNOWN_EVENTS.has(name))
      errors.push(`${where}: unknown event "${name}" (known: ${[ ...KNOWN_EVENTS ].join(', ')})`);
    validateDirective(events[name], labels, errors, `${where} event ${name}`);
  }
  return names.length > 0;
}

export function validateScriptIR(ir) {
  const errors = [];

  if (ir == null || typeof ir !== 'object' || Array.isArray(ir))
    return fail([ 'IR must be an object' ]);

  if (ir.version !== SCRIPT_IR_VERSION)
    errors.push(`unknown IR version: ${String(ir.version)} (expected ${SCRIPT_IR_VERSION})`);

  const serialized = safeSerialize(ir);
  if (serialized.length > MAX_BEHAVIOR_SCRIPT_LENGTH)
    errors.push(
      `IR size cap exceeded: ${serialized.length} > ${MAX_BEHAVIOR_SCRIPT_LENGTH} bytes`,
    );

  if (!Array.isArray(ir.phases) || ir.phases.length === 0) {
    errors.push('IR must declare at least one phase');
    return fail(errors);
  }

  const labels = new Set();
  for (const phase of ir.phases) {
    if (phase == null || typeof phase !== 'object')
      continue;
    const id = typeof phase.id === 'string' ? phase.id.trim() : '';
    if (id === '')
      errors.push('phase is missing a string id');
    else if (labels.has(id))
      errors.push(`duplicate phase id: ${id}`);
    else
      labels.add(id);
  }

  // Script-global handlers, validated against the full label set.
  validateEventBlock(ir.events, labels, errors, 'script');

  for (const phase of ir.phases) {
    if (phase == null || typeof phase !== 'object')
      continue;
    const id = typeof phase.id === 'string' ? phase.id : '<missing id>';
    const branch = phase.branch;
    const hasEvents = validateEventBlock(phase.events, labels, errors, `phase ${id}`);

    if (!Array.isArray(branch) || branch.length === 0) {
      if (!hasEvents)
        errors.push(`phase ${id}: no branch and no event handlers`);
      continue;
    }

    for (const arm of branch) {
      if (arm == null || typeof arm !== 'object') {
        errors.push(`phase ${id}: branch arm must be an object`);
        continue;
      }
      const hasWhen = typeof arm.when === 'string' && arm.when.trim() !== '';
      const predicateType = arm.predicate == null
        ? null
        : (typeof arm.predicate === 'string' ? arm.predicate : arm.predicate?.type);
      if (arm.predicate != null && !isKnownBranchPredicate(predicateType)) {
        errors.push(
          `phase ${id}: unknown branch predicate "${truncate(predicateType)}" `
          + `(known: ${BRANCH_PREDICATE_TYPES.join(', ')})`,
        );
      }
      if (!hasWhen && arm.predicate == null)
        errors.push(`phase ${id}: branch arm missing a "when" question`);
      const then = arm.then;
      if (!Array.isArray(then)) {
        errors.push(`phase ${id}: branch arm missing directive list`);
        continue;
      }
      if (then.length === 0) {
        errors.push(`phase ${id}: empty directive list for "${truncate(arm.when)}"`);
        continue;
      }
      for (const directive of then)
        validateDirective(directive, labels, errors, `phase ${id}`);
    }
  }

  if (errors.length > 0)
    return fail(errors);
  return { ok: true, errors: [], labels: [ ...labels ] };
}

function fail(errors) {
  return { ok: false, errors };
}

function safeSerialize(value) {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

function truncate(text) {
  const value = String(text ?? '');
  return value.length > 60 ? `${value.slice(0, 57)}...` : value;
}
