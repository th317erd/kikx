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

function mounted(handlers = {}) {
  // The component self-defines at import (customElements guard) — re-defining
  // the same tag here would throw.
  const element = document.createElement('kikx-update-frame');
  element.updateFrame({ ...PROGRESS }, {}, { handlers });
  return element;
}

test('dispatch: big updates render as the Update card, not plain markdown', () => {
  const descriptor = frameContentDescriptor({ ...PROGRESS }, {});
  assert.deepEqual(descriptor, { kind: 'custom', tagName: 'kikx-update-frame' },
    'AgentProgress rides the Update component');
});

test('collapsed summary expands to the full body', () => {
  const element = mounted();
  const summary = element.querySelector('.kikx-update__summary');
  assert.ok(summary, 'the collapsed summary shows');
  const body = element.querySelector('.kikx-update__body');
  assert.ok(body, 'the body node exists');
  assert.ok(element.hasAttribute('data-expanded') === false || element.getAttribute('data-expanded') !== 'true',
    'collapsed by default');

  const toggle = element.querySelector('.kikx-update__toggle');
  toggle.dispatchEvent(new globalThis.Event('click', { bubbles: true }));
  assert.equal(element.getAttribute('data-expanded'), 'true', 'expand flips the state attribute');
});

test('one button: Acknowled flips to Respond when text is typed', () => {
  const element = mounted();
  const button = element.querySelector('.kikx-update__button');
  const input = element.querySelector('.kikx-update__input');
  assert.ok(button && input, 'the single button and the reply input exist');
  assert.equal(button.textContent, 'Acknowled', 'the owner-spelled caption at rest');

  input.value = 'ship it';
  input.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
  assert.equal(button.textContent, 'Respond', 'typed text flips the caption');

  input.value = ' ';
  input.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
  assert.equal(button.textContent, 'Acknowled', 'emptying it flips back');
});

test('either action dispatches its intent with the frame identity', async () => {
  const seen = [];
  const element = mounted({
    onAction: (detail) => seen.push(detail),
  });

  const button = element.querySelector('.kikx-update__button');
  const input = element.querySelector('.kikx-update__input');

  button.dispatchEvent(new globalThis.Event('click', { bubbles: true }));
  assert.deepEqual(seen, [ { frameID: 'f_up', sessionID: 'ses_origin', intent: 'acknowledge', text: '' } ],
    'empty press = Acknowledge (sessionID = the frame\'s ORIGIN session, spec 12)');

  input.value = 'please continue';
  input.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
  button.dispatchEvent(new globalThis.Event('click', { bubbles: true }));
  assert.equal(seen.length, 2, 'exactly one action per press');
  assert.deepEqual(seen[1], { frameID: 'f_up', sessionID: 'ses_origin', intent: 'respond', text: 'please continue' },
    'typed press = Respond carrying the text + origin session');
});
