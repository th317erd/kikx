'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

import { installDom } from './support/mini-dom.mjs';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);

const { document } = installDom();

const { KikxCompactionFrame } = await import('../../src/client/components/kikx-compaction-frame.mjs');

function renderFrame(content, compaction = {}) {
  let node = document.createElement('kikx-compaction-frame');
  node.updateFrame({
    id: 'cmp_1',
    sessionID: 'ses_1',
    type: 'CompactionFrame',
    content: { status: 'complete', frameCount: 1, summary: 'summary text', ...content },
    compaction: { status: 'complete', instructions: content.instructions ?? null, ...compaction },
  });
  return node;
}

test('compaction card renders the persisted guide in its details', () => {
  let node = renderFrame({ instructions: 'Please STRIP all information related to X' });
  let text = node.textContent || '';
  assert.match(text, /Guide/);
  assert.match(text, /Please STRIP all information related to X/);
});

test('compaction card omits the guide block when no guide was supplied', () => {
  let node = renderFrame({ instructions: null });
  let text = node.textContent || '';
  assert.doesNotMatch(text, /Guide/);
});
