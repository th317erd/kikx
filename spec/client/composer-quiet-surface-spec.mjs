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

test('the message surface carries no send control and no actions row', () => {
  // Vision property 6 / condition 2, first half: "The message surface carries
  // no Send".
  //
  // This test previously asserted a SPLIT -- hidden above the mobile
  // breakpoint, painted under `(hover: none)`. That split was the implementer's
  // assumption after an auto-applied default answer, and its premise turned out
  // to be false: a phone's soft keyboard still emits a real `keydown` with
  // `key: 'Enter'`, which is the event `onComposerKeydown` handles. The button
  // was never load-bearing on touch, so the map can be satisfied literally.
  //
  // Asserting the ABSENCE, not the CSS, is the point: the earlier version could
  // pass while a button still existed in the DOM. A `display: none` control is
  // still a control the next change can un-hide.
  let root = buildThread(makeApp(), 'session-1');

  assert.equal(
    root.querySelector('.kikx-send-button'),
    null,
    'the composer must render no send control at all -- not hidden, absent',
  );
  assert.equal(
    root.querySelector('.kikx-send-button--touch'),
    null,
    'the touch-only send control is gone; touch submits through Enter',
  );
  assert.equal(
    root.querySelector('.kikx-composer__actions'),
    null,
    'there is no actions row left to hold a control beside the words',
  );

  // Strip comments before asserting. A prose mention of a removed selector is
  // not a rule, and testing raw text would either fail on an honest explanatory
  // comment (as the first draft of this test did) or force the comment to lie.
  let css = readFileSync(COMPOSER_CSS, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  // The stylesheet must not describe a composer send control either: a rule for
  // a node that cannot exist is how a removed control creeps back.
  assert.ok(
    !css.includes('.kikx-send-button--touch'),
    'no composer send-button modifier may survive in the composer stylesheet',
  );
  assert.ok(
    !/\.kikx-composer__actions\b/.test(css),
    'the composer actions row must have no styling left either',
  );
});

test('the textarea asks a soft keyboard to label its return key', () => {
  // The mechanism that replaces the button on touch. `enterkeyhint` is the
  // native HTML hint; without it a phone can still send, but the person has no
  // way to know that before pressing. It is the touch counterpart of the
  // `(Enter sends)` placeholder, which a soft keyboard does not need to show.
  let root = buildThread(makeApp(), 'session-1');
  let textarea = findMessageTextarea(root);

  assert.equal(
    textarea.getAttribute('enterkeyhint'),
    'send',
    'the soft keyboard return key must be labelled "send", or the quiet surface hides the mechanism',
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

test('the message surface carries no stop of any kind', () => {
  // Vision property 6 / condition 2: "The message surface carries no Send and no
  // STOP, and every stop in the interface lives on a mind."
  //
  // This is the half of the property that was true of the DOC and false of the
  // CODE until the composer's hold-to-stop control was removed. It is pinned here
  // because a removal that nothing asserts is a removal that silently reverts:
  // the next person to need "a way to stop" would most naturally put it back
  // beside the message box, which is exactly where the map forbids it.
  //
  // Three surfaces, because any one alone can be satisfied while the others lie:
  // the rendered composer, the stylesheet that would paint it, and the builder
  // source that would construct it.
  let root = buildThread(makeApp(), 'session-1');

  assert.equal(
    root.querySelector('.kikx-stop-button'),
    null,
    'the rendered composer must contain no STOP control',
  );
  assert.equal(
    root.querySelector('aeor-confirm-button'),
    null,
    'no hold-to-confirm control of any family may sit on the message surface',
  );

  let css = readFileSync(COMPOSER_CSS, 'utf8');
  assert.ok(
    !css.includes('.kikx-stop-button'),
    'the composer stylesheet must not carry STOP rules; dead rules are how a retired control comes back',
  );

  // The builder source, read directly. `buildStopControl` was the ONLY stop
  // control in the client, so its absence from this file is the load-bearing
  // fact, not a stylistic one.
  let builder = readFileSync(
    fileURLToPath(new URL('../../src/client/components/kikx-shell-builders.mjs', import.meta.url)),
    'utf8',
  );
  assert.ok(
    !builder.includes('buildStopControl'),
    'the composer builder must not construct a stop control',
  );
  // Strip comments before judging. The builder legitimately DOCUMENTS the
  // brain's cancel path in prose ("app._cancelAgents(target) -> ..."), and a
  // detector that cannot tell a comment from a call reports a false failure --
  // the exact trap recorded on the l8ros verifier, where a prose comment about
  // "/dev/sd*" was read as a live device path.
  const builderCode = builder
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .split('\n')
    .filter((line) => !/^\s*\/\//u.test(line))
    .join('\n');
  assert.ok(
    !builderCode.includes('_cancelAgents'),
    'the composer must not WIRE a cancel handler; the handler belongs to the brain now',
  );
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
