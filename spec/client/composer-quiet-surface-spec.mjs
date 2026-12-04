'use strict';

// Vision property 6 — the quiet surface.
//
// The map says: a message input with no Send button and no STOP button, where
// "the placeholder carries the only affordance note, `(Enter sends)`". If the
// affordance note lives in the placeholder, then the placeholder IS the control
// surface for discoverability, and it therefore has to be pinned. A spec that
// only grepped the builder's source could pass while the rendered textarea said
// something else, so these assertions run against the RENDERED composer.
//
// The second half matters more than the first. Removing a Send button is only
// safe while Enter still sends; if it does not, deleting the button turns a
// usable composer into a dead one. So the Enter path is driven here through the
// real producer (`onComposerKeydown` -> `form.requestSubmit()`), not by
// asserting that some handler exists.
//
// The third half is the phone case. A literal quiet surface everywhere would
// ship a composer a phone can type into but never submit, so the send control
// must still exist and must be REACHABLE on a touch viewport. That is asserted
// against the stylesheet, because "hidden" is a CSS fact and a DOM-only test
// cannot see it.
//
// A note on how this spec builds the composer. `buildThreadSection` returns a
// builder, not a node; the DSL's attribute accessors live on a Proxy whose
// `get` trap answers unknown properties with more builders. Reading
// `getAttribute('placeholder')` off an unterminated builder therefore returns
// the proxy's own `finalize` function and every assertion compares a function
// to a string. `.build(document)` terminates the chain and yields the real
// element. Sibling specs (thread-dock-grid-spec, statusbar-stats-spec) use the
// same `node.build ? node.build(document) : node` idiom for this reason.

import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { register } from 'node:module';
import { installDom } from './support/mini-dom.mjs';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);

const { document } = installDom();

const shellBuilders = await import('../../src/client/components/kikx-shell-builders.mjs');
const { onComposerKeydown } = await import('../../src/client/components/kikx-composer.mjs');

const COMPOSER_CSS = fileURLToPath(new URL('../../src/client/styles/app-composer.css', import.meta.url));

function makeApp(state = {}) {
  return {
    _state: {
      selectedSessionID: 'session-1',
      frameFilters: {},
      framesBySessionID: { 'session-1': [] },
      sessionPagingByID: {},
      sessionSearch: '',
      editingSessionNameID: '',
      editingSessionNameValue: '',
      navigationStack: [],
      draft: '',
      ...state,
    },
    submits: 0,
    _onSubmit() {},
    _createSession() {},
    _beginSessionNameEdit() {},
    _commitSessionName() {},
    _cancelSessionNameEdit() {},
    _onSessionNameKeydown() {},
    _navigateToDepth() {},
    _onSessionSearchInput() {},
    _toggleFrameFilter() {},
    _render() {},
    querySelector() { return null; },
  };
}

// The DSL returns a builder. Terminating it is mandatory: an unterminated
// builder answers every property read with a builder, so a query against it
// silently finds nothing and the assertions below would compare functions.
function buildThread(app, sessionID) {
  let built = shellBuilders.buildThreadSection(app, sessionID);
  return typeof built?.build === 'function' ? built.build(document) : built;
}

function findMessageTextarea(root) {
  let found = root.querySelector('textarea[name="message"]');
  assert.ok(found, 'the composer must render a textarea named "message"');
  return found;
}

test('the composer placeholder carries the Enter affordance note', () => {
  let root = buildThread(makeApp(), 'session-1');
  let textarea = findMessageTextarea(root);

  assert.equal(
    textarea.getAttribute('placeholder'),
    '(Enter sends)',
    'the placeholder is the only affordance note on a quiet surface, so it must say how to send',
  );
  assert.ok(
    !String(textarea.getAttribute('placeholder')).includes('Send a message'),
    'the old instruction placeholder must be gone; it described a button that the Vision removes',
  );
});

test('with no session selected the placeholder explains the blocker instead', () => {
  let root = buildThread(makeApp({ selectedSessionID: '' }), '');
  let textarea = findMessageTextarea(root);

  assert.equal(
    textarea.getAttribute('placeholder'),
    'Create or select a session first',
    'an affordance note about Enter would be a lie while there is nothing to send to',
  );
});

test('the send control is hidden on a desktop surface and reachable on touch', () => {
  let root = buildThread(makeApp(), 'session-1');
  let send = root.querySelector('.kikx-send-button--touch');

  assert.ok(
    send,
    'the composer must still carry a submit control; a phone has no Enter key, so deleting it outright would strand touch users',
  );
  assert.ok(
    send.className.includes('kikx-send-button'),
    'the touch control must keep the shared button box the modal Save/Done buttons use',
  );

  let css = readFileSync(COMPOSER_CSS, 'utf8');

  // Assert the RULE, not the word: the default state must be `display: none`
  // for the touch modifier, and a touch query must restore it. A bare
  // `css.includes('--touch')` would pass on a comment alone.
  assert.match(
    css,
    /\.kikx-composer__actions \.kikx-send-button--touch\s*\{\s*display:\s*none;/,
    'the quiet surface requires the send control to be absent by default on a keyboard surface',
  );
  assert.match(
    css,
    /@media \(hover: none\)[^{]*\{[\s\S]{0,400}\.kikx-composer__actions \.kikx-send-button--touch\s*\{[\s\S]{0,200}display:\s*inline-flex;/,
    'a touch viewport must get the send control back, or the composer cannot be submitted on a phone',
  );
});

test('plain Enter still submits through the real producer path', () => {
  // The point of this test is that Enter is INDEPENDENT of the Send button. If
  // it were not, removing the button would be a regression rather than a
  // Vision advance.
  let submits = 0;
  let form = { requestSubmit() { submits += 1; } };
  let event = {
    key: 'Enter',
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    isComposing: false,
    target: { form },
    preventDefault() { this.defaultPrevented = true; },
  };

  onComposerKeydown(makeApp(), event);

  assert.equal(submits, 1, 'plain Enter must submit the composer form');
  assert.equal(event.defaultPrevented, true, 'Enter must be claimed, or the textarea also inserts a newline');
});

test('Shift+Enter inserts a newline instead of sending', () => {
  let submits = 0;
  let form = { requestSubmit() { submits += 1; } };
  let event = {
    key: 'Enter',
    shiftKey: true,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    isComposing: false,
    target: { form },
    preventDefault() { this.defaultPrevented = true; },
  };

  onComposerKeydown(makeApp(), event);

  assert.equal(submits, 0, 'Shift+Enter must not send');
  assert.notEqual(event.defaultPrevented, true, 'Shift+Enter must be left to the textarea');
});

test('an IME composition Enter does not send', () => {
  // A user typing Chinese or Japanese hits Enter to commit a candidate. Sending
  // there would submit half-finished text, and on a button-less composer there
  // would be no way to notice the mistake before it went.
  let submits = 0;
  let form = { requestSubmit() { submits += 1; } };
  let event = {
    key: 'Enter',
    shiftKey: false,
    isComposing: true,
    target: { form },
    preventDefault() {},
  };

  onComposerKeydown(makeApp(), event);

  assert.equal(submits, 0, 'Enter while composing must not submit');
});
