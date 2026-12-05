'use strict';

// Spec 11 (plan §12): ONE Question component. The Inbox row wraps a real
// <kikx-question-frame> (the same element the thread renders), the orphaned
// second builder `renderQuestionCard` is gone, and nothing under src/ may
// bring it back. Written RED against the orphan's existence, GREEN once the
// retirement lands — and the src walk keeps it that way.

import assert from 'node:assert/strict';
import test from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { register } from 'node:module';

import { installDom } from './support/mini-dom.mjs';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);

installDom();

const REPO_SRC = new URL('../../src/', import.meta.url);

function mjsFilesUnder(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory())
      out.push(...mjsFilesUnder(full));
    else if (entry.name.endsWith('.mjs'))
      out.push(full);
  }
  return out;
}

test('the orphaned second card builder is gone from the card module', async () => {
  const cardModule = await import('../../src/client/components/kikx-question-card.mjs');
  assert.equal(cardModule.renderQuestionCard, undefined,
    'renderQuestionCard must be deleted — the frame element is the one builder');
  // Its helpers stay (bindAnswerForm etc. are shared with the live surfaces).
  assert.equal(typeof cardModule.bindAnswerForm, 'function', 'shared helpers survive');
  assert.equal(typeof cardModule.buildDismissControl, 'function', 'shared helpers survive');
});

test('no source file references the retired builder', () => {
  const offenders = mjsFilesUnder(REPO_SRC.pathname)
    .filter((file) => readFileSync(file, 'utf8').includes('renderQuestionCard'));
  assert.deepEqual(offenders, [],
    'src/ must not resurrect the orphaned builder');
});

test('the Inbox row renders the shared <kikx-question-frame> element', async () => {
  const { renderInboxQuestionRow } =
    await import('../../src/client/components/kikx-question-frame.mjs');

  const row = renderInboxQuestionRow({ ownerDocument: document }, {
    id: 'q_guard',
    text: 'One component only?',
    status: 'open',
    askedAt: 1000,
    sessionID: 'ses_1',
    agentID: 'agent-1',
  });

  assert.ok(row, 'row rendered');
  const frames = row.querySelectorAll('kikx-question-frame');
  assert.equal(frames.length, 1, 'exactly one shared component per Inbox row');
});
