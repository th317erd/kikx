'use strict';

// Owner Vision 2026-12-21 (R1): "generate a structured script AS A TODO LIST…
// bind to script steps — it is literally a script, and the bot is itself the
// runtime." A structured plan tree (steps with instructions, definition of
// done, required proof, children) compiles into:
//   - a todo tree (the structured work state), and
//   - an AGIS behavior script with one phase per todo step, bound 1:1.
//
// Phase order follows the runtime's post-order focus traversal (children before
// their parent milestone), so completing a focused todo advances both focus and
// the script PC in lockstep (the single step cursor from P1c).

import { compileScriptSource } from './script-compiler.mjs';
import { validateScriptIR } from './script-ir.mjs';

const PLAN_EVENTS = `events {
  endTurn -> "Agentic Script execution is not complete — this turn cannot stop on that reason. Stopping needs a permitted exit: responding-to-user WITH your reply carried in the summary (that summary IS the evidence you answered the owner); task-complete once every todo is complete; blocked or error only for a real blocker or a real failure. If work remains, take the next unblocked todo. If you are waiting on the owner, ask with question-create and keep going."
  userResponded -> "Fold the answer into the focused todo, clear its blocker, and continue at your active phase."
}`;

function safeProseText(value) {
  return String(value ?? '').replaceAll('<<<', '< < <').trim();
}

function normalizeStepNode(node, index) {
  if (!node || typeof node !== 'object' || Array.isArray(node))
    throw new TypeError(`plan[${index}] must be an object`);
  let title = typeof node.title === 'string' ? node.title.trim() : '';
  if (title === '')
    throw new TypeError(`plan[${index}] requires a non-empty title`);
  return {
    id: typeof node.id === 'string' && node.id.trim() !== '' ? node.id.trim() : null,
    title,
    notes: typeof node.notes === 'string'
      ? node.notes.trim()
      : (typeof node.instructions === 'string' ? node.instructions.trim() : ''),
    owner: typeof node.owner === 'string' ? node.owner.trim() : '',
    cwd: typeof node.cwd === 'string' ? node.cwd.trim() : '',
    definitionOfDone: typeof node.definitionOfDone === 'string'
      ? node.definitionOfDone.trim()
      : (typeof node.definition_of_done === 'string' ? node.definition_of_done.trim() : ''),
    requiredProof: typeof node.requiredProof === 'string'
      ? node.requiredProof.trim()
      : (typeof node.required_proof === 'string' ? node.required_proof.trim() : ''),
    children: Array.isArray(node.children) ? node.children : [],
  };
}

function flattenPlanNodes(plan, { parentID = null, usedIDs = new Set(), counter = { value: 0 }, out = [] } = {}) {
  if (!Array.isArray(plan))
    throw new TypeError('plan must be an array of steps');

  for (let index = 0; index < plan.length; index += 1) {
    let node = normalizeStepNode(plan[index], index);
    let id = node.id;
    if (id == null) {
      do {
        counter.value += 1;
        id = `t${counter.value}`;
      } while (usedIDs.has(id));
    } else if (usedIDs.has(id)) {
      throw new TypeError(`plan step id "${id}" is duplicated`);
    }
    usedIDs.add(id);

    let entry = {
      id,
      parentID,
      title: node.title,
      notes: node.notes,
      owner: node.owner,
      cwd: node.cwd,
      definitionOfDone: node.definitionOfDone,
      requiredProof: node.requiredProof,
    };
    out.push(entry);
    if (node.children.length > 0)
      flattenPlanNodes(node.children, { parentID: id, usedIDs, counter, out });
  }

  return out;
}

function stepProse(entry) {
  let lines = [ `Work the focused TODO step "${safeProseText(entry.title)}".` ];
  if (entry.notes !== '')
    lines.push(`Instructions: ${safeProseText(entry.notes)}`);
  if (entry.definitionOfDone !== '')
    lines.push(`Definition of done: ${safeProseText(entry.definitionOfDone)}`);
  if (entry.requiredProof !== '')
    lines.push(`Required proof: ${safeProseText(entry.requiredProof)}`);
  lines.push('Stay on this step until it is complete and its required proof is recorded, then advance to the next step.');
  return lines.join('\n  ');
}

/**
 * Compile a structured plan tree into a todo tree + an AGIS script whose phases
 * are bound 1:1 to the todo steps (post-order: children before parent).
 *
 * Returns `{ scriptName, script, ir, phases, binding, todos, firstTodoID }`.
 */
export function compilePlanToScript(plan, options = {}) {
  if (!Array.isArray(plan) || plan.length === 0)
    throw new TypeError('plan must be a non-empty array of steps');

  let name = typeof options.name === 'string' && options.name.trim() !== ''
    ? options.name.trim()
    : 'plan';
  let scriptName = `plan_${name.replace(/[^A-Za-z0-9_]+/g, '_')}`;

  // `todos` is the pre-order seed list (parents before children); the script
  // phases follow the post-order step order the runtime traverses.
  let todos = flattenPlanNodes(plan);

  let postOrder = [];
  let byParent = new Map();
  for (let entry of todos) {
    let key = entry.parentID || null;
    if (!byParent.has(key))
      byParent.set(key, []);
    byParent.get(key).push(entry);
  }
  let walk = (parentID) => {
    for (let entry of byParent.get(parentID) || []) {
      walk(entry.id);
      postOrder.push(entry);
    }
  };
  walk(null);

  let phaseIDs = postOrder.map((_, index) => `step_${index + 1}`);
  let firstPhaseID = phaseIDs[0];
  let binding = postOrder.map((entry, index) => ({ phaseID: phaseIDs[index], todoID: entry.id }));

  let lines = [ `SCRIPT ${scriptName}`, '', PLAN_EVENTS, '',
    '>>>This script is your structured plan as a todo list. Each phase is one TODO step bound to a todo item; the step you are focused on is the phase you are on. Complete the focused step with its required proof, then advance.<<<', '',
  ];

  for (let index = 0; index < postOrder.length; index += 1) {
    let entry = postOrder[index];
    let nextPhaseID = phaseIDs[index + 1] || firstPhaseID;
    lines.push(`phase ${phaseIDs[index]} {`);
    lines.push(`  >>>${stepProse(entry)}<<<`);
    lines.push('  branch {');
    // Structured predicate evaluated by the runtime on completion/next-step:
    // the just-completed focused todo is complete, so the step moves on.
    lines.push(`    @focus.complete -> goto ${nextPhaseID}`);
    lines.push('    "Work remains on this step" -> continue');
    lines.push('  }');
    lines.push('}', '');
  }

  lines.push('>>>Check next todo list item; if none, end turn.<<<', '', 'END', '');
  let script = lines.join('\n');

  let ir = compileScriptSource(script);
  let validation = validateScriptIR(ir);
  if (!validation.ok)
    throw new TypeError(`generated plan script is invalid: ${validation.errors.join('; ')}`);

  return {
    scriptName,
    script,
    ir,
    phases: ir.phases.length,
    binding,
    todos,
    firstTodoID: binding[0].todoID,
  };
}
