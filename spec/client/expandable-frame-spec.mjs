'use strict';

// Owner ruling 2026-12-10 (annotated screenshot), the structural half:
//
//   "This frame is expandable, but there is no 'Details' marker in the frame
//    (check the Question frame, and 'update/progress' frames). ... And PLEASE
//    use OOP programming. We should have an 'ExpandableFrame' type that other
//    frames inherit from."
//
// The two halves of that sentence are the same defect seen from two sides. The
// marker was missed on "quite a number" of frames because WHICH frames carry a
// way in was answered separately in each renderer:
//
//   Update card      hand-rolled <summary> ("Details")
//   Question frame   hand-rolled <summary> ("Details")
//   compact + tool   a <summary> whose text IS the row's content, with every
//                    native marker hidden by CSS — so the row read as a status
//                    line and gave no hint it could be opened
//
// A rule that lives in five files is not a rule; it is five opinions. So the
// base type owns it, and this spec pins the base rather than the five.
//
// What is pinned here:
//   1. The type exists and the frame classes descend from it.
//   2. A disclosure with no summary gets a visible, pressable one.
//   3. A disclosure whose summary already carries content gets an explicit
//      control inside it, because a hidden native triangle is not an affordance.
//   4. The three triggers agree about open state, because they all funnel
//      through one implementation.
//
// The negative control for (2) and (3) is the tree before this commit: measured
// against `283882ac`, `ensureControlInDisclosure` does not exist and the compact
// summary carries no element with the marker class.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

// The frame components import `aeor-web-components`, which only resolves under
// the client's own import map. Every client spec that mounts a frame registers
// this loader first; without it the failure is ERR_MODULE_NOT_FOUND, which looks
// like a red test but measures nothing.
register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { installDom } = await import('./support/mini-dom.mjs');

installDom();

const {
  DETAILS_MARKER_CLASS,
  DETAILS_MARKER_TEXT,
  DETAILS_CONTROL_CLASS,
  ExpandableFrameElement,
  createDetailsMarker,
  detailsSummaryOf,
  disclosuresIn,
  ensureMarkerInDisclosure,
  ensureControlInDisclosure,
} = await import('../../src/client/components/expandable-frame-element.mjs');

const { MessageFrameElement } =
  await import('../../src/client/components/message-frame-element.mjs');
const { KikxUpdateFrame } =
  await import('../../src/client/components/kikx-update-frame.mjs');
const { KikxQuestionFrame } =
  await import('../../src/client/components/kikx-question-frame.mjs');
const { KikxCoordinationFrame } =
  await import('../../src/client/components/kikx-coordination-frame.mjs');
const { KikxUserMessageFrame, } =
  await import('../../src/client/components/kikx-user-message-frame.mjs');
const { buildCompactFrameDisclosure } =
  await import('../../src/client/components/compact-frame-view.mjs');

function disclosureWith(children) {
  const details = document.createElement('details');
  for (const child of children) details.appendChild(child);
  return details;
}

function text(content, localName = 'p') {
  const node = document.createElement(localName);
  node.textContent = content;
  return node;
}

// --- 1. The type ---------------------------------------------------------

test('ExpandableFrameElement is a base type, and the expanding frames descend from it', () => {
  assert.equal(typeof ExpandableFrameElement, 'function');
  assert.equal(Object.getPrototypeOf(MessageFrameElement.prototype).constructor,
    ExpandableFrameElement, 'the message family descends from the expandable base');
  assert.equal(Object.getPrototypeOf(KikxUpdateFrame.prototype).constructor,
    MessageFrameElement, 'the Update card descends from the message family');
  for (const FrameClass of [KikxQuestionFrame, KikxCoordinationFrame, KikxUserMessageFrame]) {
    assert.ok(FrameClass.prototype instanceof ExpandableFrameElement,
      `${FrameClass.name} must descend from ExpandableFrameElement, not HTMLElement`);
  }
});

test('an expandable frame that expands exposes the one expand-state API', () => {
  const element = new ExpandableFrameElement();
  assert.equal(element.isExpanded(), false, 'nothing open by default');
  assert.equal(element.setExpanded(true), true);
  assert.equal(element.toggleExpanded(), false, 'toggling is the inverse of the state');
  assert.equal(element.renderDisclosure(), null,
    'a frame with nothing to disclose returns null rather than inventing a container');
});

// --- 2. A disclosure with no summary gets a marker ----------------------

