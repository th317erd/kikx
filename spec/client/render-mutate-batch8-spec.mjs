'use strict';

// RENDER-MUTATE CAMPAIGN — batch 8 (owner order: every component, every
// mutation): header search input (the documented caret-theft contract) and
// the sidebar menu's open state, both across FULL renders.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { installDom } = await import('./support/mini-dom.mjs');
installDom();

const { makeShellHarness } = await import('./render-mutate-shell-harness.mjs');

function messageFrame(id) {
  return {
    id, type: 'AgentMessage', sessionID: 's1', order: Number(id.replace(/\D/g, '')) || 1,
    content: { text: 'body' }, read_at: 0, hidden: false, deleted: false,
  };
}

test('batch8: the header search input keeps NODE and typed query across a full render', async () => {
  const h = await makeShellHarness({ frames: [messageFrame('f1')] });
  await h.render();

  const input = h.query('.kikx-session-search__input');
  assert.ok(input, 'precondition: the header search input rendered');
  input.value = 'half-typed query';
  const nodeBefore = input;

  await h.render();                     // THE mutation (the debounced-query path used to rebuild this)

  const after = h.query('.kikx-session-search__input');
  assert.equal(after, nodeBefore, 'the search input must be the SAME element (caret/selection survive)');
  assert.equal(after.value, 'half-typed query', 'the typed query survives the paint');
});

test('batch8: an OPEN filter popup stays open with the same node across full renders', async () => {
  const h = await makeShellHarness({ frames: [messageFrame('f1')] });
  await h.render();

  const popup = h.query('kikx-frame-filter-popup');
  assert.ok(popup, 'precondition: the filter popup rendered in the header');
  // open it the real way (its button),
  const button = popup.querySelector('.kikx-frame-filter__button');
  if (button && typeof button.dispatchEvent === 'function')
    button.dispatchEvent(new CustomEvent('click', { bubbles: true }));
  if (!popup.isOpen && typeof popup._toggle === 'function') popup._toggle();
  assert.equal(popup.isOpen, true, 'precondition: panel open');

  const nodeBefore = popup;

  await h.render();                     // THE mutation

  const after = h.query('kikx-frame-filter-popup');
  assert.equal(after, nodeBefore, 'the popup element survives (header leaf pinned by batch6 chain)');
  assert.equal(after.isOpen, true, 'the OPEN state is not clobbered by the paint');
});
