'use strict';

// S8b-4 (filter-system §1 + spec 12): the app-layer mapping of the Update
// card's `kikx-update-action` intent. BOTH intents acknowledge (spec 21) by
// POSTing the frame's ORIGIN session (never the currently-selected one — at
// scope=all there may be none), and Respond additionally runs the
// quoted-message feature with the same origin override.

import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { register } from 'node:module';

import { installDom } from './support/mini-dom.mjs';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);

const { document } = installDom();
globalThis.document = document;
globalThis.localStorage = createStorage();

const { applyUpdateAction } = await import('../../src/client/components/kikx-composer.mjs');
const { getComposerDraftController } = await import('../../src/client/components/composer-drafts.mjs');

function createStorage() {
  let values = new Map();
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
    clear() { values.clear(); },
  };
}

const createdApps = [];

after(() => {
  for (const app of createdApps) {
    const timers = app._readDeadlineTimers;
    if (!(timers instanceof Map))
      continue;
    for (const timer of timers.values())
      clearTimeout(timer);
    timers.clear();
  }
});

function createApp() {
  let textarea = document.createElement('textarea');
  textarea.name = 'message';
  textarea.value = '';
  textarea.selectionStart = 0;
  textarea.selectionEnd = 0;
  textarea.setSelectionRange = (start, end = start) => {
    textarea.selectionStart = start;
    textarea.selectionEnd = end;
  };
  textarea.focus = () => {};

  let posts = [];
  let app = {
    // scope=all: NO current session — every id must come from the frame.
    _state: { selectedSessionID: null, draft: '' },
    _posts: posts,
    async _postJSON(url, body) {
      posts.push({ url, body });
      return { data: { acknowledged: true } };
    },
    querySelector(selector) {
      return selector === 'textarea[name="message"]' ? textarea : null;
    },
    async _putJSON() {
      return { data: {} };
    },
  };
  let controller = getComposerDraftController(app, 'ses_origin');
  controller.text = '';
  controller.savedText = '';
  createdApps.push(app);
  return { app, textarea };
}

test('Acknowled acknowledges the ORIGIN session, never the selected one', async () => {
  const { app, textarea } = createApp();

  const handled = await applyUpdateAction(app, {
    frameID: 'f_up', sessionID: 'ses_origin', intent: 'read', text: '',
  });

  assert.equal(handled, true);
  assert.equal(app._posts.length, 1, 'exactly one POST');
  assert.equal(app._posts[0].url,
    '/api/v1/sessions/ses_origin/frames/f_up/read',
    'the URL carries the frame origin (spec 12) and the Slice B /read route');
  assert.equal(textarea.value, '', 'acknowledge never touches the composer');
});

test('the read intent acknowledges the ORIGIN session and never touches the composer', async () => {
  // Owner redesign 2026-12-06: Dismiss = mark read only — there is no
  // respond-from-card path anymore (the Reply Quick-Action owns replying).
  const { app, textarea } = createApp();

  const handled = await applyUpdateAction(app, {
    frameID: 'f_up', sessionID: 'ses_origin', intent: 'read',
  });

  assert.equal(handled, true);
  assert.equal(app._posts.length, 1, 'exactly one POST');
  assert.equal(app._posts[0].url,
    '/api/v1/sessions/ses_origin/frames/f_up/read',
    'the read intent uses the Slice B /read route too');
  assert.equal(textarea.value, '', 'a read never writes into the composer');
});

test('missing ids are refused without a POST', async () => {
  const { app } = createApp();

  assert.equal(await applyUpdateAction(app, { sessionID: 'ses_origin', intent: 'read' }), false);
  assert.equal(await applyUpdateAction(app, { frameID: 'f_up', intent: 'acknowledge' }), false);
  assert.equal(app._posts.length, 0, 'nothing posted');
});

test('Slice C: a successful read schedules ONE delayed refresh at the viewing deadline — never at click time (owner rule 7)', async () => {
  const { app } = createApp();
  const refreshed = [];
  app._refreshInboxFeed = (frameID) => refreshed.push(frameID);

  await applyUpdateAction(app, {
    frameID: 'f_up', sessionID: 'ses_origin', intent: 'read',
  }, { readDeadlineMs: 20 });

  assert.deepEqual(refreshed, [],
    'nothing refetches synchronously — the owner forbids an immediate filtered-refetch on click');

  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.deepEqual(refreshed, [ 'f_up' ],
    'the frame leaves the filtered view only when its deadline runs out');

  // A re-read re-arms ONE timer for that frame — never a pile-up.
  await applyUpdateAction(app, {
    frameID: 'f_up', sessionID: 'ses_origin', intent: 'read',
  }, { readDeadlineMs: 20 });
  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.deepEqual(refreshed, [ 'f_up', 'f_up' ],
    'a second read schedules exactly one more refresh (old timer replaced)');
});

test('a FAILED read schedules no deadline refresh at all', async () => {
  const { app } = createApp();
  app._postJSON = async () => { throw new Error('offline'); };
  const refreshed = [];
  app._refreshInboxFeed = (frameID) => refreshed.push(frameID);

  await applyUpdateAction(app, {
    frameID: 'f_up', sessionID: 'ses_origin', intent: 'read',
  }, { readDeadlineMs: 20 });

  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.deepEqual(refreshed, [], 'no stamp means no read deadline to schedule');
});
