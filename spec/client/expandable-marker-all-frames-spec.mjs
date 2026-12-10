'use strict';

// Owner ruling 2026-12-10 (annotated screenshot), the clause that took longer
// to close than the first two:
//
//   "3. Clicking on the 'Details' that should ALWAYS be present on ANY & ALL
//    expandable frames (please go look, because this was missed on quite a
//    number of them)."
//
// "Please go look" is the operative instruction, and it rules out the answer I
// nearly gave: citing the base-class helper `ensureDisclosureMarkers()` and
// calling the clause closed. A helper that is supposed to provide a marker is
// not evidence that a marker was produced. So this spec does not test the
// helper. It mounts EVERY expandable frame type through the frame's own render
// entry point and reads the way in off the DOM the frame actually produced.
//
// The five types, and each one's construction, measured rather than assumed:
//
//   KikxUpdateFrame         hand-rolled <summary>  -- the one that had no marker
//                           at all before 283882ac, and the only frame still
//                           rolling its own class until this commit
//   KikxQuestionFrame       hand-rolled <summary>
//   KikxCoordinationFrame   self-labelled summary ("Show instruction")
//   KikxUserMessageFrame    self-labelled summary ("View sent prompt")
//   compact/tool row        a <summary> that carries the row's CONTENT
//                           (kikx-frame-item -> compact-frame-view), so the way
//                           in has to be a span inside it, not a second summary
//
// WHY THE UPDATE ROW IS PINNED ON THE BASE CLASS SPECIFICALLY. It shipped with
// its own private `kikx-update__details-marker` and nothing else. That renders
// correctly today and would keep rendering correctly right up until someone
// changed the shared marker, at which point this frame would silently be the
// only one left behind -- the exact failure mode the owner's OOP sentence
// exists to prevent. Measured with the pre-fix file: summaryClass was
// 'kikx-update__details-marker', carriesMarkerClass false.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { installDom } = await import('./support/mini-dom.mjs');

const dom = installDom();
if (dom.document && !globalThis.document)
  globalThis.document = dom.document;
const document = dom.document || globalThis.document;

const {
  DETAILS_MARKER_CLASS,
  DETAILS_CONTROL_CLASS,
  SELF_LABELLED_SUMMARY_CLASSES,
  disclosuresIn,
  detailsSummaryOf,
} = await import('../../src/client/components/expandable-frame-element.mjs');

const { KikxUpdateFrame } = await import('../../src/client/components/kikx-update-frame.mjs');
const { KikxQuestionFrame } = await import('../../src/client/components/kikx-question-frame.mjs');
const { KikxCoordinationFrame } = await import('../../src/client/components/kikx-coordination-frame.mjs');
const { KikxUserMessageFrame } = await import('../../src/client/components/kikx-user-message-frame.mjs');
const { buildCompactFrameDisclosure } =
  await import('../../src/client/components/compact-frame-view.mjs');

/** Read the way in off a rendered frame, without trusting any helper's promise. */
function wayInOf(frame) {
  const disclosures = disclosuresIn(frame);
  assert.equal(disclosures.length, 1,
    'this frame renders exactly one disclosure; a second one would need its own marker');
  const details = disclosures[0];
  const summary = detailsSummaryOf(details);
  assert.ok(summary, 'the disclosure has a summary the reader can press');
  const control = typeof summary.querySelector === 'function'
    ? summary.querySelector(`.${DETAILS_CONTROL_CLASS}`)
    : null;
  return {
    details,
    summary,
    control,
    isBaseMarker: Boolean(summary.classList?.contains(DETAILS_MARKER_CLASS)),
    isSelfLabelled: SELF_LABELLED_SUMMARY_CLASSES
      .some((name) => summary.classList?.contains(name)),
    text: String(summary.textContent || '').trim(),
  };
}

// --- The frame that was rolling its own marker ---------------------------

test('the Update card takes its Details marker from the base type, not a private copy', () => {
  const element = document.createElement('kikx-update-frame');
  document.body.appendChild(element);
  element.updateFrame({
    id: 'f_up',
    type: 'AgentProgress',
    sessionID: 'ses_origin',
    authorType: 'agent',
    timestamp: 1_700_000_000_000,
    content: { text: 'Short summary line', full: 'The full expanded body of the update.' },
  }, {}, { handlers: {} });

  const way = wayInOf(element);
  assert.ok(way.isBaseMarker,
    'the summary carries the SHARED marker class; a frame-specific class alone would let '
    + 'a change to the base marker skip this card silently');
  assert.equal(way.text, 'Details', 'and it still says what it is');
  assert.ok(way.summary.classList.contains('kikx-update__details-marker'),
    'the frame-scoped class stays too: it drives this card\'s open-state colour rule');
});

// --- Every other type, read off its own rendered DOM ---------------------

test('the Question frame renders a base-type Details marker', () => {
  const element = new KikxQuestionFrame();
  document.body.appendChild(element);
  element.frame = {
    id: 'f_q',
    type: 'Question',
    sessionID: 's1',
    content: {
      question: {
        id: 'q1',
        text: 'Which branch should ship?\n\nBoth are ready.',
        summary: 'Two branches, one decision',
        options: [ 'main', 'release' ],
      },
    },
  };

  const way = wayInOf(element);
  assert.ok(way.isBaseMarker, 'the way in is the base type\'s marker');
  assert.ok(way.text.includes('Details'), 'the way in is named');
});

