'use strict';

// S8b-3 (filter-system §1): the Update message card for big updates
// (AgentProgress / end-turn frames): collapsed summary, expandable full body,
// a Question-style optional reply input, and ONE button — caption `Acknowled`,
// flipping to `Respond` the moment text is typed. Either action dispatches an
// intent the app layer maps to the acknowledge route (spec 21: both actions
// qualify) and, for Respond, the quoted-message feature.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { installDom } = await import('./support/mini-dom.mjs');
installDom();

const { frameContentDescriptor } =
  await import('../../src/client/components/kikx-frame-item-helpers.mjs');
const { KikxUpdateFrame } =
  await import('../../src/client/components/kikx-update-frame.mjs');

const PROGRESS = {
  id: 'f_up',
  type: 'AgentProgress',
  sessionID: 'ses_origin',
  authorType: 'agent',
  timestamp: 1_700_000_000_000,
  content: { text: 'Short summary line', full: 'The full expanded body of the update.' },
};

function mounted(content = PROGRESS.content, handlers = {}) {
  // The component self-defines at import (customElements guard) — re-defining
  // the same tag here would throw.
  const element = document.createElement('kikx-update-frame');
  element.updateFrame({ ...PROGRESS, content }, {}, { handlers });
  return element;
}

test('dispatch: big updates render as the Update card, not plain markdown', () => {
  const descriptor = frameContentDescriptor({ ...PROGRESS }, {});
  assert.deepEqual(descriptor, { kind: 'custom', tagName: 'kikx-update-frame' },
    'AgentProgress rides the Update component');
});

test('collapsed line = the agent-provided summary, verbatim — never a truncation', () => {
  // Owner ruling 2026-12-06: the collapsed line is a LITERAL compressed
  // summary the agent itself supplied — a mid-sentence cut-off with an
  // ellipsis is a defect, not a summary.
  const long = 'Investigation plan part one, part two, part three, part four, part five, part six, part seven.';
  const withSummary = mounted({ summary: '  Compressed by the agent.  ', text: long });
  const line = withSummary.querySelector('.kikx-update__summary');
  assert.equal(line.textContent, 'Compressed by the agent.', 'summary verbatim (trimmed only)');
  assert.ok(!line.textContent.includes('…'), 'no fabricated ellipsis ever');

  // A frame with NO agent summary falls back to the whole text — still whole.
  const bare = mounted({ text: long });
  assert.equal(bare.querySelector('.kikx-update__summary').textContent, long,
    'the whole text shows; nothing is silently cut');
});

test('no inline expand button — the body rides a closed <details> for the header/Expand machinery', () => {
  const element = mounted();
  assert.equal(element.querySelector('.kikx-update__toggle'), null,
    'the bespoke Expand button is gone (owner: expand only via header click or the Expand quick-action)');

  const details = element.querySelector('details.kikx-update__details');
  assert.ok(details, 'the body lives in a details disclosure the generic machinery can drive');
  // Native details default to closed; the mini-dom stand-in has no `open`
  // default, so assert the boolean state.
  assert.equal(Boolean(details.open), false, 'collapsed by default');
  assert.equal(element.querySelector('.kikx-update__body').textContent,
    'The full expanded body of the update.', 'the body carries the full text');

  details.open = true;
  assert.equal(details.open, true, 'opening reveals it (header click + Expand quick-action drive this)');
});

test('one button: Acknowled flips to Respond when text is typed', () => {
  const element = mounted();
  const button = element.querySelector('.kikx-update__button');
  const input = element.querySelector('.kikx-update__input');
  assert.ok(button && input, 'the single button and the reply input exist');
  assert.equal(button.textContent, 'Acknowledged',
    'the owner-corrected caption at rest (2026-12-06: \'Acknowledged\', not the doc\'s earlier \'Acknowled\')');

  input.value = 'ship it';
  input.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
  assert.equal(button.textContent, 'Respond', 'typed text flips the caption');

  input.value = ' ';
  input.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
  assert.equal(button.textContent, 'Acknowledged', 'emptying it flips back');
});

test('either action dispatches its intent with the frame identity', async () => {
  const seen = [];
  const element = mounted(PROGRESS.content, {
    onAction: (detail) => seen.push(detail),
  });

  const button = element.querySelector('.kikx-update__button');
  const input = element.querySelector('.kikx-update__input');

  button.dispatchEvent(new globalThis.Event('click', { bubbles: true }));
  assert.deepEqual(seen, [ { frameID: 'f_up', sessionID: 'ses_origin', quoteBody: 'Short summary line', intent: 'acknowledge', text: '' } ],
    'empty press = Acknowledge (sessionID = the frame\'s ORIGIN session, spec 12)');

  input.value = 'please continue';
  input.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
  button.dispatchEvent(new globalThis.Event('click', { bubbles: true }));
  assert.equal(seen.length, 2, 'exactly one action per press');
  assert.deepEqual(seen[1], { frameID: 'f_up', sessionID: 'ses_origin', quoteBody: 'Short summary line', intent: 'respond', text: 'please continue' },
    'typed press = Respond carrying the text + origin session');
});
