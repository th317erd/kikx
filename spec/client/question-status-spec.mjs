'use strict';

// Owner 2026-12-08 (question-frame rework #2): every other message type
// shows a caption + icon in its title bar; Question must too — caption
// literally "User Message", icon a question-mark SVG.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { installDom } = await import('./support/mini-dom.mjs');
installDom();

const { frameHeaderStatus } = await import('../../src/client/components/kikx-frame-item-helpers.mjs');

test('Question carries the caption "Question" with a BOLD question-mark icon (owner correction 2026-12-09)', () => {
  const data = frameHeaderStatus(
    { id: 'q1', type: 'Question', sessionID: 's1', content: { text: 'Should I land it?' } },
    false,
    {},
  );
  assert.ok(data, 'a status descriptor exists for Question frames');
  assert.equal(data.label, 'Question', 'owner corrected the caption: this IS a Question, not a User Message');
  assert.equal(data.icon, 'question', 'a question-mark glyph, not the generic chat icon');
});