test('a disclosure with no summary at all gets a visible Details marker as its summary', () => {
  const details = disclosureWith([ text('BODY') ]);
  assert.equal(detailsSummaryOf(details), null, 'collapsed: there is no way in yet');

  const marker = ensureMarkerInDisclosure(details, document);

  assert.ok(marker, 'a marker is created');
  assert.equal(marker.localName, 'summary',
    'it must BE the summary: the browser only toggles a disclosure from its own summary');
  assert.equal(marker.textContent, DETAILS_MARKER_TEXT);
  assert.equal(marker.className, DETAILS_MARKER_CLASS,
    'it carries the styled class, so no unmanaged native triangle is relied upon');
  assert.equal(details.firstChild, marker,
    'the way in comes before the body it reveals');
});

test('a disclosure whose summary already has content keeps that content and gains a control', () => {
  const summary = text('Read File: src/client/app.mjs', 'summary');
  const details = disclosureWith([ summary, text('BODY') ]);

  const result = ensureControlInDisclosure(details, document);

  assert.equal(result, summary, 'the content summary is not replaced');
  assert.equal(detailsSummaryOf(details), summary, 'still exactly one summary');
  const control = summary.querySelector(`.${DETAILS_CONTROL_CLASS}`);
  assert.ok(control, 'the row now names its own affordance');
  assert.equal(control.localName, 'span',
    'a span, not a nested summary: a disclosure may only own one');
  assert.equal(control.textContent, DETAILS_MARKER_TEXT);
  assert.equal(summary.textContent, `Read File: src/client/app.mjs${DETAILS_MARKER_TEXT}`,
    'content survives; the affordance is added beside it');
});

test('marking a disclosure twice does not stack two affordances', () => {
  const summary = text('Read File', 'summary');
  const details = disclosureWith([ summary, text('BODY') ]);
  ensureControlInDisclosure(details, document);
  ensureControlInDisclosure(details, document);
  assert.equal(summary.querySelectorAll(`.${DETAILS_CONTROL_CLASS}`).length, 1);
});

test('createDetailsMarker yields a summary a reader can press', () => {
  const marker = createDetailsMarker(document);
  assert.equal(marker.localName, 'summary');
  assert.equal(marker.textContent, 'Details');
});

// --- 3. The frames the owner pointed at ----------------------------------

test('the compact/tool frame shows a Details control — the case "missed on quite a number of them"', () => {
  const frame = {
    id: 'f_tool',
    type: 'ToolCall',
    sessionID: 's1',
    content: { toolName: 'read-file', status: 'completed', input: { path: 'src/client/app.mjs' } },
  };

  const view = buildCompactFrameDisclosure(frame, [ text('OUTPUT') ], document);
  const summary = detailsSummaryOf(view.element);

  assert.ok(summary, 'the compact row is a disclosure');
  const control = summary.querySelector(`.${DETAILS_CONTROL_CLASS}`);
  assert.ok(control, 'and it now says that it opens');
  assert.equal(control.textContent, 'Details');
  assert.ok(summary.textContent.length > 'Details'.length,
    'the status line is still there — the affordance rides along with the content');
});

test('the Question frame gets its marker from the base type, not from a private copy', () => {
  const element = new KikxQuestionFrame();
  // The frame's content carries the question DOCUMENT under `question`; that is
  // the shape every other Question spec seeds and the shape the store writes.
  // The first draft of this fixture put the fields directly on `content`, which
  // made `_question()` spread a string and fall through to the "Question
  // unavailable" branch — a red test that measured the fixture, not the frame.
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

  const details = element.querySelector('details');
  assert.ok(details, 'the full question text sits behind a disclosure');
  const summary = detailsSummaryOf(details);
  assert.ok(summary, 'and the disclosure is openable');
  assert.ok(summary.textContent.includes('Details'), 'the way in is named');
  assert.ok(summary.classList.contains(DETAILS_MARKER_CLASS),
    'and it is the base type\'s marker, not a bare <summary> that would render the '
    + 'browser\'s default triangle');
  assert.equal(element.querySelectorAll('summary').length, 1,
    'one summary per disclosure — the inheritance did not add a second');
});

// --- 4. One authority for open state ------------------------------------

test('the frame base drives every disclosure it owns as one state', () => {
  const element = new ExpandableFrameElement();
  const first = document.createElement('details');
  const second = document.createElement('details');
  element.append(first, second);

  element.setExpanded(true);
  assert.deepEqual([ Boolean(first.open), Boolean(second.open) ], [ true, true ],
    'a frame is expanded or not; its disclosures do not disagree');

  element.setExpanded(false);
  assert.equal(element.isExpanded(), false);
  assert.deepEqual([ Boolean(first.open), Boolean(second.open) ], [ false, false ]);
});

test('disclosuresIn counts a disclosure whose ROOT is the <details> itself', () => {
  const details = document.createElement('details');
  assert.deepEqual(disclosuresIn(details), [ details ],
    'querySelectorAll never matches the root, and a compact frame root IS a details');
});
