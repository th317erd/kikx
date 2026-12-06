'use strict';

// The scope module has its own spec; this one proves the WIRING.
//
// A helper that nothing calls is not a fix. The unit spec can pass while the app
// still shows an empty child session, because the bug lives in the gap between
// "navigate to this session" and "load its frames". These tests drive the real
// exported navigation functions with a fake app and assert two things the user
// can actually observe:
//
//   1. the state handed to the frame loader carries the DESTINATION's filter,
//   2. the session being left kept its own filter in storage.
//
// The fake `_loadFrames` deliberately records `state.frameFilters` at call time,
// because that is the exact seam the bug travelled through: the request is built
// from live state, so anything that swaps the filter after the call is too late.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

// kikx-navigation reaches src/client/lib/aeor-ui.mjs, which imports the
// browser-only `/vendor/aeor-web-components/*` paths. This redirects those to
// local stand-ins, the same way every other spec that touches a client
// component does. It must be registered before the dynamic import below.
register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);

import {
  SESSION_VIEW_SCOPE_PREFIX,
  readSessionViewScope,
} from '../../src/client/state/session-view-filters.mjs';
import { CATEGORY_KEYS, defaultFrameFilters, everyFilterOn, onlyFilter } from '../../src/client/lib/frame-filters.mjs';

// Install a localStorage before the navigation module is imported, since the
// scope store resolves `globalThis.localStorage` lazily but the app may not.
function installStorage() {
  let map = new Map();
  globalThis.localStorage = {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
    key: (index) => [ ...map.keys() ][index] ?? null,
    get length() { return map.size; },
  };
  return { map };
}

installStorage();

const { applyInboxPresetToApp, syncViewScopeForSelection } =
  await import('../../src/client/components/kikx-navigation.mjs');

// P0 owner report (2026-12-06): sidebar Inbox → back to the session left the
// INBOX filters selected — the return-leg capture saw the preset as the
// session's "live" state and clobbered its blob. Owner ruling: EVERY session
// keeps its OWN small filter-flag blob, captured BEFORE any preset mutation
// and restored on navigation — never a previous-session heuristic.
test('P0: the Inbox jump never clobbers the session blob; return restores it', () => {
  const app = makeApp('ses_x');
  app._render = () => {};
  app._loadFrames = async () => {};
  app._syncSessionShell = () => true;
  app._requestRender = () => {};
  app._putJSON = async () => ({ data: {} });

  const seed = onlyFilter(defaultFrameFilters(), 'session');
  app._state.frameFilters = { ...seed };

  // Jump: the preset applies over the live bag (and marks the inbox surface).
  applyInboxPresetToApp(app, { showToast: () => {} });
  assert.equal(app._state.filterSurface, 'inbox', 'the preset marks its surface (precondition)');

  // Return leg: capture(live) then apply — capture must SKIP while the live
  // bag belongs to the inbox surface, or the session's blob is clobbered.
  app._state.selectedSessionID = 'ses_x';
  syncViewScopeForSelection(app, 'ses_x');

  assert.deepEqual(
    (({ scope, ...flags }) => flags)(app._state.frameFilters),
    (({ scope, ...flags }) => flags)(seed),
    'the session restores ITS OWN filter-flag blob — not the Inbox preset (scope rides navigation and defaults on restore)',
  );
  assert.equal(app._state.filterSurface ?? null, null,
    'the inbox surface marker does not leak back into the session');
});

// Spec 22 wired live (§9 rule (a)): q is ONE global key — a jump clears it
// with the toast contract, and Restore re-applies the exact term.
test('22 wired: a jump clears the global q with the toast contract', () => {
  const app = makeApp('ses_dest');
  app._state.sessionSearch = 'deploy';
  const toasts = [];

  syncViewScopeForSelection(app, 'ses_origin', {
    showToast: (message, options) => toasts.push({ message, options }),
  });

  assert.equal(app._state.sessionSearch || '', '', 'q cleared at the jump');
  assert.equal(toasts.length, 1, 'exactly one toast when a live term died');
  assert.equal(toasts[0].message, 'We just cleared your search filter term.', 'pinned owner copy');
  assert.equal(toasts[0].options.actionLabel, 'Restore');

  toasts[0].options.onAction();
  assert.equal(app._state.sessionSearch, 'deploy', 'Restore re-applies the exact term');
});

test('22 wired: a jump with no live term raises no toast', () => {
  const app = makeApp('ses_dest');
  app._state.sessionSearch = '';
  const toasts = [];

  syncViewScopeForSelection(app, 'ses_origin', {
    showToast: (message) => toasts.push(message),
  });

  assert.equal(toasts.length, 0, 'nothing died, nothing announced');
  assert.equal(app._state.sessionSearch || '', '', 'and a saved destination term never rides a jump either');
});

