'use strict';

// RENDER-MUTATE CAMPAIGN — batch 4 (owner order: every component, every
// mutation): the Inbox list RECONCILER (its own comments promise "repaint a
// card whose OWN state changed, without touching its neighbours") and the
// overflow menu (same rebuild bug the filter popup had).

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { installDom } = await import('./support/mini-dom.mjs');
installDom();
if (typeof document.addEventListener !== 'function') {
  document.addEventListener = () => {};
  document.removeEventListener = () => {};
}

const { snapshot, assertPersisted } = await import('./render-mutate-support.mjs');
const { buildInboxList, syncInboxList } = await import('../../src/client/components/kikx-inbox-list.mjs');
await import('../../src/client/components/kikx-overflow-popup.mjs');
await import('../../src/client/components/kikx-frame-filter-popup.mjs');

function question(id, overrides = {}) {
  return {
    id, sessionID: 's1', status: 'open', askedAt: Date.now() - 60_000,
    closedAt: 0, settleAfter: 0, text: `Question ${id}?`, summary: `Ask ${id}`,
    origin: { text: 'Zav' }, priority: 'normal', index: 1,
    ...overrides,
  };
}

function mountInbox(questions) {
  const holder = document.createElement('div');
  const container = document.createElement('div');
  container.className = 'kikx-inbox';
  holder.appendChild(container);
  document.body.appendChild(holder);
  const app = {
    _state: { questionsState: { questions, counts: { open: questions.filter((q) => q.status === 'open').length }, loaded: true } },
    querySelector: (sel) => holder.querySelector(sel),
    querySelectorAll: (sel) => holder.querySelectorAll(sel),
    _requestRender: () => {},
  };
  const list = buildInboxList(app, {});
  container.appendChild(list);
  return { app, container: holder };
}

const cards = (container) => [...container.querySelectorAll('[data-question-id]')];

// ---------------- Inbox reconciler ---------------------------------------

test('inbox sync: a no-op keeps every row node identity', () => {
  const q1 = question('q1');
  const q2 = question('q2');
  const { app, container } = mountInbox([q1, q2]);

  const before = snapshot(container);
  const synced = syncInboxList(app, {});

  assert.equal(synced, true, 'sync handled the list');
  assertPersisted(before, snapshot(container), { label: 'inbox no-op sync' });
});

test('inbox sync: ONE row changes state — siblings keep identity (the promise in the comment)', () => {
  const q1 = question('q1');
  const q2 = question('q2');
  const { app, container } = mountInbox([q1, q2]);

  const q2Node = cards(container).find((c) => c.getAttribute('data-question-id') === 'q2');
  assert.ok(q2Node, 'precondition: q2 row rendered');

  // THE mutation: q1 gets answered (stays visible inside its receipt window)
  app._state.questionsState.questions = [
    question('q1', { status: 'answered', answer: 'done', closedAt: Date.now(), settleAfter: 60_000 }),
    q2,
  ];
  syncInboxList(app, {});

  const q2After = cards(container).find((c) => c.getAttribute('data-question-id') === 'q2');
  assert.equal(q2After, q2Node, 'the NEIGHBOURING row is the SAME node — repaint stays local');
});

test('inbox sync: a NEW question arrives — existing rows keep identity, one row added', () => {
  const q1 = question('q1');
  const { app, container } = mountInbox([q1]);

  const q1Node = cards(container).find((c) => c.getAttribute('data-question-id') === 'q1');
  const beforeCount = cards(container).length;

  app._state.questionsState.questions = [q1, question('q2')];
  syncInboxList(app, {});

  const after = cards(container);
  assert.equal(after.length, beforeCount + 1, 'exactly one row added');
  assert.equal(after.find((c) => c.getAttribute('data-question-id') === 'q1'), q1Node,
    'the existing row node survives a sibling insertion (no teardown of neighbours)');
});

test('inbox sync: dropping a retired question removes ONLY its row', () => {
  const q1 = question('q1');
  const q2 = question('q2');
  const { app, container } = mountInbox([q1, q2]);
  const q2Node = cards(container).find((c) => c.getAttribute('data-question-id') === 'q2');

  app._state.questionsState.questions = [q2];
  syncInboxList(app, {});

  const after = cards(container);
  assert.equal(after.length, 1, 'one row gone');
  assert.equal(after[0].getAttribute('data-question-id'), 'q2');
  assert.equal(after[0], q2Node, 'the survivor kept its node');
});

test('inbox sync: last question leaves — the empty state swaps in (allowed structural change)', () => {
  const { app, container } = mountInbox([question('q1')]);

  app._state.questionsState.questions = [];
  syncInboxList(app, {});

  assert.ok(container.querySelector('.kikx-inbox-empty'), 'empty state present');
  assert.equal(cards(container).length, 0, 'no rows left');
});

// ---------------- overflow menu ------------------------------------------

function mountOverflow(actions = [{ id: 'a1', label: 'Action one' }]) {
  const el = document.createElement('kikx-overflow-popup');
  const appState = {};
  const app = { _state: appState, _requestRender: () => {} };
  document.body.appendChild(el);
  el.configure({ app, appState, sessionID: 's1', actions });
  return { el, app, appState };
}

function openOverflow(el) {
  const button = el.querySelector('.kikx-overflow__button');
  if (button) button.dispatchEvent(new CustomEvent('click', { bubbles: true }));
  if (!el.isOpen && typeof el._toggle === 'function') el._toggle();
}

test('overflow mutate: a no-op repaint keeps identity and the open menu', () => {
  const { el } = mountOverflow();
  openOverflow(el);
  assert.equal(el.isOpen, true, 'precondition: open');

  const before = snapshot(el);
  el._render();

  assertPersisted(before, snapshot(el), { label: 'overflow no-op' });
  assert.equal(el.isOpen, true, 'the open menu stays open');
});

test('overflow mutate: reconfigure with new actions keeps existing action nodes', () => {
  const { el, app } = mountOverflow([{ id: 'a1', label: 'Action one' }]);
  openOverflow(el);

  const before = snapshot(el);
  el.configure({ app, appState: app._state, sessionID: 's1', actions: [{ id: 'a1', label: 'Action one' }] });

  assertPersisted(before, snapshot(el), { label: 'overflow reconfigure' });
  assert.equal(el.isOpen, true, 'still open');
});
