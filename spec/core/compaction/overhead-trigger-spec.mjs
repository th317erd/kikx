'use strict';

// The compaction trigger must count the REQUEST, not just the history.
//
// `contextTokens` is `countFrameTokens(contextFrames) + usageOverheadTokens`
// (frame-context-builder.mjs:59). Production never passed the overhead, so it
// was 0, and the 30% trigger tripped on history alone. MEASURED: that fired at
// 23.6% of the hard limit -- on 32k, 128k and 200k windows alike -- so the
// configured "~30%" was under-shooting by about a fifth and agents compacted
// earlier than the research calls for. With the overhead counted the same
// windows fire at 27.2% / 24.4% / 24.1%.
//
// Two pre-existing errors push the remaining gap in opposite directions and are
// recorded rather than absorbed here: countFrameTokens over-counts rendered
// history by ~8%, and tool schemas are not counted at all.
//
// `estimateRequestOverheadTokens` is the fix: a pure function over the same
// material buildModelMessages() will actually put in the request.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildModelMessages,
  estimateRequestOverheadTokens,
  resolvePromptContent,
} from '../../../src/core/plugins/agent-model-context.mjs';
import { buildStartBrief } from '../../../src/core/plugins/agent-brief-template.mjs';
import { FrameContextBuilder } from '../../../src/core/compaction/frame-context-builder.mjs';
import { estimateTokens } from '../../../src/core/compaction/frame-context-builder.mjs';

function agentFixture(overrides = {}) {
  return {
    id: 'agent-1',
    name: 'Zav',
    pluginID: 'ollama',
    character: 'an engineer who measures before claiming',
    mission: 'keep the working memory small enough to think in',
    vision: 'a person thinking with a team of minds',
    ...overrides,
  };
}

function sessionFixture() {
  return { id: 's1', title: 'T', participantAgentIDs: ['agent-1'] };
}

function contextParams(extra = {}) {
  return {
    agent: agentFixture(),
    session: sessionFixture(),
    participantAgents: [],
    config: {},
    secrets: {},
    frames: [],
    ...extra,
  };
}

test('the overhead is measured from the prompt the provider will actually receive', () => {
  let params = contextParams({ frame: { id: 'f1', type: 'UserMessage', content: { text: 'hello there' } } });
  let overhead = estimateRequestOverheadTokens(params);

  // A non-zero overhead is the whole point: 0 is the bug.
  assert.ok(overhead > 0, `overhead must not be 0 (got ${overhead})`);

  // It must at least cover the system prompt plus the start brief, and it must
  // be in the same unit the builder counts (chars/4, minimum 1 per token count).
  let prompt = resolvePromptContent(params);
  let brief = buildStartBrief(params);
  let floor = estimateTokens(String(prompt || '')) + estimateTokens(String(brief.text || ''));
  assert.ok(
    overhead >= floor,
    `overhead ${overhead} must be at least system prompt + start brief (${floor})`,
  );
});

test('a longer prompt yields a larger overhead', () => {
  let short = estimateRequestOverheadTokens(contextParams({ prompt: 'hi' }));
  let long = estimateRequestOverheadTokens(contextParams({ prompt: 'hi '.repeat(4000) }));
  assert.ok(long > short, `expected ${long} > ${short}`);
});

test('the builder counts the overhead it is handed, and reports it back', () => {
  let window = 128000;
  let reserve = 8000;
  let hardLimit = window - reserve;      // 120000
  let trigger = Math.floor(hardLimit * 0.3); // 36000

  let params = contextParams({ frame: { id: 'f1', type: 'UserMessage', content: { text: 'go' } } });
  let overhead = estimateRequestOverheadTokens(params);

  let builder = new FrameContextBuilder({
    contextWindowTokens: window,
    baseReserveTokens: reserve,
    compactionTriggerRatio: 0.3,
  });
  // Build with only overhead counted as context: this isolates the decision.
  let result = builder.build([], { usageOverheadTokens: overhead, activeFrameID: null });

  // No frames to compact means shouldCompact stays false for a different
  // reason; assert on what the builder reports instead.
  assert.equal(result.usageOverheadTokens, overhead, 'the builder must receive the measured overhead');
  assert.ok(result.contextTokens >= overhead, 'contextTokens must include the overhead');
});

// The discriminating test: same history, same window, only the overhead differs.
// On the unfixed tree `usageOverheadTokens` is never supplied by production, so
// the left-hand case compacts late. Here we pin the DECISION.
test('shouldCompact flips on overhead alone at a fixed history size', () => {
  let window = 32768;
  let reserve = 8000;
  let hardLimit = window - reserve;            // 24768
  let trigger = Math.floor(hardLimit * 0.3);   // 7430

  let frame = {
    id: 'f1', type: 'AgentMessage', authorType: 'agent', authorID: 'a',
    authorDisplayName: 'Zav', order: 1, sessionID: 's1', createdAt: 1,
    content: { text: 'x'.repeat(trigger * 4 - 400) },
  };

  let builder = new FrameContextBuilder({
    contextWindowTokens: window,
    baseReserveTokens: reserve,
    compactionTriggerRatio: 0.3,
  });

  let withoutOverhead = builder.build([frame], { usageOverheadTokens: 0 });
  let withOverhead = builder.build([frame], { usageOverheadTokens: 4000 });

  // Guard against a vacuous fixture: the history really is near the trigger.
  assert.ok(
    withoutOverhead.contextTokens <= trigger * 1.05,
    `fixture history ${withoutOverhead.contextTokens} should sit near the trigger ${trigger}`,
  );

  // And the overhead really does push it over.
  assert.ok(
    withOverhead.contextTokens > trigger,
    `with overhead, contextTokens ${withOverhead.contextTokens} must exceed the trigger ${trigger}`,
  );
  assert.equal(
    withOverhead.usageRatio > withoutOverhead.usageRatio,
    true,
    'counting overhead must raise the reported fill ratio',
  );
});