test('the Coordination frame renders its own affordance and is not double-labelled', () => {
  const element = document.createElement('kikx-coordination-frame');
  document.body.appendChild(element);
  element.updateFrame({
    id: 'wake-1',
    type: 'UserMessage',
    authorType: 'system',
    authorID: 'internal:session-invite',
    authorDisplayName: 'Kikx session invite',
    targetAgentID: 'agent-worker',
    hidden: true,
    deleted: false,
    content: {
      text: 'You have been invited to "Bot message visibility" by Zav. Review the session context now.',
      status: 'scheduled',
      agentID: 'agent-worker',
      agentName: 'Kikx-Node-Eng',
      invite: true,
    },
  }, {});

  const way = wayInOf(element);
  assert.ok(way.isSelfLabelled, 'this summary names its own affordance in its own words');
  assert.equal(way.text, 'Show instruction', 'and the words are what its spec pins');
  assert.equal(way.control, null,
    'no second "Details" is appended: the row would read "Show instructionDetails"');
});

test('the User Message frame renders its own affordance and is not double-labelled', () => {
  const element = document.createElement('kikx-user-message-frame');
  document.body.appendChild(element);
  element.updateFrame({
    id: 'user-1',
    type: 'UserMessage',
    content: {
      text: 'Please implement the expandable prompt.',
      modelPrompt: {
        capturedAt: 1_700_000_000_000,
        agentID: 'agent_1',
        agentName: 'Zav',
        userText: 'Please implement the expandable prompt.',
        messages: [ { role: 'user', content: 'Message from Wyatt:\nPlease implement it.' } ],
      },
    },
  }, {});

  const way = wayInOf(element);
  assert.ok(way.isSelfLabelled, 'this summary names its own affordance in its own words');
  assert.equal(way.text, 'View sent prompt', 'and the words are what its spec pins');
  assert.equal(way.control, null, 'no second "Details" is appended');
});

test('the compact/tool row gains a Details control beside its content, not instead of it', () => {
  const body = document.createElement('p');
  body.textContent = 'tool output';
  const details = buildCompactFrameDisclosure({
    type: 'ToolCall',
    content: { text: 'Read File: src/client/app.mjs' },
    timestamp: 1_700_000_000_000,
  }, [ body ], document);

  const way = wayInOf(details.element);
  assert.ok(way.control, 'the row carries a pressable control');
  assert.equal(String(way.control.textContent).trim(), 'Details', 'that names the way in');
  assert.ok(way.text.length > 'Details'.length,
    'the row\'s own content survives: the control rides along instead of replacing it');
  assert.equal(way.details.querySelectorAll('summary').length, 1,
    'one summary per disclosure — the control is a span, because a disclosure may only own one');
});

// --- The clause as a whole, in one check ---------------------------------

test('EVERY expandable frame type renders a visible, pressable way in', () => {
  const update = document.createElement('kikx-update-frame');
  document.body.appendChild(update);
  update.updateFrame({
    id: 'f_up2', type: 'AgentProgress', sessionID: 's', authorType: 'agent',
    timestamp: 1_700_000_000_000,
    content: { text: 'Line', full: 'Body' },
  }, {}, { handlers: {} });

  const question = new KikxQuestionFrame();
  document.body.appendChild(question);
  question.frame = {
    id: 'f_q2', type: 'Question', sessionID: 's',
    content: { question: { id: 'q2', text: 'A?', summary: 'A', options: [ 'x' ] } },
  };

  const coordination = document.createElement('kikx-coordination-frame');
  document.body.appendChild(coordination);
  coordination.updateFrame({
    id: 'w2', type: 'UserMessage', authorType: 'system', authorID: 'internal:session-invite',
    authorDisplayName: 'Kikx', targetAgentID: 'a', hidden: true, deleted: false,
    content: { text: 'Invited.', status: 'scheduled', invite: true },
  }, {});

  const userMessage = document.createElement('kikx-user-message-frame');
  document.body.appendChild(userMessage);
  userMessage.updateFrame({
    id: 'u2', type: 'UserMessage',
    content: {
      text: 'Hi.',
      modelPrompt: { capturedAt: 1, agentID: 'a', agentName: 'Z', userText: 'Hi.', messages: [] },
    },
  }, {});

  const compactBody = document.createElement('p');
  compactBody.textContent = 'tool output';
  const compact = buildCompactFrameDisclosure({
    type: 'ToolCall', content: { text: 'Read File: x' }, timestamp: 1,
  }, [ compactBody ], document);

  const frames = [
    [ 'Update', update ],
    [ 'Question', question ],
    [ 'Coordination', coordination ],
    [ 'UserMessage', userMessage ],
    [ 'Compact/tool', compact.element ],
  ];

  const report = [];
  for (const [ label, frame ] of frames) {
    const way = wayInOf(frame);
    const hasWayIn = way.isBaseMarker || way.isSelfLabelled || Boolean(way.control);
    report.push(`${label}: ${way.isBaseMarker ? 'base marker' : way.isSelfLabelled ? 'self-labelled' : way.control ? 'control' : 'NONE'}`);
    assert.ok(hasWayIn, `${label}: the reader must be able to see how to open this frame`);
  }

  // One line of evidence naming each type's source of affordance, so a failure
  // says which type lost its way in instead of only that the set did.
  assert.equal(report.length, 5, report.join(' | '));
});
