'use strict';

// RENDER-MUTATE CAMPAIGN — batch 6: the stateful leaves across a FULL app
// render. Split 2026-12-10 after the shell-harness vacuous-identity fix
// (app must be the mount node or §9.3.13's `prevShell.parentNode !== app`
// gate fails forever and every render stacks a stale shell):
//   - STATE tests assert what the owner actually feels — typed text,
//     scroll position, open state — survive a full paint (value-capture
//     doctrine: state lives outside the node, or the node must not rebuild).
//   - IDENTITY tests are `{ todo }` until the preserved chain (§9.3.13)
//     reaches these leaves or they get build-once+patch hosts. Under the
//     vacuous harness they were green without ever running the graft path.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { installDom } = await import('./support/mini-dom.mjs');
installDom();

const { makeShellHarness } = await import('./render-mutate-shell-harness.mjs');
const frameScroll = await import('../../src/client/components/kikx-frame-scroll.mjs');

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

// Type the way a user does: property + input event, so component listeners
// (draft stores, value-capture) actually run. A bare `.value =` never leaves
// the DOM node and says nothing about the real flow.
function type(node, text) {
  node.value = text;
  node.dispatchEvent({ type: 'input', bubbles: true });
}

function findComposer(h) {
  return h.query('textarea[name=message]') || h.query('.kikx-composer textarea') || h.query('textarea');
}

test('batch6: composer TYPED TEXT survives a full render (value-capture doctrine)', async () => {
  const h = await makeShellHarness({ frames: [agentMessage('f1'), agentMessage('f2')] });
  await h.render();

  const composer = findComposer(h);
  assert.ok(composer, 'precondition: the composer textarea rendered');
  type(composer, 'half-typed message');

  await h.render();                 // THE mutation: a full app paint

  const after = findComposer(h);
  assert.ok(after, 'the composer is still mounted after the paint');
  assert.equal(after.value, 'half-typed message', 'typed text survives the paint');
});

test('batch6-TODO: composer NODE survives a full render', {
  todo: '§9.3.13 fresh-leaf doctrine rebuilds the composer host every paint; extend the preserved chain or build-once+patch kikx-composer (owner no-teardown doctrine). Was vacuously green until the 2026-12-10 harness app=body fix.',
}, async () => {
  const h = await makeShellHarness({ frames: [agentMessage('f1'), agentMessage('f2')] });
  await h.render();
  const nodeBefore = findComposer(h);
  await h.render();
  assert.ok(findComposer(h) === nodeBefore, 'the composer node must be the SAME element');
});

test('batch6: frame-list SCROLL survives the paint (capture -> restore seam)', async () => {
  const h = await makeShellHarness({ frames: [agentMessage('f1'), agentMessage('f2'), agentMessage('f3')] });
  await h.render();

  const list = h.query('.kikx-frame-list') || h.query('.aeor-scrollview__viewport');
  assert.ok(list, 'precondition: the frame list rendered');
  list.scrollHeight = 5000;
  list.clientHeight = 0;
  list.scrollTop = 1234;

  const snapshot = h.app._captureRenderSnapshot();
  assert.equal(snapshot.frameListScrollTop, 1234,
    'the pre-paint snapshot carries the scroll offset (the seam afterRender restores from)');

  await h.render();                 // THE mutation

  const after = h.query('.kikx-frame-list') || h.query('.aeor-scrollview__viewport');
  assert.ok(after, 'the frame list is still mounted');
  // Real layout measures content on the fresh node; mini-dom has none, so
  // supply what the browser would before exercising the restore itself. Its
  // anchor branch needs real rects (zero-rect captures a degenerate anchor
  // that restores first and returns), so drop the anchor and assert the raw
  // offset branch — the one that carries the value.
  after.scrollHeight = 5000;
  after.clientHeight = 0;
  frameScroll.restoreFrameListScroll(h.app, { ...snapshot, frameListAnchor: null });
  assert.equal(after.scrollTop, 1234, 'restore puts the offset back on the fresh viewport');
});

test('batch6-TODO: frame-list NODE survives a full render', {
  todo: 'viewport is a leaf under preserved main; needs chain extension or scrollview build-once. Vacuous-green until 2026-12-10.',
}, async () => {
  const h = await makeShellHarness({ frames: [agentMessage('f1')] });
  await h.render();
  const nodeBefore = h.query('.kikx-frame-list') || h.query('.aeor-scrollview__viewport');
  await h.render();
  const after = h.query('.kikx-frame-list') || h.query('.aeor-scrollview__viewport');
  assert.ok(after === nodeBefore, 'the list viewport must be the SAME element');
});

test('batch6-TODO: statusbar NODE survives a full render', {
  todo: 'statusbar = shell-level leaf, rebuilt each paint under §9.3.13; chain extension candidate. Vacuous-green until 2026-12-10.',
}, async () => {
  const h = await makeShellHarness({ frames: [agentMessage('f1')] });
  await h.render();
  const resolveBar = () => h.query('.kikx-statusbar__dot')?.parentNode || null;
  const nodeBefore = resolveBar();
  await h.render();
  assert.ok(resolveBar() === nodeBefore, 'the statusbar must be the SAME element');
});

test('batch6: an OPEN question Details stays open across a full render (owner bug #5)', async () => {
  const h = await makeShellHarness({ frames: [agentMessage('f1'), questionFrame('qf1')] });
  await h.render();

  const card = h.query('kikx-question-frame');
  assert.ok(card, 'precondition: the question rendered in the thread');
  const details = card.querySelector('details');
  assert.ok(details, 'precondition: the question exposes Details');
  details.open = true;
  details.dispatchEvent({ type: 'toggle' });   // what a real click fires

  await h.render();                 // THE mutation

  const afterCard = h.query('kikx-question-frame');
  assert.ok(afterCard, 'the question is still mounted');
  const afterDetails = afterCard.querySelector('details');
  assert.ok(afterDetails, 'the question still exposes Details');
  assert.equal(afterDetails.open, true, 'the Details the user opened is still open after the paint');
});

test('batch6-TODO: question card NODE survives a full render', {
  todo: 'kikx-question-frame host is a leaf; build-once+patch landed for updateFrame but not for full-paint host swaps. Vacuous-green until 2026-12-10.',
}, async () => {
  const h = await makeShellHarness({ frames: [agentMessage('f1'), questionFrame('qf1')] });
  await h.render();
  const cardBefore = h.query('kikx-question-frame');
  await h.render();
  assert.ok(h.query('kikx-question-frame') === cardBefore, 'the question component must be the SAME element');
});
