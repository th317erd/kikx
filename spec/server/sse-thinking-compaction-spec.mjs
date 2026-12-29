'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { compactRuntimeEventForSSE } from '../../src/server/events.mjs';

test('compactRuntimeEventForSSE strips thinking chunks and duplicate text from a phantom AgentThinking event', () => {
  let original = {
    type: 'frame.phantom',
    sessionID: 'ses_1',
    frame: {
      id: 'frame_1:thinking',
      type: 'AgentThinking',
      phantom: true,
      content: {
        text: 'full thinking text',
        thinking: {
          text: 'full thinking text',
          chunks: { '1': 'full ', '2': 'thinking text' },
          status: 'streaming',
        },
      },
    },
  };
  let compact = compactRuntimeEventForSSE(original);
  assert.notEqual(compact, original, 'returns a projected event');
  assert.equal(compact.frame.content.text, 'full thinking text');
  assert.equal(compact.frame.content.thinking.status, 'streaming');
  assert.equal(compact.frame.content.thinking.chunks, undefined);
  assert.equal(compact.frame.content.thinking.text, undefined);
  assert.ok(original.frame.content.thinking.chunks, 'does not mutate the durable source event');
});

test('compactRuntimeEventForSSE strips chunks from final AgentMessage thinking but keeps thinking text', () => {
  let event = {
    type: 'frame.added',
    frame: {
      id: 'frame_2',
      type: 'AgentMessage',
      content: {
        text: 'answer',
        thinking: { text: 'reasoning', chunks: { '1': 'reasoning' }, status: 'complete' },
      },
    },
  };
  let compact = compactRuntimeEventForSSE(event);
  assert.equal(compact.frame.content.thinking.text, 'reasoning');
  assert.equal(compact.frame.content.thinking.status, 'complete');
  assert.equal(compact.frame.content.thinking.chunks, undefined);
});

test('compactRuntimeEventForSSE leaves ordinary runtime events untouched', () => {
  let event = { type: 'frame.added', frame: { id: 'frame_3', type: 'UserMessage', content: { text: 'hi' } } };
  assert.equal(compactRuntimeEventForSSE(event), event);
  let heartbeat = { type: 'heartbeat', ok: true };
  assert.equal(compactRuntimeEventForSSE(heartbeat), heartbeat);
});
