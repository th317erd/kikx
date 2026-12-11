'use strict';

// Owner question-frame rework #1 (2026-12-08): "There is no SUMMARY — this
// is the MOST IMPORTANT THING." Question messages must work like every other
// important message: a collapsed Summary line, an expandable Details area
// with the full text — never a massive wall of text.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { installDom } = await import('./support/mini-dom.mjs');
installDom();

const { KikxQuestionFrame } = await import('../../src/client/components/kikx-question-frame.mjs');

const WALL = `Correcting the scope of the release-route question, and folding in the second one.
WHAT CHANGED SINCE I ASKED. A very long second line that keeps going and going and going and going and going and going and going and going and going and going past the limit.
THE DECISION I NEED. pick a b c d.`;

function question(overrides = {}) {
  return {
    id: 'q1',
    sessionID: 's1',
    type: 'Question',
    content: {
      question: {
        id: 'q1',
        status: 'open',
        askedAt: Date.now() - 1_000,
        closedAt: 0,
        settleAfter: 0,
        origin: { text: 'Zav' },
        text: WALL,
        ...overrides,
      },
    },
  };
}

function render(q = question()) {
  const element = new KikxQuestionFrame();
  element.updateFrame(q, {});
  return element;
}

// Owner correction (annotated screenshot, 2026-12-08): this test used to be
// named "...the first line, TRUNCATED" and asserted `length <= 165`, which
// pinned the `slice(0, 159) + '…'` the owner explicitly rejected. A legacy row
// (one with no bot-provided summary) now shows its first line WHOLE. The line is
// still short here only because this fixture's first line happens to be 54
// chars — not because anything cut it. Asserting a cap would re-license the cut.
test('a legacy question with no summary falls back to its first line, uncut, not the wall', () => {
  const element = render();
  const summary = element.querySelector('.kikx-update__summary');
  assert.ok(summary, 'a summary line renders');
  const text = summary.textContent;
  const firstLine = WALL.split('\n')[0];
  assert.equal(text, firstLine,
    'the whole first line, verbatim — no ellipsis, no mid-word cut');
  assert.ok(!text.endsWith('…'), 'no ellipsis: nothing was truncated');
  assert.equal(element.querySelector('.kikx-question__text')?.textContent === WALL, false,
    'the full wall never sits directly in the card');
});

test('Details holds the full question in a CLOSED <details>', () => {
  const element = render();
  const details = element.querySelector('details');
  assert.ok(details, 'an expandable details element exists');
  assert.equal(details.hasAttribute('open'), false, 'collapsed by default');
  assert.ok(details.querySelector('summary'), 'has its Details tab');
  const body = details.querySelector('p');
  assert.ok(body && body.textContent === WALL, 'the FULL text lives inside details');
});

test('the collapsed summary is the BOT-PROVIDED summary, not a truncation (owner correction)', () => {
  const element = render(question({
    summary: 'Decide: land the five patches or hold the release.',
    text: `Deciding about patches.
A very long body line that must NOT become the summary line at all and keeps going and going and going and going and going and going past the limit.`,
  }));
  const summary = element.querySelector('.kikx-update__summary');
  assert.ok(summary, 'a summary line renders');
  assert.equal(summary.textContent, 'Decide: land the five patches or hold the release.',
    'verbatim from the bot-provided field — no client truncation');
});


// --- the no-cut rule has TWO render paths; a short fixture proves neither -----
//
// First build renders the summary inline in kikx-question-frame.mjs; every later
// paint goes through questionSummaryText in kikx-question-frame-patch.mjs. The
// test above uses a 46-character summary, which `slice(0, 159) + "…"` would
// ALSO pass — so it pins that the summary FIELD is used, not that nothing cuts
// it. Below the 160-char server cap a client cap is invisible by construction.
const LONG_SUMMARY =
  'Decide whether to land the five release patches now or hold them for review: ' +
  'the client suite is green, the browser lane is green, and nothing is serving, ' +
  'so the only open question is whether the owner wants this on main today or ' +
  'after the local checkout has been reconciled with origin.';

test('a LONG bot-provided summary renders in full on FIRST BUILD (the cap is dead, not dormant)', () => {
  assert.ok(LONG_SUMMARY.length > 160,
    `fixture must exceed the 160-char server cap, got ${LONG_SUMMARY.length}`);
  const element = render(question({ summary: LONG_SUMMARY }));
  const summary = element.querySelector('.kikx-update__summary');
  assert.ok(summary, 'a summary line renders');
  assert.equal(summary.textContent, LONG_SUMMARY,
    'the whole summary — a slice(0,159) cap would cut this at 159 characters');
  assert.ok(!summary.textContent.endsWith('…'), 'no ellipsis: nothing was truncated');
});

test('a REPAINT does not re-introduce the truncation the owner rejected', () => {
  assert.ok(LONG_SUMMARY.length > 160,
    `fixture must exceed the 160-char server cap, got ${LONG_SUMMARY.length}`);
  const frame = question({ summary: LONG_SUMMARY });
  const element = render(frame);
  // The second paint is the render-mutate path: renderQuestionPatch ->
  // patchQuestionFrame, whose summary text comes from questionSummaryText().
  element.updateFrame(frame, {});
  const summary = element.querySelector('.kikx-update__summary');
  assert.ok(summary, 'a summary line renders after the repaint');
  assert.equal(summary.textContent, LONG_SUMMARY,
    'the repaint path renders the summary verbatim too');
  assert.ok(!summary.textContent.endsWith('…'), 'no ellipsis after a repaint');
});

test('the answer form stays visible without expanding (typing is never hidden)', () => {
  const element = render();
  assert.ok(element.querySelector('textarea'), 'the answer box renders');
  assert.ok(element.querySelector('form'), 'still a form');
});

test('the Question close control lives in the HOST TITLEBAR far right — not the body (owner annotation 2026-12-09)', () => {
  const element = render();
  // OOP split: the component provides its titlebar node like every other class.
  assert.equal(typeof element.renderTitleBar, 'function',
    'the Question class implements renderTitleBar (Template Method — how was this missed)');
  const bar = element.renderTitleBar();
  assert.ok(bar, 'renderTitleBar yields the close control');
  const bodyMeta = element.querySelector('.kikx-question-frame__meta');
  assert.ok(bodyMeta, 'the body meta row still exists (author · age · priority)');
  assert.equal(bodyMeta.querySelector('.kikx-question-card__dismiss-close'), null,
    'the round close is NO LONGER inside the card body — the host mounts it in the titlebar');
});
