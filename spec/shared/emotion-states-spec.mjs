'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { EMOTION_STATES, EMOTION_GRID_SIZE, DEFAULT_EMOTION_ID, mapEmotionForMood, emotionById } from '../../src/shared/emotion-states.mjs';

test('registry exports exactly 49 states on a 7x7 grid', () => {
  assert.equal(EMOTION_GRID_SIZE, 7);
  assert.equal(EMOTION_STATES.length, 49);
});

test('every entry matches the {id,label,emoji,row,col} schema', () => {
  for (const state of EMOTION_STATES) {
    assert.equal(typeof state.id, 'string', `id of ${JSON.stringify(state)}`);
    assert.ok(state.id, 'id must be non-empty');
    assert.equal(typeof state.label, 'string');
    assert.ok(state.label.length > 0, `label of ${state.id}`);
    assert.equal(typeof state.emoji, 'string');
    assert.ok(state.emoji.length > 0, `emoji of ${state.id}`);
    assert.ok(Number.isInteger(state.row) && state.row >= 0 && state.row < 7, `row of ${state.id}`);
    assert.ok(Number.isInteger(state.col) && state.col >= 0 && state.col < 7, `col of ${state.id}`);
  }
});

test('ids, emojis, and grid cells are all unique', () => {
  const ids = new Set(EMOTION_STATES.map((s) => s.id));
  const emojis = new Set(EMOTION_STATES.map((s) => s.emoji));
  const cells = new Set(EMOTION_STATES.map((s) => `${s.row},${s.col}`));
  assert.equal(ids.size, 49, 'duplicate ids');
  assert.equal(emojis.size, 49, 'duplicate emojis');
  assert.equal(cells.size, 49, 'duplicate grid cells');
});

test('coverage: Sad, Angry, Stressed, Happy, Laughing, Busy exist and moods -3..3 all map', () => {
  for (const id of ['sad', 'angry', 'stressed', 'happy', 'laughing', 'busy'])
    assert.ok(emotionById(id), `missing required state ${id}`);

  for (let mood = -3; mood <= 3; mood += 0.5) {
    const id = mapEmotionForMood({ mood, moodWord: undefined, phase: undefined });
    assert.ok(emotionById(id), `mood ${mood} mapped to unknown id ${id}`);
  }
});

test('thinking is the centered default and sleeping exists as its own state', () => {
  const thinking = emotionById('thinking');
  const sleeping = emotionById('sleeping');
  assert.ok(thinking, 'thinking must exist');
  assert.ok(sleeping, 'sleeping must exist (turn-end state)');
  assert.equal(thinking.row, 3, 'thinking must be centered');
  assert.equal(thinking.col, 3);
  assert.equal(DEFAULT_EMOTION_ID, 'thinking');
  assert.equal(mapEmotionForMood({}), 'thinking');
  assert.equal(mapEmotionForMood({ mood: undefined, moodWord: undefined }), 'thinking');
});

test('moodWord drives the mapping and unknown words fall back to thinking', () => {
  assert.equal(mapEmotionForMood({ moodWord: 'Happy' }), 'happy');
  const cranky = mapEmotionForMood({ moodWord: 'Cranky' });
  assert.ok(emotionById(cranky), 'Cranky must map to a real state');
  assert.equal(mapEmotionForMood({ moodWord: 'nonexistentword' }), 'thinking');
  const two = mapEmotionForMood({ mood: 2, moodWord: undefined });
  assert.ok(emotionById(two), 'mood 2 must map to a real state');
});

test('phase overrides pin sleeping at turn end', () => {
  assert.equal(mapEmotionForMood({ mood: 2, moodWord: 'Happy', phase: 'end' }), 'sleeping');
});
