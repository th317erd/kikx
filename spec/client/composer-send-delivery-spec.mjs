'use strict';

// Owner bug 2026-12-23: a sent message reappeared in the composer at random
// (observed alongside an SSE Reconnecting and a non-JSON gateway error). The
// message POST had already committed server-side, but the client could not parse
// the response and restoreComposerDraftOnFailure put the sent text back into the
// input. The send must retry with the SAME clientMessageID so the server returns
// the committed frame instead of duplicating it or resurrecting the draft.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

import { installDom } from './support/mini-dom.mjs';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);

const { document } = installDom();
globalThis.document = document;
globalThis.localStorage = createStorage();

const { onSubmit } = await import('../../src/client/components/kikx-composer.mjs');
const { getComposerDraftController } = await import('../../src/client/components/composer-drafts.mjs');
const { readResponse } = await import('../../src/client/components/kikx-app-helpers.mjs');

function createStorage() {
  let values = new Map();
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
    clear() { values.clear(); },
  };
}

function createSendApp(postImpl, options = {}) {
  let textarea = document.createElement('textarea');
  textarea.name = 'message';
  textarea.value = options.text || 'hello';
  let calls = [];
  let app = {
    _state: {
      selectedSessionID: 'ses_1',
      draft: options.text || 'hello',
      account: { name: 'Wyatt' },
      sessionIDs: [],
      sessionDetailsByID: {},
      framesBySessionID: {},
      sessionPagingByID: {},
      status: '',
      statusKind: '',
    },
    querySelector(selector) {
      return selector === 'textarea[name="message"]' ? textarea : null;
    },
    async _postJSON(url, body) {
      calls.push({ url, body });
      return await postImpl(body, calls.length);
    },
    _deleteJSON() { return Promise.resolve({ data: { draft: null } }); },
    _render() {},
    _syncFrameThread() {},
  };
  let controller = getComposerDraftController(app, 'ses_1');
  controller.draftID = options.draftID || 'draft_1';
  controller.text = app._state.draft;
  controller.savedText = app._state.draft;
  return { app, textarea, calls, controller };
}

function successfulResult() {
  return {
    data: {
      session: { id: 'ses_1', title: 'Session 1' },
      frame: {
        id: 'user-message-client_1',
        type: 'UserMessage',
        sessionID: 'ses_1',
        authorType: 'user',
        content: { text: 'hello' },
      },
    },
  };
}

test('a retry after an ambiguous POST failure uses the same clientMessageID and does not resurrect the draft', async () => {
  globalThis.localStorage.clear();
  let { app, textarea, calls } = createSendApp(async (_body, attempt) => {
    if (attempt === 1) {
      let error = new Error('HTTP 524: unexpected non-JSON response');
      error.status = 524;
      error.nonJSON = true;
      throw error;
    }
    return successfulResult();
  });

  await onSubmit(app, { preventDefault() {} });

  assert.equal(calls.length, 2, 'an ambiguous failure retries once');
  assert.ok(calls[0].body.clientMessageID, 'first attempt carries a clientMessageID');
  assert.equal(calls[1].body.clientMessageID, calls[0].body.clientMessageID, 'retry reuses the same clientMessageID');
  assert.equal(calls[1].body.retry, true);
  assert.equal(calls[0].body.draftID, 'draft_1');
  assert.equal(textarea.value, '', 'the delivered message must not be restored into the composer');
  assert.equal(app._state.draft, '');
  assert.equal(app._state.status, 'Message committed');
  assert.equal(app._state.statusKind, 'ready');
  assert.equal(globalThis.localStorage.getItem('kikx.composerDraft.ses_1'), null);
  assert.match(globalThis.localStorage.getItem('kikx.composerSentDraft.ses_1') || '', /"text":"hello"/);
});

test('a definitive 400 failure is not retried and restores the text for correction', async () => {
  globalThis.localStorage.clear();
  let { app, textarea, calls } = createSendApp(async () => {
    let error = new Error('text is required');
    error.status = 400;
    throw error;
  });

  await onSubmit(app, { preventDefault() {} });

  assert.equal(calls.length, 1, 'a definitive client error must not retry');
  assert.equal(textarea.value, 'hello', 'a genuinely failed send restores the text');
  assert.equal(app._state.draft, 'hello');
  assert.equal(app._state.status, 'text is required');
  assert.equal(app._state.statusKind, 'error');
});

test('when both attempts fail on transport errors the text is restored with an error status', async () => {
  globalThis.localStorage.clear();
  let { app, textarea, calls } = createSendApp(async () => {
    throw new Error('NetworkError when attempting to fetch resource.');
  });

  await onSubmit(app, { preventDefault() {} });

  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.retry, true);
  assert.equal(calls[1].body.clientMessageID, calls[0].body.clientMessageID);
  assert.equal(textarea.value, 'hello');
  assert.equal(app._state.draft, 'hello');
  assert.match(app._state.status, /NetworkError/);
});

test('readResponse turns a non-JSON gateway page into a typed error instead of a bare SyntaxError', async () => {
  let response = {
    ok: false,
    status: 524,
    async text() { return '<!DOCTYPE html><html>timeout</html>'; },
  };
  await assert.rejects(
    () => readResponse(response),
    (error) => error.status === 524 && error.nonJSON === true && /unexpected non-JSON response/.test(error.message),
  );
});
