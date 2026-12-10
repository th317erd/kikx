'use strict';

// RENDER-MUTATE CAMPAIGN — batch 6: the stateful leaves across a FULL app
// render. The shell-skeleton transplant preserves the FRAME chain; these
// tests demand identity + user state for the leaves users actually touch:
// the composer's typed text, the frame list's scroll position, the statusbar
// node, and an open question's Details — across renderAppShell ×2.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { installDom } = await import('./support/mini-dom.mjs');
installDom();

const { makeShellHarness } = await import('./render-mutate-shell-harness.mjs');
const { snapshot, assertPersisted } = await import('./render-mutate-support.mjs');

function agentMessage(id, extra = {}) {
  return {
    id, type: 'AgentMessage', sessionID: 's1', order: Number(id.replace(/\D/g, '')) || 1,
    content: { text: 'A message body for the frame list.' },
    read_at: 0, hidden: false, deleted: false, ...extra,
  };
}

function questionFrame(id) {
  return {
    id, type: 'Question', sessionID: 's1', order: 900,
    content: { question: { id: 'q1', status: 'open', askedAt: Date.now() - 60_000, closedAt: 0, settleAfter: 0, origin: { text: 'Zav' }, summary: 'Land it?', text: 'Full question body' } },
    read_at: 0, hidden: false, deleted: false,
  };
}

test('batch6: composer textarea keeps NODE and typed VALUE across a full render', async () => {
  const h = await makeShellHarness({ frames: [agentMessage('f1'), agentMessage('f2')] });
  await h.render();

  const composer = h.query('textarea[name=message]')
    || h.query('.kikx-composer textarea')
    || h.query('textarea');
  assert.ok(composer, 'precondition: the composer textarea rendered');

  composer.value = 'half-typed message';
  const nodeBefore = composer;

  await h.render();                 // THE mutation: a full app paint

  const after = h.query('textarea[name=message]')
    || h.query('.kikx-composer textarea')
    || h.query('textarea');
  assert.equal(after, nodeBefore, 'the composer node must be the SAME element (owner: never rebuild what holds typed text)');
  assert.equal(after.value, 'half-typed message', 'typed text survives the paint');
});

test('batch6: frame-list viewport keeps NODE and scrollTop across a full render', async () => {
  const h = await makeShellHarness({ frames: [agentMessage('f1'), agentMessage('f2'), agentMessage('f3')] });
  await h.render();

  const list = h.query('.kikx-frame-list') || h.query('.aeor-scrollview__viewport');
  assert.ok(list, 'precondition: the frame list rendered');
  list.scrollHeight = 5000;
  list.scrollTop = 1234;
  const nodeBefore = list;

  await h.render();                 // THE mutation

  const after = h.query('.kikx-frame-list') || h.query('.aeor-scrollview__viewport');
  assert.equal(after, nodeBefore, 'the list viewport must be the SAME element');
  assert.equal(after.scrollTop, 1234, 'scroll position survives the paint');
});

test('batch6: statusbar keeps NODE identity across a full render', async () => {
  const h = await makeShellHarness({ frames: [agentMessage('f1')] });
  await h.render();

  const resolveBar = () => h.query('.kikx-statusbar__dot')?.parentNode || null;
  const bar = resolveBar();
  assert.ok(bar, 'precondition: the statusbar rendered (via its dot child — root class is bindState-only in mini-dom)');
  const nodeBefore = bar;

  await h.render();                 // THE mutation

  assert.equal(resolveBar(), nodeBefore, 'the statusbar must be the SAME element');
});

test('batch6: an open question Details survives a full render (identity + open + summary)', async () => {
  const h = await makeShellHarness({ frames: [agentMessage('f1'), questionFrame('qf1')] });
  await h.render();

  const card = h.query('kikx-question-frame');
  assert.ok(card, 'precondition: the question rendered in the thread');
  const details = card.querySelector('details');
  assert.ok(details, 'precondition: the question exposes Details');
  details.open = true;
  const cardBefore = card;
  const detailsBefore = details;

  await h.render();                 // THE mutation

  const afterCard = h.query('kikx-question-frame');
  assert.equal(afterCard, cardBefore, 'the question component must be the SAME element');
  assert.equal(afterCard.querySelector('details'), detailsBefore, 'the Details element keeps identity');
  assert.equal(detailsBefore.open, true, 'the open state the user set is still open');
});
