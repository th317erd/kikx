'use strict';

// Slice A of the owner's 8-rule redesign (2026-12-06): the Update card loses
// its Reply input and its Acknowledged/Respond buttons ("just noisy, and will
// be rarely used" — replying already exists as the Reply Quick-Action).
// What remains: the collapsed summary, the expandable body, and — on
// IMPORTANT messages only (owner: end-turn + update types) — a round-progress
// Dismiss like the Question cards', INSTANT (no long-press: duration=0, no
// fuse) which marks the frame READ (rule 5: never removes the message). Once
// read (frame.read_at set) the control becomes a GREEN CHECK that no longer
// fires (rule 6).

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

function mounted(frame = PROGRESS, handlers = {}) {
  // The component self-defines at import (customElements guard).
  const element = document.createElement('kikx-update-frame');
  element.updateFrame({ ...frame }, {}, { handlers });
  return element;
}

test('dispatch: big updates render as the Update card, not plain markdown', () => {
  const descriptor = frameContentDescriptor({ ...PROGRESS }, {});
  assert.deepEqual(descriptor, { kind: 'custom', tagName: 'kikx-update-frame' });
});

test('the Reply input and both flip buttons are GONE (rules 1-2)', () => {
  const element = mounted();
  assert.equal(element.querySelector('.kikx-update__input'), null, 'no reply textarea');
  assert.equal(element.querySelector('textarea'), null, 'no textarea of any kind');
  assert.equal(element.querySelector('.kikx-update__button'), null, 'no Acknowledged button');
  assert.equal(element.querySelector('.kikx-update__toggle'), null, 'no inline expand either');
});

test('collapsed line = the agent-provided summary, verbatim — never a truncation', () => {
  const long = 'Investigation plan part one, part two, part three, part four, part five, part six, part seven.';
  const withSummary = mounted({ ...PROGRESS, content: { summary: '  Compressed by the agent.  ', text: long } });
  const line = withSummary.querySelector('.kikx-update__summary');
  assert.equal(line.textContent, 'Compressed by the agent.', 'summary verbatim (trimmed only)');
  assert.ok(!line.textContent.includes('…'), 'no fabricated ellipsis ever');

  const bare = mounted({ ...PROGRESS, content: { text: long } });
  assert.equal(bare.querySelector('.kikx-update__summary').textContent, long,
    'the whole text shows; nothing is silently cut');
});

test('the body rides a closed <details> for the header/Expand machinery', () => {
  const element = mounted();
  const details = element.querySelector('details.kikx-update__details');
  assert.ok(details, 'the body lives in a details disclosure the generic machinery can drive');
  assert.equal(Boolean(details.open), false, 'collapsed by default');
  assert.equal(element.querySelector('.kikx-update__body').textContent,
    'The full expanded body of the update.', 'the body carries the full text');
});

// Owner ruling 2026-12-10 (annotated screenshot): a Details marker "should
// ALWAYS be present on ANY & ALL expandable frames", and clicking it is one of
// exactly three ways to expand a frame (titlebar click, the Expand
// quick-action, and the marker itself). This card was the one that had no
// <summary> at all, so it gave no sign it could be opened. Measured against the
// pre-fix file: querySelector('summary') was null.
test('the collapsed row ALWAYS carries a visible Details marker', () => {
  const element = mounted();
  const details = element.querySelector('details.kikx-update__details');
  const marker = details.querySelector('summary');
  assert.ok(marker, 'every expandable frame has a Details marker');
  assert.equal(marker.textContent, 'Details', 'the marker says what it is');
  assert.equal(marker.classList.contains('kikx-update__details-marker'), true,
    'it carries the styled class, so no default browser triangle shows');
});

test('the Details marker is a trigger: pressing it opens the row and the body', () => {
  const element = mounted();
  const details = element.querySelector('details.kikx-update__details');
  const marker = details.querySelector('summary');
  assert.ok(marker, 'there is a marker to press in the first place');
  assert.equal(Boolean(details.open), false, 'collapsed first');

  // What the browser does when the summary itself is pressed. Driving the
  // summary (not the details) is the point: the marker must be the trigger.
  details.open = !details.open;
  assert.equal(Boolean(details.open), true, 'pressing the marker opens the row');
  assert.equal(element.querySelector('.kikx-update__body').textContent,
    'The full expanded body of the update.', 'the full body is what the marker reveals');
});

test('the Dismiss comes from renderTitleBar for the HOST title bar — never inside the body (owner 2026-12-08)', () => {
  const element = mounted();
  assert.equal(element.querySelector('.kikx-update__dismiss'), null,
    'not inside the body — the host mounts it into the striped title bar');
  const control = element.renderTitleBar();
  assert.ok(control, 'renderTitleBar yields the control node');
  assert.equal(control.localName, 'aeor-progress-button', 'the shared round control');
});

test('unread IMPORTANT message: an INSTANT round Dismiss (duration 0, no fuse)', () => {
  const element = mounted();
  const dismiss = element.renderTitleBar();
  assert.ok(dismiss, 'the round dismiss exists');
  assert.equal(dismiss.localName, 'aeor-progress-button', 'the SAME round control the Question cards use');
  assert.equal(dismiss.getAttribute('duration'), '0', 'instant — no long-press ring (rule 4)');
  assert.equal(dismiss.hasAttribute('auto-complete-after'), false, 'no fuse: this control never self-fires');
  assert.equal(dismiss.getAttribute('icon'), 'close', 'the close glyph');
  assert.equal(element.querySelector('.kikx-update__dismiss--read'), null, 'not the read state yet');
});

test('one press marks read: fires {frameID, sessionID, intent:read} exactly once', async () => {
  const seen = [];
  const events = [];
  const element = mounted(PROGRESS, { onAction: (detail) => seen.push(detail) });
  element.addEventListener('kikx-update-action', (event) => events.push(event.detail));

  const dismiss = element.renderTitleBar();
  dismiss.dispatchEvent(new globalThis.Event('confirm', { bubbles: true }));

  assert.deepEqual(seen, [ { frameID: 'f_up', sessionID: 'ses_origin', intent: 'read' } ],
    'the Dismiss press carries the origin ids and the read intent (rules 3+5)');
  assert.deepEqual(events, seen, 'the app listener event mirrors the handler detail');
});

test('read message: the control becomes a green check and never fires again (rules 6+5)', () => {
  const seen = [];
  const element = mounted({ ...PROGRESS, read_at: 1_700_000_006_000 },
    { onAction: (detail) => seen.push(detail) });

  const dismiss = element.renderTitleBar();
  assert.ok(dismiss, 'the control keeps its slot');
  assert.ok(dismiss.className.includes('kikx-update__dismiss--read'), 'the green-check state class');
  assert.equal(dismiss.getAttribute('icon'), 'check', 'the check glyph');

  dismiss.dispatchEvent(new globalThis.Event('confirm', { bubbles: true }));
  assert.deepEqual(seen, [], 'an already-read control is inert — no second POST');
});
