import test from 'node:test';
import assert from 'node:assert/strict';

import { estimateRequestOverheadTokens } from '../../../src/core/plugins/agent-model-context.mjs';
import {
  createLoopToolDefinitions,
  selectLoopToolDefinitionsWithinBudget,
} from '../../../src/core/plugins/agent-loop-tools.mjs';
import { toolDefinitionsTokens } from '../../../src/core/plugins/tool-exposure-budget.mjs';

// The trigger's numerator is `frames + usageOverheadTokens`. Tool schemas are
// part of the request and were not in it, so a tool-heavy agent's real fill was
// above the reported ratio. These tests pin that the caller can now count the
// schemas -- and that it counts the EXACT set the provider is sent.

const base = {
  session: { id: 's1' },
  frame: { id: 'f1', content: { text: 'hello' } },
  agent: { id: 'a1', config: {} },
  participantAgents: [],
  config: {},
};

test('a caller-supplied schema cost is added to the estimate', () => {
  let without = estimateRequestOverheadTokens(base);
  let withSchemas = estimateRequestOverheadTokens({ ...base, toolSchemaTokens: 2973 });
  assert.equal(withSchemas - without, 2973);
  assert.ok(without > 0);
});

test('an absent, zero, or negative schema cost changes nothing', () => {
  let without = estimateRequestOverheadTokens(base);
  assert.equal(estimateRequestOverheadTokens({ ...base, toolSchemaTokens: 0 }), without);
  assert.equal(estimateRequestOverheadTokens({ ...base, toolSchemaTokens: -50 }), without);
  assert.equal(estimateRequestOverheadTokens({ ...base, toolSchemaTokens: null }), without);
  assert.equal(estimateRequestOverheadTokens({ ...base, toolSchemaTokens: 'nonsense' }), without);
});

test('the counted schemas are the ones a small window actually sends', () => {
  // Parity, not approximation: the trigger must be charged for the selected set,
  // not the full inventory, or a small window is billed for tools it was never
  // shown -- the same class of error as the double-charge.
  let largeContext = { isCoordinator: false, contextWindowTokens: 131072 };
  let smallContext = { isCoordinator: false, contextWindowTokens: 32768 };
  let largeTokens = toolDefinitionsTokens(
    selectLoopToolDefinitionsWithinBudget(createLoopToolDefinitions(largeContext), largeContext));
  let smallTokens = toolDefinitionsTokens(
    selectLoopToolDefinitionsWithinBudget(createLoopToolDefinitions(smallContext), smallContext));
  assert.equal(largeTokens, 2973);
  assert.ok(smallTokens < largeTokens);

  let without = estimateRequestOverheadTokens(base);
  assert.equal(
    estimateRequestOverheadTokens({ ...base, toolSchemaTokens: smallTokens }) - without,
    smallTokens);
});
