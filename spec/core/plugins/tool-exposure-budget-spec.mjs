import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_TOOL_IMPORTANCE,
  SCRIPT_MACHINERY_TOOLS,
  TOOL_SCHEMA_BUDGET_RATIO,
  requiredToolNamesFor,
  selectToolsWithinBudget,
  toolDefinitionsTokens,
  toolImportance,
  toolSchemaBudgetTokens,
} from '../../../src/core/plugins/tool-exposure-budget.mjs';
import { createLoopToolDefinitions } from '../../../src/core/plugins/agent-loop-tools.mjs';
import { estimateTokens } from '../../../src/core/plugins/agent-context-budget.mjs';

// The inventory is real, not a fixture: if core gains a tool, these numbers move
// and that is the point. Measured 2026-12-05: 2,973 tokens for a 9-tool bot,
// 3,216 for a 10-tool coordinator.
const BOT = createLoopToolDefinitions({ isCoordinator: false });
const COORDINATOR = createLoopToolDefinitions({ isCoordinator: true });

test('the core inventory is priced from the real definitions', () => {
  assert.equal(BOT.length, 9);
  assert.equal(COORDINATOR.length, 10);
  // Priced 2026-12-06 after the owner-ruled `summary` property joined the
  // progress schema (agent-supplied Update collapsed line): +66 tokens on
  // both inventories (2973 -> 3039, 3216 -> 3282).
  assert.equal(toolDefinitionsTokens(BOT), 3039);
  assert.equal(toolDefinitionsTokens(COORDINATOR), 3282);
  // Same estimator core uses for messages, so trigger and exposure agree.
  assert.equal(toolDefinitionsTokens(BOT), BOT.reduce(
    (total, definition) => total + estimateTokens(JSON.stringify(definition)), 0));
});

test('the schema budget comes from the compaction trigger, not a fixed floor', () => {
  // 5% of the window. On 32,768 that is 1,638 tokens: less than the inventory,
  // so selection actually binds where it must. A fixed floor of 3,500 (the
  // first design) exceeded the whole 2,973-token inventory and could never drop
  // anything -- decoration, not a budget.
  assert.equal(TOOL_SCHEMA_BUDGET_RATIO, 0.05);
  assert.equal(toolSchemaBudgetTokens(32768), 1638);
  assert.equal(toolSchemaBudgetTokens(131072), 6553);
  // A window small enough that 5% cannot hold the protocol floor still returns a
  // positive budget; the high group survives on its own guarantee, not the number.
  assert.ok(toolSchemaBudgetTokens(4096) > 0);
  // Unknown or invalid window: no budget, and callers must not filter.
  assert.equal(toolSchemaBudgetTokens(null), null);
  assert.equal(toolSchemaBudgetTokens(undefined), null);
  assert.equal(toolSchemaBudgetTokens(0), null);
  assert.equal(toolSchemaBudgetTokens(-5), null);
  assert.equal(toolSchemaBudgetTokens('nonsense'), null);
});

test('an unknown window strips nothing at all', () => {
  let result = selectToolsWithinBudget(BOT, { contextWindowTokens: null });
  assert.equal(result.budgetTokens, null);
  assert.deepEqual(result.droppedNames, []);
  assert.equal(result.definitions.length, BOT.length);
  assert.equal(result.schemaTokens, 3039);
});

test('a big window keeps every tool, so no bot loses capability', () => {
  let result = selectToolsWithinBudget(BOT, { contextWindowTokens: 131072 });
  assert.deepEqual(result.droppedNames, []);
  assert.equal(result.definitions.length, 9);
});

test('the protocol floor is never dropped, even at a zero budget', () => {
  let result = selectToolsWithinBudget(BOT, { budgetTokens: 0 });
  let kept = result.definitions.map((definition) => definition.name).sort();
  assert.deepEqual(kept, [ 'continue-turn', 'end-turn', 'progress', 'stop' ]);
  for (let name of kept)
    assert.equal(toolImportance(name), 'high');
});

test('small-window selection drops whole groups, and low goes first', () => {
  // 1,638 budget on the real bot inventory: the 1,760-token protocol floor
  // exceeds it on its own, so nothing else can be afforded.
  let result = selectToolsWithinBudget(BOT, { contextWindowTokens: 32768 });
  let kept = result.definitions.map((definition) => definition.name).sort();
  assert.deepEqual(kept, [ 'continue-turn', 'end-turn', 'progress', 'stop' ]);
  assert.deepEqual(result.droppedNames.sort(), [ 'help', 'next-step', 'script-get', 'script-set', 'set-character' ]);
  assert.ok(result.schemaTokens <= 3039);
});

test('a group is added whole, never in part', () => {
  // Two medium tools that each fit alone but not together: adding one of them
  // would advertise half the script machinery, so the whole group goes.
  let definitions = [
    { name: 'end-turn', description: 'x'.repeat(400), parameters: {} },
    { name: 'script-set', description: 'y'.repeat(400), parameters: {} },
    { name: 'next-step', description: 'z'.repeat(400), parameters: {} },
  ];
  let result = selectToolsWithinBudget(definitions, { budgetTokens: 130 });
  assert.deepEqual(result.definitions.map((definition) => definition.name), [ 'end-turn' ]);
  assert.deepEqual(result.droppedNames.sort(), [ 'next-step', 'script-set' ]);
});

test('script machinery is never what a scripted agent loses first', () => {
  // `refuseScriptedEndTurn` permits only `blocked`/`error`, so a scripted agent
  // must hold `next-step` to advance and `stop` to halt. Dropping those is not a
  // smaller toolset, it is a trap: the agent is refused its exit and cannot take
  // the next step either.
  assert.deepEqual(requiredToolNamesFor({ hasScript: true }).sort(),
    [ 'next-step', 'script-get', 'script-set', 'stop' ]);
  assert.deepEqual(requiredToolNamesFor({ hasScript: false }), []);
  // A coordinator's delegation channel is not convenience either: without
  // `route` it cannot address its team at all.
  assert.deepEqual(requiredToolNamesFor({ hasScript: false, isCoordinator: true }), [ 'route' ]);

  let result = selectToolsWithinBudget(BOT, {
    contextWindowTokens: 32768,
    requiredNames: requiredToolNamesFor({ hasScript: true }),
  });
  let kept = new Set(result.definitions.map((definition) => definition.name));
  for (let name of SCRIPT_MACHINERY_TOOLS)
    assert.ok(kept.has(name), `${name} must survive for a scripted agent`);
  // Capability therefore wins over budget, deliberately: exceeding the budget
  // costs tokens, trapping the agent costs the turn.
  assert.ok(result.schemaTokens > result.budgetTokens);
});

test('an ungraded tool is low, so a new tool can never crowd out the floor', () => {
  assert.equal(DEFAULT_TOOL_IMPORTANCE, 'low');
  assert.equal(toolImportance('discord:send'), 'low');
  assert.equal(toolImportance(''), 'low');
  assert.equal(toolImportance(null), 'low');
  assert.equal(toolImportance('route'), 'medium');
  assert.equal(toolImportance('script-get'), 'medium');
  assert.equal(toolImportance('end-turn'), 'high');
});
