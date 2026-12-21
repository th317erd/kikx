'use strict';

// frameEmotionStateID: the client path that resolves a frame's emotion to a
// registry state id — the seam the animated character renders from.
// Contract (owner update): progress frame {mood,moodWord} is the swap trigger;
// turn end flips to 'sleeping'; default 'thinking'.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);

globalThis.HTMLElement ??= class {};
globalThis.customElements ??= { get: () => null, define: () => {} };

const { frameEmotionStateID } = await import('../../src/client/components/kikx-frame-item-helpers.mjs');

test('progress frame with mood:1 + Happy resolves to the happy state id', () => {
  const frame = { type: 'AgentProgress', content: { mood: 1, moodWord: 'Happy' } };
  assert.equal(frameEmotionStateID(frame), 'happy');
});

test('turn end flips to sleeping, and a new progress frame flips back', () => {
  const end = { type: 'AgentMessage', content: { turnReport: true, status: 'done' } };
  assert.equal(frameEmotionStateID(end), 'sleeping');

  const back = { type: 'AgentProgress', content: { mood: 0, moodWord: 'Meh' } };
  assert.equal(frameEmotionStateID(back), 'meh');
});

test('end-turn tool frames are turn end too, even with a mood present', () => {
  const frame = { type: 'EndTurnToolFrame', content: { mood: 2, moodWord: 'Happy', turnReport: true } };
  assert.equal(frameEmotionStateID(frame), 'sleeping');
});

test('frames with no usable emotion fall back to thinking', () => {
  assert.equal(frameEmotionStateID({ type: 'AgentProgress', content: {} }), 'thinking');
  assert.equal(frameEmotionStateID({ type: 'AgentMessage', content: {} }), 'thinking');
  assert.equal(frameEmotionStateID(undefined), 'thinking');
});
