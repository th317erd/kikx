'use strict';

// Owner placement ruling (2026-12-08): the Dismiss sits at the VERY FAR
// RIGHT of the title bar — after the caption/type chip, even if it pushes
// the caption inward. Order: main (author/time) … status (caption) → Dismiss.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { installDom } = await import('./support/mini-dom.mjs');
installDom();

const { KikxFrameItem } = await import('../../src/client/components/kikx-frame-item.mjs');
const { MessageFrameElement } = await import('../../src/client/components/message-frame-element.mjs');

test('titlebar order: main … caption … Dismiss LAST (far right)', () => {
  const item = new KikxFrameItem();
  item._appState = {};
  const control = MessageFrameElement.createDismissControl(
    { id: 'f1', type: 'AgentMessage', sessionID: 's1' },
    () => {},
  );
  const meta = item._buildFrameMeta(
    { id: 'f1', type: 'AgentMessage', sessionID: 's1', authorDisplayName: 'Marie', content: { text: 'hi' } },
    false,
    control,
  );

  assert.ok(meta, 'meta built');
  const children = [...meta.children];
  assert.equal(children.length, 3, 'main + status + dismiss');
  assert.ok(children[0].classList.contains('kikx-frame__meta-main'), 'author/time cluster first');
  assert.ok(children[1].classList.contains('kikx-frame__meta-status'), 'caption sits before the control');
  assert.equal(children[2], control, 'the Dismiss is the LAST child — pushed to the far right edge');
  assert.equal(children[2].localName, 'aeor-progress-button', 'and it is the round control');
});

test('no dismissable control → the caption keeps the far right (two children)', () => {
  const item = new KikxFrameItem();
  item._appState = {};
  const meta = item._buildFrameMeta(
    { id: 'f2', type: 'UserMessage', sessionID: 's1', authorDisplayName: 'Wyatt', content: { text: 'yo' } },
    false,
    null,
  );
  const children = [...meta.children];
  assert.equal(children.length, 2, 'non-dismissable frames pass no control');
  assert.ok(children[1].classList.contains('kikx-frame__meta-status'), 'caption ends the row');
});
