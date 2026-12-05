'use strict';

// Each fixed cost is counted ONCE (owner ruling 2026-12-05, option 1).
//
// The defect: `hardLimit = window - baseReserveTokens` withheld the 8,000
// reserve from the window, and `contextTokens = frames + usageOverheadTokens`
// then added the SAME material back. The reserve's own comment names what it
// covers -- "system prompt, start brief, tool-schema headroom and the output
// reserve" -- and `estimateRequestOverheadTokens` measures the first two.
//
// The ratified plan carries both halves of the contradiction
// (docs/history/plans/completed/kikx-compaction.md:162-163): `hardLimit =
// smallestWindow - baseReserve` AND "count the full projected request (system +
// Brief A + tools + message + history)". Implemented literally together, the
// prompt is subtracted from the window and added to the numerator.
//
// The rule enforced here: the reserve is a FLOOR on total fixed cost, not an
// addition to measured cost. A measured overhead consumes the reserve, and only
// the unmeasured remainder (output room, and tool schemas while still uncounted)
// is withheld from the window. No overhead supplied -> the old full reserve, so
// no caller loses its safety margin.

import test from 'node:test';
import assert from 'node:assert/strict';

import { FrameContextBuilder } from '../../../src/core/compaction/frame-context-builder.mjs';
import { estimateRequestOverheadTokens } from '../../../src/core/plugins/agent-model-context.mjs';

const WINDOW = 32768;
const RESERVE = 8000;
const TRIGGER_RATIO = 0.3;

// Measured production overhead for a coordinator turn (no tool schemas).
const COORDINATOR_OVERHEAD = 4852;

function frame(id, order, tokens) {
  // estimateTokens is fixed below, so content length does not matter; each
  // frame contributes exactly `tokens`.
  return {
    id,
    type: 'UserMessage',
    authorType: 'user',
    authorID: 'user-1',
    authorDisplayName: 'Owner',
    order,
    sessionID: 's1',
    createdAt: order,
    content: { text: id },
  };
}

function builder(overrides = {}) {
  return new FrameContextBuilder({
    contextWindowTokens: WINDOW,
    baseReserveTokens: RESERVE,
    compactionTriggerRatio: TRIGGER_RATIO,
    estimateTokens: () => 1000,
    ...overrides,
  });
}

test('the measured overhead is not also withheld from the window', () => {
  let result = builder().build([], { usageOverheadTokens: COORDINATOR_OVERHEAD });

  // Only the UNMEASURED part of the reserve is subtracted: 8000 - 4852.
  assert.equal(result.reserveRemainderTokens, RESERVE - COORDINATOR_OVERHEAD);
  assert.equal(result.hardLimit, WINDOW - (RESERVE - COORDINATOR_OVERHEAD));
  // The old behaviour -- and the defect -- withheld the whole reserve.
  assert.notEqual(result.hardLimit, WINDOW - RESERVE);
});

test('the reserve floor still applies when no overhead is supplied', () => {
  let result = builder().build([]);

  // Backwards compatibility: a caller that cannot measure keeps the full margin.
  assert.equal(result.usageOverheadTokens, 0);
  assert.equal(result.reserveRemainderTokens, RESERVE);
  assert.equal(result.hardLimit, WINDOW - RESERVE);
});

test('an overhead larger than the reserve never shrinks the window', () => {
  let result = builder().build([], { usageOverheadTokens: RESERVE * 3 });

  assert.equal(result.reserveRemainderTokens, 0);
  assert.equal(result.hardLimit, WINDOW);
});

test('a 32k bot with a realistic overhead no longer trips the trigger permanently', () => {
  // 3,000 tokens of projected history. The overhead alone is 4,852.
  // With the double-charge: trigger = floor((32768-8000)*0.3) = 7,430, and
  //   4,852 + 3,000 = 7,852 >= 7,430 -> fires, although a pass cannot help the
  //   bot get under a line its own preamble already crosses.
  // Counting once:         trigger = floor((32768-3,148)*0.3) = 8,886, and
  //   4,852 + 3,000 = 7,852 < 8,886 -> does not fire, and there is real history
  //   left to compact on a later turn.
  let frames = [ frame('m1', 1, 1000), frame('m2', 2, 1000), frame('m3', 3, 1000) ];
  let result = builder().build(frames, { usageOverheadTokens: COORDINATOR_OVERHEAD });

  assert.equal(result.contextTokens, COORDINATOR_OVERHEAD + 3000);
  assert.equal(result.hardLimit, 29620);
  assert.equal(result.shouldCompact, false,
    'a trigger cleared by fixed overhead alone must not start a pass');
});

test('a genuinely full history still compacts: the trigger is not merely suppressed', () => {
  // 9,000 tokens of history + 4,852 overhead = 13,852 >= 8,886 -> fires.
  let frames = [];
  for (let i = 1; i <= 9; i++)
    frames.push(frame(`f${i}`, i, 1000));

  let result = builder().build(frames, { usageOverheadTokens: COORDINATOR_OVERHEAD });

  assert.equal(result.contextTokens, COORDINATOR_OVERHEAD + 9000);
  assert.equal(result.shouldCompact, true);
  assert.ok(result.compactionWindow.frames.length > 0);
});

test('the real estimator and the builder agree on the trigger boundary', () => {
  // Uses the production estimator rather than a hard-coded constant, so this
  // fails if the two drift apart. Two-sided: one frame BELOW the trigger must
  // stay quiet, one frame ABOVE must fire. A one-sided assertion would pass
  // against a builder that never compacts at all.
  let params = {
    agent: { id: 'a1', name: 'Zav', pluginID: 'ollama' },
    session: { id: 's1', participantAgentIDs: [ 'a1' ] },
    participantAgents: [],
    config: {},
    frame: { id: 'f1', type: 'UserMessage', content: { text: 'go' } },
    frames: [],
  };
  let overhead = estimateRequestOverheadTokens(params);
  assert.ok(overhead > 0, 'the estimator must measure something');

  let effectiveWindow = WINDOW - Math.max(0, RESERVE - overhead);
  let trigger = Math.floor(effectiveWindow * TRIGGER_RATIO);
  let neededHistory = trigger - overhead;
  assert.ok(neededHistory > 500,
    `fixture needs meaningful history headroom, got ${neededHistory}`);

  // Frames are 1,000 tokens each, so use the frame count that straddles it.
  let underCount = Math.floor((neededHistory - 500) / 1000);
  let overCount = Math.ceil((neededHistory + 500) / 1000);
  assert.ok(overCount > underCount, 'the two sides must differ');

  let make = (count) => {
    let list = [];
    for (let i = 1; i <= count; i++)
      list.push(frame(`h${i}`, i, 1000));
    return list;
  };

  let under = builder().build(make(underCount), { usageOverheadTokens: overhead });
  assert.ok(under.contextTokens < trigger,
    `below the trigger, ${under.contextTokens} must be under ${trigger}`);
  assert.equal(under.shouldCompact, false);

  let over = builder().build(make(overCount), { usageOverheadTokens: overhead });
  assert.ok(over.contextTokens >= trigger,
    `above the trigger, ${over.contextTokens} must reach ${trigger}`);
  assert.equal(over.shouldCompact, true);

  // And with no history at all the overhead alone never justifies a pass.
  let noHistory = builder().build([], { usageOverheadTokens: overhead });
  assert.equal(noHistory.shouldCompact, false,
    'overhead alone can never justify a pass');
});
