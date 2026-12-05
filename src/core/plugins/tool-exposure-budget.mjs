'use strict';

import { estimateTokens } from './agent-context-budget.mjs';

// Which tools a small context window can afford to be shown.
//
// The defect this closes: `shouldExposeLoopTool` filtered on `isCoordinator`
// alone, so every agent was sent every core tool schema no matter how small its
// window. Measured 2026-12-05 from the real `createLoopToolDefinitions`:
//
//   ordinary bot, 9 tools   2,973 tokens
//   coordinator, 10 tools   3,216 tokens
//
// For an agent with no model tools registered that is the WHOLE tool schema
// cost, and it sat inside the same window the compaction trigger measures --
// uncounted, because `estimateRequestOverheadTokens` runs before any provider
// exists. Tools carried no importance grade at all, so nothing could be stripped.
//
// The compaction summary already carries `[high]`/`[medium]`/`[low]` grades
// chosen by window (`selectCompactionLevels`). This module gives tools the SAME
// three grades, so "high/medium/low" means one thing across summaries and tool
// schemas, and selects the set that fits a budget derived from the window.
//
// Pure and leaf: no provider, no registry, no I/O.

export const TOOL_IMPORTANCE_LEVELS = [ 'high', 'medium', 'low' ];

// The schema budget as a FRACTION OF THE WINDOW, because that is the only
// quantity the rest of the system reasons in.
//
// Why not a fixed reserve: the entire core inventory is 2,973 tokens, so any
// fixed reserve at or above it never binds, and the selection becomes
// decoration. The first design here used `max(3500, window/4)`, which exceeded
// the whole inventory on every window from 8k to 128k -- measured, it dropped
// nothing, anywhere.
//
// Why 5%: the compaction trigger fires at 0.3 x hardLimit, and the invariant it
// protects is `prompt + tools + history <= window`. Spending 5% of the window on
// tools keeps schemas at about a sixth of the trigger, so the fixed cost can
// never make the trigger permanently true -- measured, 2,973 tokens of ungraded
// schemas are 30% of the trigger on a 32k window, which would force a compaction
// pass on a session that never received a single message.
export const TOOL_SCHEMA_BUDGET_RATIO = 0.05;

// Grades. `high` is the turn-protocol floor: `end-turn` is how a turn legally
// ends, `continue-turn` hands the turn off, `progress` is the mandatory cadence
// report, `stop` halts the loop. A bot without these cannot participate in the
// turn contract at all, so they are never dropped -- at any budget, including 0.
// `medium` is the bot's own script machinery plus its persona. `low` is
// convenience.
const TOOL_IMPORTANCE = new Map([
  [ 'end-turn', 'high' ],
  [ 'continue-turn', 'high' ],
  [ 'progress', 'high' ],
  [ 'stop', 'high' ],
  [ 'script-set', 'medium' ],
  [ 'next-step', 'medium' ],
  [ 'script-get', 'medium' ],
  [ 'set-character', 'medium' ],
  [ 'help', 'low' ],
  // `route` is medium, not low: for a coordinator it is the delegation
  // channel, and a coordinator that cannot route is not a smaller coordinator,
  // it is a bot with a team it cannot address.
  [ 'route', 'medium' ],
]);

// An ungraded tool (a plugin's, or one added to the inventory without a grade
// here) is LOW, not high: an unknown cost must never be able to crowd out the
// protocol floor, and defaulting to `high` would make every future tool
// undroppable by accident.
export const DEFAULT_TOOL_IMPORTANCE = 'low';

// The tools an agent needs to OPERATE a behavior script, as opposed to merely
// holding one.
//
// `set-character` is deliberately absent: it writes the persona, it does not
// drive the script, and a scripted agent that cannot rename itself is intact.
// `script-set` and `script-get` are both present because a scripted agent may
// legitimately rewrite or inspect its own program mid-lap.
export const SCRIPT_MACHINERY_TOOLS = [ 'script-set', 'next-step', 'script-get' ];

export function toolImportance(toolName) {
  let name = typeof toolName === 'string' ? toolName.trim() : '';
  return TOOL_IMPORTANCE.get(name) || DEFAULT_TOOL_IMPORTANCE;
}

// Serialized cost of one tool definition, in tokens, using the same chars/4
// estimator core already uses for messages (`estimateTokens` in
// agent-context-budget.mjs). A provider may measure differently; this is the
// number the TRIGGER sees, so it must match what core counts.
export function toolDefinitionTokens(definition, estimate = estimateTokens) {
  if (definition == null)
    return 0;

  try {
    return estimate(definition);
  } catch (_error) {
    return 0;
  }
}

