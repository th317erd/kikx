'use strict';

// RENDER-MUTATE CAMPAIGN — batch 3 (owner order: every component, every
// mutation): kikx-frame-filter-popup. The popup must PATCH on refresh —
// an open panel, checked filters and panel scroll survive every repaint.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { installDom } = await import('./support/mini-dom.mjs');
installDom();

// mini-dom's document has no event-target API; the popup installs
// outside-click handlers on open. Shim only this spec's process.
if (typeof document.addEventListener !== 'function') {
  document.addEventListener = () => {};
  document.removeEventListener = () => {};
}

const { snapshot, userState, assertPersisted, assertUserState } = await import('./render-mutate-support.mjs');
await import('../../src/client/components/kikx-frame-filter-popup.mjs');
const { KikxFrameFilterPopup } = globalThis.customElements.get('kikx-frame-filter-popup')
  ? { KikxFrameFilterPopup: class extends (globalThis.customElements.get('kikx-frame-filter-popup').prototype.constructor) {} }
  : {};

function mountPopup(frameFilters = {}) {
  const el = document.createElement('kikx-frame-filter-popup');
  const appState = { frameFilters: { ...frameFilters } };
  const app = { _state: appState, _requestRender: () => {} };
  document.body.appendChild(el);
  el.configure({ app, appState, sessionID: 's1' });
  return { el, appState, app };
}

function openPopup(el) {
  const button = el.querySelector('.kikx-frame-filter__button');
  if (button) button.dispatchEvent(new (globalThis.CustomEvent || Object)('click', { bubbles: true }));
  if (!el.isOpen && typeof el._toggle === 'function') el._toggle();
}

function rowState(el) {
  const rows = [...(el.querySelectorAll?.('.kikx-frame-filter__row') || [])];
  return rows.map((r) => ({
    cls: String(r.className),
    pressed: r.getAttribute?.('aria-pressed'),
    checked: r.querySelector?.('input') ? r.querySelector('input').checked : null,
  }));
}

test('popup mutate: one gate filter flips while the panel stays open with identity intact', () => {
  const { el, appState } = mountPopup();
  openPopup(el);
  assert.equal(el.isOpen, true, 'precondition: panel open');

  const before = snapshot(el);
  const rowBefore = rowState(el);

  appState.frameFilters.read = true;          // THE mutation (state flip)
  el._render();                                // app-driven repaint path

  assertPersisted(before, snapshot(el), { label: 'popup gate flip' });
  assert.equal(el.isOpen, true, 'the open panel stays open across repaint');
});

test('popup mutate: session change via reconfigure keeps the panel open + rows', () => {
  const { el, app } = mountPopup();
  openPopup(el);
  assert.equal(el.isOpen, true);

  const before = snapshot(el);

  el.configure({ app, appState: app._state, sessionID: 's2' });  // THE mutation

  assertPersisted(before, snapshot(el), { label: 'popup reconfigure' });
  assert.equal(el.isOpen, true, 'reconfigure must not close the panel');
});

test('popup mutate: no-op repaint changes nothing at all', () => {
  const { el } = mountPopup();
  openPopup(el);

  const before = snapshot(el);
  const rowsBefore = JSON.stringify(rowState(el));

  el._render();                                // repaint with identical state

  assertPersisted(before, snapshot(el), { label: 'popup no-op' });
  assert.equal(JSON.stringify(rowState(el)), rowsBefore, 'row states identical');
});

test('popup mutate: category filter count changes are reflected without rebuilding identity', () => {
  const { el, appState } = mountPopup({ types: ['AgentMessage'] });
  openPopup(el);

  const before = snapshot(el);

  appState.frameFilters.types = ['AgentMessage', 'Question'];   // THE mutation
  el._render();

  assertPersisted(before, snapshot(el), { label: 'popup types change' });
});