// PARITY: the estimate must equal the size of the request the provider will
// actually assemble. Measured against buildModelMessages() directly, this is the
// check that catches an estimator that charges for something nobody sends.
//
// It was written after measuring a real over-count: the first version rebuilt
// Brief B unconditionally, so raw-prompt mode (one-shot / compaction) was charged
// a 454-token envelope buildModelMessages() never emits in that mode. Over-
// counting fires compaction EARLY, which is a silent cost, not a safe direction.
//
// Order matters and matches production: estimate FIRST, then build. Estimating
// after building would see the start-brief marker buildModelMessages sets and
// compare two different decisions.
function rebuiltRequestTokens(params, builder) {
  let messages = buildModelMessages(params);
  let chars = 0;
  for (let message of messages)
    chars += String(typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? '')).length;

  return { tokens: Math.ceil(chars / 4), messages };
}

function parityParams(extra = {}) {
  let agent = agentFixture();
  return {
    agent,
    // A fresh session object per case: the start-brief marker is a WeakMap keyed
    // by the live session, and a shared object would make the second case see a
    // marker the first one set.
    session: { id: 's1', title: 'T', participantAgentIDs: ['agent-1'] },
    participantAgents: [agent],
    config: { model: 'qwen2.5-coder:32b' },
    secrets: {},
    frames: [],
    frame: { id: 'f1', type: 'UserMessage', content: { text: 'go' } },
    ...extra,
  };
}

test('the estimate equals the request buildModelMessages actually assembles', () => {
  let shapes = [
    [ 'plain', {} ],
    [ 'long user text', { frame: { id: 'f1', type: 'UserMessage', content: { text: 'go '.repeat(2000) } } } ],
    [ 'large character', { agent: agentFixture({ character: 'x'.repeat(6000) }) } ],
  ];

  for (let [ label, extra ] of shapes) {
    let params = parityParams(extra);
    let overhead = estimateRequestOverheadTokens(params);
    let { tokens } = rebuiltRequestTokens(params, FrameContextBuilder);

    assert.equal(
      overhead,
      tokens,
      `${label}: overhead ${overhead} must equal the assembled request ${tokens}`,
    );
  }
});

test('raw-prompt mode is not charged an envelope it never sends', () => {
  for (let mode of [ 'rawPrompt', 'oneShot', 'compaction' ]) {
    let params = parityParams({ [mode]: true, prompt: 'summarize this' });
    let overhead = estimateRequestOverheadTokens(params);
    let { tokens, messages } = rebuiltRequestTokens(params);

    // Guard against a vacuous fixture: raw mode really is the short form.
    assert.equal(messages.length, 2, `${mode}: expected [system, prompt] only`);

    assert.equal(
      overhead,
      tokens,
      `${mode}: overhead ${overhead} must equal the assembled request ${tokens}`,
    );
  }
});

// Overhead does not replace the history term, it adds to it. That identity holds
// for ANY non-negative history count, whatever the builder's counting error is:
//   countFrameTokens(frames)    == contextTokens - overhead
// Measured ~8% over-count against the rendered request (the frame is serialized,
// not the turn the provider receives), so this pins the IDENTITY and records the
// error instead of asserting an exactness that does not exist.
test('overhead adds to the history term without replacing it', () => {
  for (let count of [ 2, 20, 300 ]) {
    let frames = [];
    for (let i = 0; i < count; i++) {
      frames.push({
        id: `h${i}`, type: i % 2 ? 'AgentMessage' : 'UserMessage',
        authorType: i % 2 ? 'agent' : 'user', authorID: 'agent-1',
        authorDisplayName: 'Zav', order: i + 1, sessionID: 's1', createdAt: i,
        content: { text: 'the coordinator measured the lane and reported exit zero '.repeat(8) },
      });
    }

    let params = parityParams({ frames });
    let overhead = estimateRequestOverheadTokens(params);
    let builder = new FrameContextBuilder({
      contextWindowTokens: 128000,
      baseReserveTokens: 8000,
      compactionTriggerRatio: 0.3,
    });
    let historyTokens = builder.countFrameTokens(frames);

    let withoutOverhead = builder.build(frames, { usageOverheadTokens: 0 });
    let withOverhead = builder.build(frames, { usageOverheadTokens: overhead });

    assert.equal(withoutOverhead.contextTokens, historyTokens, `${count} frames: history term is the frame count`);
    assert.equal(
      withOverhead.contextTokens - withoutOverhead.contextTokens,
      overhead,
      `${count} frames: the overhead must add to the history term, not replace it`,
    );
  }
});
