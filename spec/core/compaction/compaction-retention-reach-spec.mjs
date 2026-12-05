'use strict';

// The half of compaction retention that CAN be proven structurally: a fact the
// task depends on must actually REACH the summariser's payload.
//
// Why these tests exist. `agent-compaction-template-spec.mjs` asserts that the
// instruction text contains /file paths/ and /tool run IDs/. That is a statement
// about a prompt STRING. It stays green whether or not any real path ever gets
// into the request the summariser reads. A spec that cannot fail is not
// evidence, so this file asserts the payload itself.
//
// What is still NOT proven here, and must not be read into these results:
// whether a model that RECEIVES these facts puts them in its summary. These
// tests measure reach, not comprehension.
//
// A first draft of this file asserted only `contextText.includes(fact)` and was
// vacuous: deleting the `content.output` branch still passed, because
// `JSON.stringify(content)` fallback contains the same substring. Every
// assertion below therefore discriminates the EXTRACTED body from the JSON
// fallback, and the mutation is recorded in the commit message.

import assert from 'node:assert/strict';
import test from 'node:test';

import { FrameContextBuilder } from '../../../src/core/compaction/index.mjs';

const FACTS = {
  PATH: '/home/wyatt/Projects/kikx-workspace/kikx2/src/core/compaction/frame-context-builder.mjs',
  TEST_NAME: 'local-command-output-cap-spec.mjs:54 asserts 10187 === 10000',
  TOOL_RUN: 'proc-3656b324762432f3',
  CORRECTION: 'the trigger fires EARLY, not late; the earlier note was wrong',
  OUTCOME: 'RESULT=PASS_QUIET_SURFACE_LIVE',
};

// Each fact sits in a DIFFERENT content shape, so a single broken extractor
// branch cannot hide behind a sibling that still works.
function fixture() {
  return [
    { ...shell('msg_1', 'UserMessage', 1), content: { text: `edit ${FACTS.PATH} please` } },
    { ...shell('msg_2', 'ToolCallResult', 2), content: { output: `failure: ${FACTS.TEST_NAME}` } },
    { ...shell('msg_3', 'AgentMessage', 3), content: { text: `ran ${FACTS.TOOL_RUN} against it` } },
    { ...shell('msg_4', 'SystemNote', 4), content: { text: `CORRECTION: ${FACTS.CORRECTION}` } },
    { ...shell('msg_5', 'ToolCallResult', 5), content: { output: `${FACTS.OUTCOME}` } },
    { ...shell('msg_6', 'AgentMessage', 6), content: { text: 'unrelated chatter that may be dropped' } },
  ];
}

function shell(id, type, order) {
  return {
    id,
    type,
    order,
    sessionID: 'ses_1',
    interactionID: `int_${order}`,
    authorType: type === 'UserMessage' ? 'user' : 'agent',
    authorID: type === 'UserMessage' ? 'user' : 'agent_1',
    createdAt: order,
    updatedAt: order,
    timestamp: order,
    hidden: false,
    deleted: false,
  };
}

// The body exactly as a human reader of the tool result would see it.
function bodyOf(frame) {
  let content = frame.content;
  if (typeof content === 'string') return content;
  if (typeof content.text === 'string') return content.text;
  if (typeof content.output === 'string') return content.output;
  return null;
}

function builder() {
  // A window large enough that the whole fixture is selected: this test is about
  // reach, not about budget pressure (the last test covers that).
  return new FrameContextBuilder({ contextWindowTokens: 100000, promptReserveTokens: 10 });
}

test('every task-critical fact reaches the summariser payload across content shapes', () => {
  let frames = fixture();
  let window = builder().build(frames, {}).compactionWindow;

  assert.equal(window.frames.length, frames.length, 'the whole fixture must be selected or this proves nothing');
  assert.equal(window.startFrameID, 'msg_1');
  assert.equal(window.boundaryFrameID, 'msg_6');

  for (let [ name, value ] of Object.entries(FACTS))
    assert.ok(window.contextText.includes(value), `${name} never reached the summariser:\n${window.contextText}`);
});

