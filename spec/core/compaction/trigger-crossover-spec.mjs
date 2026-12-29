'use strict';

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';

import { FrameContextBuilder } from '../../../src/core/compaction/index.mjs';

const CONFIG_DOC = new URL('../../../docs/reference/configuration.md', import.meta.url);

function frame(id, order, text) {
  return {
    id,
    type: 'UserMessage',
    order,
    content: { text },
  };
}

// Measure the first window at which the trigger stops firing for a session
// with the given history token count. The builder counts history through
// `estimateTokens(serializeFrameForContext(frame))`, so a constant estimator
// pins the history size independently of the frame's prose length.
function crossover({ historyTokens, usageOverheadTokens }) {
  let builder = new FrameContextBuilder({
    contextWindowTokens: 100000,
    promptReserveTokens: 8000,
    compactionTriggerRatio: 0.3,
    estimateTokens: () => historyTokens,
  });
  let frames = historyTokens > 0
    ? [ frame('history_1', 1, 'history') ]
    : [];
  let lastTrip = null;
  for (let window = 15000; window <= 40000; window++) {
    let result = builder.build(frames, {
      contextWindowTokens: window,
      usageOverheadTokens,
    });
    if (result.shouldCompact)
      lastTrip = window;
    else if (lastTrip !== null)
      return { lastTrip, firstNonTrip: window, result };
  }
  return { lastTrip, firstNonTrip: null, result: null };
}

test('the trigger crossover matches reserve-remainder arithmetic (4 tools, OH 6612)', () => {
  // R = 8000, OH = 6612 -> reserveRemainder = 1388.
  // With 20 tokens of history: floor((W - 1388) * 0.3) <= 6632 trips up to W=23497;
  // the first non-tripping window is 23498.
  let short = crossover({ historyTokens: 20, usageOverheadTokens: 6612 });
  assert.equal(short.lastTrip, 23497);
  assert.equal(short.firstNonTrip, 23498);
  assert.equal(short.result.reserveRemainderTokens, 1388);

  // 120 tokens of history: crossover rises to 23832 (first non-trip).
  let long = crossover({ historyTokens: 120, usageOverheadTokens: 6612 });
  assert.equal(long.lastTrip, 23831);
  assert.equal(long.firstNonTrip, 23832);
});

test('compaction requires history, so the fixed-only crossover is unreachable', () => {
  let builder = new FrameContextBuilder({
    contextWindowTokens: 100000,
    promptReserveTokens: 8000,
    compactionTriggerRatio: 0.3,
    estimateTokens: () => 0,
  });
  let result = builder.build([], {
    contextWindowTokens: 23431,
    usageOverheadTokens: 6612,
  });
  assert.equal(result.contextTokens, 6612);
  assert.equal(result.reserveRemainderTokens, 1388);
  assert.equal(result.shouldCompact, false);
});

test('the configuration doc states the reserve-remainder formula, not 22,040', async () => {
  let doc = await fs.readFile(CONFIG_DOC, 'utf8');
  assert.doesNotMatch(doc, /0\.3 \* window == 6,612/);
  assert.doesNotMatch(doc, /\*\*22,040\*\*/);
  assert.match(doc, /reserve remainder/);
  assert.match(doc, /1,388/);
  assert.match(doc, /23,498/);
  assert.match(doc, /23,832/);
});
