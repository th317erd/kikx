'use strict';

// RENDER-MUTATE CAMPAIGN — batch 8: header search input + open filter popup
// across FULL renders. Split 2026-12-10 with batch 6 (vacuous-identity fix):
// STATE first (typed query, popup open), IDENTITY as `{ todo }` until the
// preserved chain / build-once hosts reach these leaves.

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

function type(node, text) {
  node.value = text;
  node.dispatchEvent({ type: 'input', bubbles: true });
}

test('batch8: the header search TYPED QUERY survives a full render', async () => {
  const h = await makeShellHarness({ frames: [messageFrame('f1')] });
  await h.render();

  const input = h.query('.kikx-session-search__input');
  assert.ok(input, 'precondition: the header search input rendered');
  type(input, 'half-typed query');

  await h.render();                     // THE mutation (the debounced-query path)

  const after = h.query('.kikx-session-search__input');
  assert.ok(after, 'the search input is still mounted');
  assert.equal(after.value, 'half-typed query', 'the typed query survives the paint');
});

test('batch8-TODO: header search NODE survives a full render (caret contract)', {
  todo: 'topbar/search = leaf outside the preserved chain; {render:false} protects updateFrame repaints, not full paints. Chain extension candidate. Vacuous-green until 2026-12-10.',
}, async () => {
  const h = await makeShellHarness({ frames: [messageFrame('f1')] });
  await h.render();
  const nodeBefore = h.query('.kikx-session-search__input');
  await h.render();
  assert.ok(h.query('.kikx-session-search__input') === nodeBefore, 'the search input must be the SAME element');
});

test('batch8: an OPEN filter popup stays OPEN across full renders', async () => {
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

  await h.render();                     // THE mutation

  const after = h.query('kikx-frame-filter-popup');
  assert.ok(after, 'the popup element is still mounted');
  assert.equal(after.isOpen, true, 'the OPEN state is not clobbered by the paint');
});

test('batch8-TODO: filter popup NODE survives a full render', {
  todo: 'popup host rebuilt with its header leaf on full paint; build-once+patch covers updateFrame only. Vacuous-green until 2026-12-10.',
}, async () => {
  const h = await makeShellHarness({ frames: [messageFrame('f1')] });
  await h.render();
  const popup = h.query('kikx-frame-filter-popup');
  const button = popup?.querySelector('.kikx-frame-filter__button');
  if (button && typeof button.dispatchEvent === 'function')
    button.dispatchEvent(new CustomEvent('click', { bubbles: true }));
  if (popup && !popup.isOpen && typeof popup._toggle === 'function') popup._toggle();
  const nodeBefore = popup;
  await h.render();
  assert.ok(h.query('kikx-frame-filter-popup') === nodeBefore, 'the popup element survives');
});
