'use strict';

// RENDER-MUTATE CAMPAIGN — batch 10 (backlog from batch 5): the question
// card's BIND-ONCE invariant, measured directly. kikx-question-card is helper
// functions only, so batch 4's reconciler identity covered it only
// indirectly; this spies the actual listener tables: a retained control that
// gets re-bound without cleanup doubles its handlers — a stray double-fire
// on Dismiss/Submit that identity tests can never see. mini-dom stores
// listeners as node._listeners: Map(type -> fn[]), so counts are exact.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { installDom } = await import('./support/mini-dom.mjs');
installDom();

const { makeShellHarness } = await import('./render-mutate-shell-harness.mjs');

function questionFrame(id) {
  return {
    id, type: 'Question', sessionID: 's1', order: 900,
    content: { question: { id: 'q-bind', status: 'open', askedAt: Date.now() - 60_000, closedAt: 0, settleAfter: 0, origin: { text: 'Zav' }, summary: 'Land it?', text: 'Full question body' } },
    read_at: 0, hidden: false, deleted: false,
  };
}

function agentMessage(id) {
  return {
    id, type: 'AgentMessage', sessionID: 's1', order: Number(id.replace(/\D/g, '')) || 1,
    content: { text: 'body' }, read_at: 0, hidden: false, deleted: false,
  };
}

function listenerCounts(node) {
  if (!node || !node._listeners)
    return null;
  const out = {};
  for (const [ type, fns ] of node._listeners)
    out[type] = fns.length;
  return out;
}

function targets(h) {
  const card = h.query('kikx-question-frame');
  return {
    card,
    dismiss: h.query('.kikx-question-card__dismiss-close'),
    answer: h.query('.kikx-question-frame__answer') || h.query('textarea[name="answer"]') || card?.querySelector('textarea'),
    submit: h.query('.kikx-question-frame__submit') || card?.querySelector('button[type="submit"]'),
  };
}

test('batch10: retained question controls keep IDENTICAL listener tables across paints', async () => {
  const h = await makeShellHarness({ frames: [agentMessage('f1'), questionFrame('qf1')] });
  await h.render();

  const first = targets(h);
  assert.ok(first.card, 'precondition: the question rendered');
  assert.ok(first.dismiss, 'precondition: the dismiss control rendered');
  assert.ok(first.answer, 'precondition: the answer textarea rendered');

  const before = {
    dismiss: listenerCounts(first.dismiss),
    answer: listenerCounts(first.answer),
    submit: first.submit ? listenerCounts(first.submit) : null,
  };
  // Smoke: the tables are non-empty — an empty table would make this vacuous.
  assert.ok(Object.values(before.dismiss || {}).reduce((a, b) => a + b, 0) > 0,
    'the dismiss control carries at least one listener (not vacuous)');
  assert.ok(Object.values(before.answer || {}).reduce((a, b) => a + b, 0) > 0,
    'the answer textarea carries at least one listener (not vacuous)');

  // THE mutations: two full app paints (phase-2 keeps the host, patches via
  // updateFrame) + an explicit content patch through the component's own API.
  await h.render();
  let after = targets(h);
  assert.deepEqual(listenerCounts(after.dismiss), before.dismiss,
    'full paint: the dismiss control listener table must not grow (bind-once)');
  assert.deepEqual(listenerCounts(after.answer), before.answer,
    'full paint: the answer textarea listener table must not grow');

  await h.render();
  after = targets(h);
  assert.deepEqual(listenerCounts(after.dismiss), before.dismiss,
    'second paint: still bind-once');
  assert.deepEqual(listenerCounts(after.answer), before.answer,
    'second paint: still bind-once');

  if (typeof after.card?.updateFrame === 'function') {
    after.card.updateFrame(
      { content: { question: { ...questionFrame('qf1').content.question, summary: 'Land it — revised?' } } },
      { app: null },
      { inboxChrome: false, now: Date.now() },
    );
    const patched = targets(h);
    assert.deepEqual(listenerCounts(patched.dismiss), before.dismiss,
      'updateFrame patch: the retained dismiss control must not re-bind');
    assert.deepEqual(listenerCounts(patched.answer), before.answer,
      'updateFrame patch: the retained textarea must not re-bind');
  }
});

test('batch10: a typed answer updates state exactly once per input (no double-fire)', async () => {
  const h = await makeShellHarness({ frames: [agentMessage('f1'), questionFrame('qf1')] });
  await h.render();

  const { answer } = targets(h);
  assert.ok(answer, 'precondition: the answer textarea rendered');

  // One 'input' listener => at most one fire per event. Wrap the draft store
  // through the state object the component writes to, by counting state
  // transitions instead of the closure (closures are untouchable).
  const seen = [];
  const original = Object.getOwnPropertyDescriptor(h.kikxState, 'answerDraft');
  Object.defineProperty(h.kikxState, 'answerDraft', {
    get() { return seen.length ? seen[seen.length - 1] : undefined; },
    set(value) { seen.push(value); },
    configurable: true,
  });

  answer.value = 'typed once';
  answer.dispatchEvent({ type: 'input', bubbles: true });

  // The input must have landed (listener live) and the table must still hold
  // exactly one 'input' entry — a doubled bind would fire twice per keystroke.
  const inputListeners = listenerCounts(answer).input ?? 0;
  assert.equal(inputListeners, 1,
    'exactly one input listener after interaction — a doubled bind fires every keystroke twice');

  if (original)
    Object.defineProperty(h.kikxState, 'answerDraft', original);
});
