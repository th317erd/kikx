'use strict';

// RENDER-MUTATE CAMPAIGN — batch 5 (owner order: every component, every
// mutation): kikx-frame-quick-actions — the expand/collapse control syncs
// IN PLACE, and the quick-action spec is a pure function of the frame
// (each mutation pinned separately).

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { installDom } = await import('./support/mini-dom.mjs');
installDom();

const { snapshot, assertPersisted } = await import('./render-mutate-support.mjs');
const {
  syncExpandCollapseButton,
  quickActionSpecForFrame,
} = await import('../../src/client/components/kikx-frame-quick-actions.mjs');

function mountToolbar(detailsOpen = false) {
  // Shape mirrors production: toolbar lives inside the frame root, the
  // expand state is read from <details> elements under the root.
  const root = document.createElement('div');
  root.className = 'kikx-frame__content';
  const toolbar = document.createElement('div');
  toolbar.className = 'kikx-frame__toolbar';
  const button = document.createElement('button');
  button.className = 'kikx-frame__quick-action kikx-frame__quick-action--expand-collapse';
  toolbar.appendChild(button);
  const details = document.createElement('details');
  details.open = detailsOpen;
  root.appendChild(details);
  root.appendChild(toolbar);
  document.body.appendChild(root);
  return { root, toolbar, button, details };
}

// -------- expand/collapse sync: one mutation per test --------------------

test('quick-actions mutate: opening Details flips the icon IN PLACE (same button node)', () => {
  const { toolbar, button, details } = mountToolbar(false);
  syncExpandCollapseButton(toolbar);
  const before = snapshot(toolbar);

  details.open = true;                 // THE mutation
  syncExpandCollapseButton(toolbar);

  const controlKey = [...before.keys()].find((k) => k.includes('expand-collapse'));
  assert.ok(controlKey, 'the expand control is in the snapshot');
  assertPersisted(before, snapshot(toolbar), { label: 'expand open', sameKeys: [controlKey] });
  assert.equal(button.dataset.icon, 'unfold-less', 'open details = collapse affordance');
});

test('quick-actions mutate: closing Details flips the icon back IN PLACE', () => {
  const { toolbar, button, details } = mountToolbar(true);
  syncExpandCollapseButton(toolbar);
  const before = snapshot(toolbar);

  details.open = false;                // THE mutation
  syncExpandCollapseButton(toolbar);

  const controlKey = [...before.keys()].find((k) => k.includes('expand-collapse'));
  assert.ok(controlKey, 'the expand control is in the snapshot');
  assertPersisted(before, snapshot(toolbar), { label: 'expand close', sameKeys: [controlKey] });
  assert.equal(button.dataset.icon, 'unfold-more', 'closed details = expand affordance');
});

// -------- quick-action spec: one mutation per test -----------------------

function messageFrame(overrides = {}) {
  return {
    id: 'f1', type: 'AgentMessage', sessionID: 's1',
    content: { text: 'Some **markdown** the user can copy.' },
    read_at: 0, hidden: false,
    ...overrides,
  };
}

test('spec mutate: message text present → copy offered', () => {
  const spec = quickActionSpecForFrame(messageFrame());
  assert.equal(spec.copy, true, 'markdown exists so Copy is live');
});

test('spec mutate: message text removed → copy withdrawn (no dead affordance)', () => {
  const spec = quickActionSpecForFrame(messageFrame({ content: { text: '' } }));
  assert.equal(spec.copy, false, 'nothing to copy = no Copy button');
});

test('spec mutate: canExpand false→true offers expand', () => {
  assert.equal(quickActionSpecForFrame(messageFrame(), false).expand, false);
  assert.equal(quickActionSpecForFrame(messageFrame(), true).expand, true);
});

test('spec mutate: an explicit frame-level suppression beats the defaults', () => {
  const frame = messageFrame({
    getQuickActionButtons: () => ({ quote: false, copy: false, expand: false }),
  });
  const spec = quickActionSpecForFrame(frame, true);
  assert.deepEqual(spec, { quote: false, copy: false, expand: false },
    'the frame\'s own declaration wins over every default');
});
