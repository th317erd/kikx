'use strict';

// Structured branch predicates (owner Vision R1 follow-up): the runtime
// evaluates these against the agent's live todo state when `next-step` moves
// without an explicit target, instead of leaving every branch condition as
// free text for the model to interpret. Free-text arms remain valid and are
// simply skipped by the evaluator, so existing scripts keep working.

export const BRANCH_PREDICATE_TYPES = Object.freeze([
  'focus.set',
  'focus.unset',
  'focus.open',
  'focus.complete',
  'focus.hasOpenChildren',
  'focus.noOpenChildren',
  'todos.empty',
  'todos.open',
  'todos.allComplete',
]);

const KNOWN = new Set(BRANCH_PREDICATE_TYPES);

export function isKnownBranchPredicate(type) {
  return typeof type === 'string' && KNOWN.has(type);
}

export function normalizeBranchPredicate(value) {
  let type = typeof value === 'string'
    ? value
    : (value && typeof value === 'object' ? value.type : null);
  return isKnownBranchPredicate(type) ? { type } : null;
}

export function evaluateBranchPredicate(predicate, context = {}) {
  let normalized = normalizeBranchPredicate(predicate);
  if (!normalized)
    return false;

  let state = context?.todoState && typeof context.todoState === 'object'
    ? context.todoState
    : context;
  let items = Array.isArray(state?.items) ? state.items : [];
  let flat = flattenItems(items);
  let focusID = typeof context?.completedItemID === 'string' && context.completedItemID !== ''
    ? context.completedItemID
    : focusTargetID(state?.focus);
  let focusItem = focusID ? findItem(items, focusID) : null;
  let hasOpenChildren = Boolean(focusItem)
    && Array.isArray(focusItem.children)
    && focusItem.children.some((child) => child && child.status !== 'complete');

  switch (normalized.type) {
    case 'focus.set':
      return Boolean(focusItem);
    case 'focus.unset':
      return !focusItem;
    case 'focus.open':
      return Boolean(focusItem) && focusItem.status !== 'complete';
    case 'focus.complete':
      return Boolean(focusItem) && focusItem.status === 'complete';
    case 'focus.hasOpenChildren':
      return hasOpenChildren;
    case 'focus.noOpenChildren':
      return !hasOpenChildren;
    case 'todos.empty':
      return flat.length === 0;
    case 'todos.open':
      return flat.some((item) => item.status !== 'complete');
    case 'todos.allComplete':
      return flat.length > 0 && flat.every((item) => item.status === 'complete');
    default:
      return false;
  }
}

// True when the phase carries at least one runtime-evaluable (@predicate)
// branch arm. A prose-only phase has no machine-checkable branch, so automatic
// todo-complete advancement would blindly take document order and drift the
// cursor away from what the model is actually doing; callers use this to leave
// free-text movement to an explicit next-step/goto.
export function phaseHasStructuredBranch(phase) {
  let arms = Array.isArray(phase?.branch) ? phase.branch : [];
  return arms.some((arm) => arm && normalizeBranchPredicate(arm.predicate) !== null);
}

// First matching structured arm of the current phase, or null to fall back to
// document order. A matched arm with a goto moves there; a matched arm with
// `continue` (or no goto) keeps the current phase.
export function selectStructuredBranch(phase, context = {}) {
  let arms = Array.isArray(phase?.branch) ? phase.branch : [];
  for (let arm of arms) {
    if (!arm || !arm.predicate)
      continue;
    if (!evaluateBranchPredicate(arm.predicate, context))
      continue;
    let then = Array.isArray(arm.then) ? arm.then : [];
    let goto = then.find((directive) => typeof directive?.goto === 'string' && directive.goto !== '')?.goto || null;
    if (goto)
      return { predicate: normalizeBranchPredicate(arm.predicate)?.type || '', to: goto, stay: false };
    if (then.some((directive) => directive?.continue === true))
      return { predicate: normalizeBranchPredicate(arm.predicate)?.type || '', to: null, stay: true };
    return { predicate: normalizeBranchPredicate(arm.predicate)?.type || '', to: null, stay: true };
  }
  return null;
}

function focusTargetID(focus) {
  if (!focus || typeof focus !== 'object')
    return '';
  for (let key of [ 'targetID', 'itemID', 'childID' ]) {
    if (typeof focus[key] === 'string' && focus[key] !== '')
      return focus[key];
  }
  if (Array.isArray(focus.path) && focus.path.length > 0 && typeof focus.path.at(-1) === 'string')
    return focus.path.at(-1);
  return '';
}

function flattenItems(items) {
  let out = [];
  for (let item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object')
      continue;
    out.push(item);
    if (Array.isArray(item.children))
      out.push(...flattenItems(item.children));
  }
  return out;
}

function findItem(items, id) {
  for (let item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object')
      continue;
    if (item.id === id)
      return item;
    let nested = findItem(item.children, id);
    if (nested)
      return nested;
  }
  return null;
}