// A fake app that records what the frame loader was told, at the moment it was
// told it. No DOM: these paths take `app.querySelector?.()` and nothing more.
function makeApp(selectedSessionID = '') {
  let app = {
    _state: {
      selectedSessionID,
      frameFilters: defaultFrameFilters(),
      sessionSearch: '',
      showDeletedSessions: false,
    },
    loadCalls: [],
    // The popup's repaint hook, and the header's clear button repaint.
    _popupRefreshes: 0,
  };
  app.querySelector = (selector) => {
    if (selector === 'kikx-frame-filter-popup')
      return { refresh: () => { app._popupRefreshes += 1; } };
    return null;
  };
  app.querySelectorAll = () => [];
  // Mirrors the real loader: snapshot the filter AT REQUEST TIME.
  app._loadFrames = (sessionID) => {
    app.loadCalls.push({ sessionID, filters: { ...app._state.frameFilters }, query: app._state.sessionSearch });
    return Promise.resolve();
  };
  return app;
}

test('the reported bug: leaving an isolated parent opens the child unfiltered', () => {
  let app = makeApp('ses_parent');

  // The parent is isolated to Child Sessions -- the state the owner reported.
  app._state.frameFilters = onlyFilter(defaultFrameFilters(), 'session');
  app._state.sessionSearch = '';

  // Navigate to the child exactly the way the app does.
  let previous = app._state.selectedSessionID;
  app._state.selectedSessionID = 'ses_child';
  syncViewScopeForSelection(app, previous);

  // What the loader would send now.
  app._loadFrames(app._state.selectedSessionID);
  let request = app.loadCalls.at(-1);

  assert.equal(request.sessionID, 'ses_child');
  assert.equal(everyFilterOn(request.filters), true,
    'the child requested every category, not "Child Sessions" -- which is empty there');
  assert.equal(request.filters.session, true, 'Child Sessions is still an available category');
});

test('the parent keeps its isolation in storage after being left', () => {
  let app = makeApp('ses_parent');
  app._state.frameFilters = onlyFilter(defaultFrameFilters(), 'session');

  let previous = app._state.selectedSessionID;
  app._state.selectedSessionID = 'ses_child';
  syncViewScopeForSelection(app, previous);

  let stored = readSessionViewScope('ses_parent');
  assert.equal(stored.filters.session, true, 'the parent\'s isolation was saved under its own id');
  for (let key of CATEGORY_KEYS)
    assert.equal(stored.filters[key], key === 'session', `${key} preserved for the parent`);
});

test('returning to the parent restores its isolation from storage', () => {
  let app = makeApp('ses_parent');
  app._state.frameFilters = onlyFilter(defaultFrameFilters(), 'session');
  app._state.sessionSearch = 'needle';

  // parent -> child
  let previous = app._state.selectedSessionID;
  app._state.selectedSessionID = 'ses_child';
  syncViewScopeForSelection(app, previous);
  assert.equal(everyFilterOn(app._state.frameFilters), true);

  // child -> parent
  previous = app._state.selectedSessionID;
  app._state.selectedSessionID = 'ses_parent';
  syncViewScopeForSelection(app, previous);

  assert.equal(app._state.frameFilters.session, true, 'parent isolation restored');
  // §9 (owner rule (a), signed 2026-12-05): q is ONE global text key and a
  // jump clears it with the toast contract — a query no longer rides
  // per-session storage. Isolation restores FILTERS only.
  assert.equal(app._state.sessionSearch || '', '', 'and no query survives the jump');
});

test('the signature guard is cleared, so the destination is not suppressed by the source', () => {
  let app = makeApp('ses_parent');
  // A stale signature from the previous session is the second route to the same
  // empty view: setFrameFilters would decide the window was already loaded.
  app._frameLoadSignature = 'stale-signature-from-the-parent';

  let previous = app._state.selectedSessionID;
  app._state.selectedSessionID = 'ses_child';
  syncViewScopeForSelection(app, previous);

  assert.equal(app._frameLoadSignature, null, 'no inherited signature can suppress the load');
});

test('the popup is repainted so its checkboxes match the new session', () => {
  let app = makeApp('ses_parent');
  let previous = app._state.selectedSessionID;
  app._state.selectedSessionID = 'ses_child';
  let before = app._popupRefreshes;
  syncViewScopeForSelection(app, previous);
  assert.ok(app._popupRefreshes > before, 'the eyeball popup was told to repaint');
});

test('entering the same session twice is stable, not cumulative', () => {
  let app = makeApp('ses_a');
  app._state.frameFilters = onlyFilter(defaultFrameFilters(), 'tools');

  // Re-syncing to the session already selected must not wipe or double-apply.
  syncViewScopeForSelection(app, 'ses_a');
  assert.equal(app._state.frameFilters.tools, true, 'its own filter survives a same-session sync');
});

test('the stored payload is namespaced, so it cannot collide with other app keys', () => {
  let storage = installStorage();
  let app = makeApp('ses_ns');
  app._state.frameFilters = onlyFilter(defaultFrameFilters(), 'session');

  let previous = app._state.selectedSessionID;
  app._state.selectedSessionID = 'ses_other';
  syncViewScopeForSelection(app, previous);

  assert.ok(storage.map.has(`${SESSION_VIEW_SCOPE_PREFIX}ses_ns`), 'key carries the documented prefix');
});

test('an app with no state does not throw, so early shell renders survive', () => {
  assert.doesNotThrow(() => syncViewScopeForSelection({}, 'ses_a'));
  assert.doesNotThrow(() => syncViewScopeForSelection(null, 'ses_a'));
});