export function toolDefinitionsTokens(definitions, estimate = estimateTokens) {
  let list = Array.isArray(definitions) ? definitions : [];
  let total = 0;
  for (let definition of list)
    total += toolDefinitionTokens(definition, estimate);

  return total;
}

// Schema budget for a window. Returns null when the window is unknown or
// invalid, which callers must treat as "do not filter" -- the same conservative
// contract `selectCompactionLevels` uses. Losing a must-keep tool because a
// window could not be resolved would be worse than exceeding a budget.
export function toolSchemaBudgetTokens(contextWindowTokens) {
  let window = Number(contextWindowTokens);
  if (!Number.isFinite(window) || window < 1)
    return null;

  return Math.floor(window * TOOL_SCHEMA_BUDGET_RATIO);
}

// The tools a given agent must keep regardless of budget.
//
// This is the hazard that makes window-only grading unsafe. `refuseScriptedEndTurn`
// refuses `end-turn` from a scripted agent unless the reason is `blocked` or
// `error`, and its scripts are not done, so the agent must be able to take the
// next step (`next-step`) and to halt (`stop`). Strip those for a small window
// and the agent cannot legally end its turn and cannot advance -- not a smaller
// toolset, a trap. Capability therefore outranks the budget: exceeding a schema
// budget costs tokens, trapping the agent costs the turn and the work in it.
export function requiredToolNamesFor({ hasScript = false, isCoordinator = false } = {}) {
  let names = [];
  if (isCoordinator === true)
    names.push('route');

  if (hasScript === true)
    names.push(...SCRIPT_MACHINERY_TOOLS, 'stop');

  return names;
}

// Select the group of tool definitions that fits `budgetTokens`.
//
// Order of decisions, and why:
//   1. Required names are kept first -- the capability floor above.
//   2. The `high` group is kept WHOLE and unconditionally. A bot missing
//      `end-turn` cannot end a turn, which is worse than an over-budget schema
//      set; the compaction trigger above this layer is what forces a pass when
//      the request really is too large.
//   3. `medium`, then `low`, each added WHOLE if the remainder fits. Whole-group
//      inclusion means a bot never receives `next-step` while missing the rest
//      of the script machinery, which would advertise a step it cannot take.
//      Because `low` is considered last it is dropped first.
//
// Returns the kept definitions plus what was dropped, so the decision is
// inspectable rather than implied.
export function selectToolsWithinBudget(definitions, {
  contextWindowTokens,
  budgetTokens,
  estimate = estimateTokens,
  importanceOf = toolImportance,
  requiredNames = [],
} = {}) {
  let list = Array.isArray(definitions) ? definitions : [];
  let budget = budgetTokens == null ? toolSchemaBudgetTokens(contextWindowTokens) : budgetTokens;

  // Unknown budget: never filter.
  if (budget == null || !Number.isFinite(Number(budget))) {
    return {
      definitions: list.slice(),
      droppedNames: [],
      requiredNames: [],
      schemaTokens: toolDefinitionsTokens(list, estimate),
      budgetTokens: null,
    };
  }

  budget = Math.max(0, Math.trunc(Number(budget)));
  let required = new Set(Array.isArray(requiredNames) ? requiredNames : []);

  let kept = [];
  let droppedNames = [];
  let keptNames = new Set();
  let used = 0;

  let keep = (definition) => {
    kept.push(definition);
    if (typeof definition?.name === 'string')
      keptNames.add(definition.name);
    used += toolDefinitionTokens(definition, estimate);
  };

  // 1. Capability floor.
  for (let definition of list) {
    if (required.has(definition?.name) && !keptNames.has(definition?.name))
      keep(definition);
  }

  // 2 + 3. Importance groups, whole, in order.
  let groups = new Map(TOOL_IMPORTANCE_LEVELS.map((level) => [ level, [] ]));
  for (let definition of list) {
    if (keptNames.has(definition?.name))
      continue;

    groups.get(importanceOf(definition?.name)).push(definition);
  }

  for (let level of TOOL_IMPORTANCE_LEVELS) {
    let group = groups.get(level);
    if (group.length === 0)
      continue;

    let groupTokens = toolDefinitionsTokens(group, estimate);
    if (level === 'high' || used + groupTokens <= budget) {
      for (let definition of group)
        keep(definition);
      continue;
    }

    droppedNames.push(...group.map((definition) => definition?.name).filter(Boolean));
  }

  return {
    definitions: kept,
    droppedNames,
    requiredNames: [ ...required ].filter((name) => keptNames.has(name)),
    schemaTokens: used,
    budgetTokens: budget,
  };
}
