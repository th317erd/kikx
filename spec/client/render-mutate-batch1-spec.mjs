'use strict';

// RENDER-MUTATE CAMPAIGN — batch 1 (owner order 2026-12-10): one test per
// mutation for the highest-traffic components. Each test: render → mutate
// USER state → apply ONE mutation → assert identity + user state survive.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { installDom } = await import('./support/mini-dom.mjs');
installDom();

const { snapshot, userState, assertPersisted, assertUserState } = await import('./render-mutate-support.mjs');
const { KikxQuestionFrame } = await import('../../src/client/components/kikx-question-frame.mjs');
const { KikxUpdateFrame } = await import('../../src/client/components/kikx-update-frame.mjs');

function question(overrides = {}) {
  return {
    id: 'q1', sessionID: 's1', type: 'Question',
    content: {
      question: {
        id: 'q1', status: 'open', askedAt: Date.now() - 60_000, closedAt: 0,
        settleAfter: 0, origin: { text: 'Zav' }, priority: 'normal',
        summary: 'Land the patches now?', text: 'Line one of the wall.\nMore body text here.',
        ...overrides,
      },
    },
  };
}

function openDetails(el) {
  const d = el.querySelector('details');
  if (d) d.open = true;
}

// ---------------- kikx-question-frame: one test per mutation --------------

test('mutate: priority normal->high keeps node identity + open Details + typed text', () => {
  const el = new KikxQuestionFrame();
  el.updateFrame(question(), {});
  openDetails(el);
  const ta = el.querySelector('textarea');
  ta.value = 'half-typed an answer';

  const before = snapshot(el);
  const usBefore = userState(el);

  el.updateFrame(question({ priority: 'high' }), {});   // THE mutation

  assertPersisted(before, snapshot(el), { label: 'question priority' });
  assertUserState(usBefore, userState(el), { label: 'question priority' });
});

test('mutate: status open->answered keeps node identity + Details + typed text', () => {
  const el = new KikxQuestionFrame();
  el.updateFrame(question(), {});
  openDetails(el);
  el.querySelector('textarea').value = 'typing through the close';

  const before = snapshot(el);
  const usBefore = userState(el);

  el.updateFrame(question({ status: 'answered', answer: 'other user', closedAt: Date.now(), settleAfter: 60_000 }), {});

  assertPersisted(before, snapshot(el), { label: 'question answered', allowGone: [ 'kikx-question-card__dismiss' ] });
  assertUserState(usBefore, userState(el), { label: 'question answered' });
});

test('mutate: summary text change patches in place (no rebuild)', () => {
  const el = new KikxQuestionFrame();
  el.updateFrame(question(), {});
  openDetails(el);
  const before = snapshot(el);
  const usBefore = userState(el);

  el.updateFrame(question({ summary: 'A different summary line' }), {});

  assertPersisted(before, snapshot(el), { label: 'question summary change' });
  assertUserState(usBefore, userState(el), { label: 'question summary change' });
  assert.match(el.querySelector('.kikx-update__summary').textContent, /A different summary line/);
});

test('mutate: question body text change patches in place', () => {
  const el = new KikxQuestionFrame();
  el.updateFrame(question(), {});
  openDetails(el);
  const before = snapshot(el);
  const usBefore = userState(el);

  el.updateFrame(question({ text: 'Completely different body' }), {});

  assertPersisted(before, snapshot(el), { label: 'question body change' });
  assertUserState(usBefore, userState(el), { label: 'question body change' });
});

test('mutate: an unrelated NEW question arriving must not disturb this one (owner: the exact live bug)', () => {
  const el = new KikxQuestionFrame();
  el.updateFrame(question(), {});
  openDetails(el);
  el.querySelector('textarea').value = 'answering right now';

  const before = snapshot(el);
  const usBefore = userState(el);

  // The mutation a NEW question arrival causes on existing rows: a refresh
  // re-calls updateFrame with the SAME logical question (no data change).
  el.updateFrame(question(), {});

  assertPersisted(before, snapshot(el), { label: 'no-op refresh' });
  assertUserState(usBefore, userState(el), { label: 'no-op refresh' });
});

test('mutate: settle window starts (closedAt+settleAfter set) keeps Details + text', () => {
  const el = new KikxQuestionFrame();
  el.updateFrame(question({ status: 'dismissed', closedAt: 0, settleAfter: 0 }), {});
  openDetails(el);

  const before = snapshot(el);
  const usBefore = userState(el);

  el.updateFrame(question({ status: 'dismissed', closedAt: Date.now(), settleAfter: 60_000 }), {});

  assertPersisted(before, snapshot(el), { label: 'settle window start' });
  assertUserState(usBefore, userState(el), { label: 'settle window start' });
});

// ---------------- kikx-update-frame: one test per mutation ---------------

function progress(overrides = {}) {
  return {
    id: 'f1', type: 'AgentProgress', sessionID: 's1',
    content: { summary: 'Coordinator stepping through phase two.', text: 'long body here' },
    read_at: 0,
    ...overrides,
  };
}

test('mutate: update summary change keeps identity', () => {
  const el = new KikxUpdateFrame();
  el.updateFrame(progress(), {});
  const before = snapshot(el);

  el.updateFrame(progress({ content: { summary: 'A new summary', text: 'long body here' } }), {});

  assertPersisted(before, snapshot(el), { label: 'update summary' });
  assert.match(el.querySelector('.kikx-update__summary').textContent, /A new summary/);
});

test('mutate: update body text change keeps identity', () => {
  const el = new KikxUpdateFrame();
  el.updateFrame(progress(), {});
  const before = snapshot(el);

  el.updateFrame(progress({ content: { summary: 'Coordinator stepping through phase two.', text: 'DIFFERENT body' } }), {});

  assertPersisted(before, snapshot(el), { label: 'update body' });
});

test('mutate: read_at 0->ts keeps identity (Dismiss becomes green check in place)', () => {
  const el = new KikxUpdateFrame();
  el.updateFrame(progress(), {});
  const before = snapshot(el);

  el.updateFrame(progress({ read_at: Date.now() }), {});

  assertPersisted(before, snapshot(el), { label: 'update read_at' });
});

test('mutate: no-op refresh of an update frame changes nothing', () => {
  const el = new KikxUpdateFrame();
  el.updateFrame(progress(), {});
  const before = snapshot(el);

  el.updateFrame(progress(), {});

  assertPersisted(before, snapshot(el), { label: 'update no-op' });
});