test('content is extracted, not dumped as JSON', () => {
  // The discriminating check. `JSON.stringify` fallback passes a plain
  // `includes(fact)` assertion, so presence alone proves nothing: the payload
  // must carry the body as its own line, and must not carry the JSON envelope.
  let frames = fixture();
  let window = builder().build(frames, {}).compactionWindow;

  for (let frame of frames) {
    let body = bodyOf(frame);
    assert.ok(body, `fixture frame ${frame.id} must have an extractable body`);
    // `\n` + body means the body starts a line: that is the extracted form.
    assert.ok(
      window.contextText.includes(`\n${body}`),
      `frame ${frame.id} reached the payload only as JSON, not as extracted text`,
    );
  }

  assert.doesNotMatch(window.contextText, /"output":/, 'an output field fell through to the JSON dump');
  assert.doesNotMatch(window.contextText, /"text":/, 'a text field fell through to the JSON dump');
});

test('the payload is the summariser input, not a parallel rendering', () => {
  // Guards the real failure mode: the builder could report a window and render a
  // different payload. Every frame in the window must have its body in the text.
  let window = builder().build(fixture(), {}).compactionWindow;
  for (let frame of window.frames) {
    let body = bodyOf(frame);
    if (!body || body.trim() === '')
      continue;
    assert.ok(window.contextText.includes(`\n${body}`), `frame ${frame.id} is in the window but not the payload`);
  }
});

test('CONTROL: a fact dropped from the fixture is absent from the payload', () => {
  // The negative control for the first test. If this still matched, the
  // presence assertions above would be incapable of detecting a loss.
  let frames = fixture().filter((frame) => frame.id !== 'msg_4');
  let window = builder().build(frames, {}).compactionWindow;

  assert.equal(window.contextText.includes(FACTS.CORRECTION), false, 'the assertion cannot see a removed fact');
  assert.ok(window.contextText.includes(`\n${bodyOf(frames[0])}`), 'the other facts must survive, or the fixture is broken');
});

test('under budget pressure the window truncates and the dropped facts are named', () => {
  // This pins CURRENT behaviour, and it is the honest shape of the retention
  // risk rather than a claim that nothing is lost. When the budget only fits the
  // first frames, everything after the cut is excluded from the summariser, so
  // those facts cannot survive into the summary.
  let frames = fixture();
  let instance = builder();
  let budget = instance.estimateTokens(JSON.stringify(frames[0]))
    + instance.estimateTokens(JSON.stringify(frames[1]));

  let window = instance.build(frames, { compactionContextBudgetTokens: budget }).compactionWindow;

  assert.ok(window.frames.length > 0, 'a budget must admit at least the first frame');
  assert.ok(window.frames.length < frames.length, 'the budget must actually force a truncation');

  let kept = window.frames.map((frame) => frame.id);
  let dropped = frames.map((frame) => frame.id).filter((id) => !kept.includes(id));
  assert.ok(dropped.length > 0, 'a truncation that drops nothing proves nothing');

  // Whatever the cut, the reported boundary must be the last kept frame so the
  // next compaction starts from the right place.
  assert.equal(window.boundaryFrameID, window.frames[window.frames.length - 1].id);

  for (let id of dropped) {
    let body = bodyOf(frames.find((item) => item.id === id));
    assert.equal(window.contextText.includes(body), false, `dropped frame ${id} is still in the payload`);
  }

  // And the frames that WERE kept must still be extracted text, not JSON.
  for (let frame of window.frames) {
    let body = bodyOf(frame);
    if (body && body.trim() !== '')
      assert.ok(window.contextText.includes(`\n${body}`), `kept frame ${frame.id} lost its extracted body`);
  }
});
