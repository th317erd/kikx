'use strict';

// Full-render harness for renderAppShell (batch 6 recipe, discovered
// 2026-12-09 — see HANDOFF). Mounts on document.body (mini-dom has no
// documentElement), forces the shell path, binds every real builder, and
// imports the custom-element modules whose .update() the builders call.

export async function makeShellHarness({ frames = [], questions = [], view = null } = {}) {
  if (typeof globalThis.document.addEventListener !== 'function') {
    globalThis.document.addEventListener = () => {};
    globalThis.document.removeEventListener = () => {};
  }

  const base = 'file:///home/wyatt/Projects/kikx-workspace/kikx/src/client/components/';
  for (const m of ['kikx-session-grid', 'kikx-chat-view', 'kikx-frame-item',
    'kikx-frame-filter-popup', 'kikx-participants-popup', 'kikx-thinking-rack',
    'kikx-composer', 'kikx-question-frame']) {
    try { await import(base + m + '.mjs'); } catch { /* some need DOM order */ }
  }

  const { kikxState } = await import('../../src/client/state/kikx-state.mjs');
  const sb = await import('../../src/client/components/kikx-shell-builders.mjs');
  const frameScroll = await import('../../src/client/components/kikx-frame-scroll.mjs');
  const navigation = await import('../../src/client/components/kikx-navigation.mjs');
  const { pushThread, createNavigationStack, pushSystemSettings } = await import('../../src/client/state/navigation-stack.mjs');

  kikxState.authToken = 'test-token';
  kikxState.selectedSessionID = 's1';
  // Enter the session thread so the window renders thread + composer + list.
  // `view: 'settings'` pushes the System Settings surface on top instead.
  kikxState.navigationStack = view === 'settings'
    ? pushSystemSettings(pushThread(createNavigationStack(), 's1'))
    : pushThread(createNavigationStack(), 's1');
  // Frame component descriptors come from the SERVER bootstrap; seed the one
  // batch 6 needs so Question resolves to its real component (registry reads
  // state.clientFrameComponentsByType). No moduleURL load is needed — the
  // element module is imported above.
  kikxState.clientFrameComponentsByType = {
    ...(kikxState.clientFrameComponentsByType || {}),
    Question: { kind: 'frame-component', tagName: 'kikx-question-frame', moduleURL: '/src/client/components/kikx-question-frame.mjs' },
  };
  kikxState.sessions = [{ id: 's1', title: 'Harness session', participantAgentIDs: [], deletedAt: null }];
  kikxState.framesBySessionID = { s1: frames };
  kikxState.questionsState = { questions, counts: { open: questions.filter((q) => q.status === 'open').length }, loaded: true };

  const mount = globalThis.document.body;
  // Fresh page per harness: a prior harness' shell/error-surface siblings must
  // not leak into THIS app's chain captures (the real app boots once).
  for (const child of Array.from(mount.childNodes)) child.remove();
  // The thread reconciler stores its built section on the app; a page reset
  // must drop it with the DOM (cross-harness leakage otherwise).
  delete mount._threadSectionStore;
  // Browser parity for the chat view's shared path (kikx-chat-view
  // _canUseShared needs ResizeObserver + the aeor-scrollview definition;
  // without both, every paint took the teardown rebuild and the batch-6
  // identity contracts could never pass): no-op observers + rAF + the REAL
  // vendored component (same root the server serves /vendor/ from — the
  // spec/ui/scrollview-testbed copy is a reduced stand-in without
  // scrollToPage and would fail loudly here).
  if (typeof globalThis.ResizeObserver !== 'function') {
    globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  }
  if (typeof globalThis.requestAnimationFrame !== 'function') {
    globalThis.requestAnimationFrame = (callback) => setTimeout(callback, 0);
    globalThis.cancelAnimationFrame = (handle) => clearTimeout(handle);
  }
  const vendorRoot = process.env.AEOR_WEB_COMPONENTS_DIR_PATH || '/home/wyatt/Projects/aeor-web-components';
  try {
    await import(`file://${vendorRoot}/components/aeor-scrollview.js`);
  } catch (error) {
    // Loud, never silently green: without the real component the shared path
    // stays off and the batch-6 identity contracts below fail.
    console.error(`[shell-harness] aeor-scrollview unavailable at ${vendorRoot}: ${error.message}`);
  }
  // app MUST be the mount NODE itself, not a facade: transplantShellSkeleton's
  // gate is `prevShell.parentNode !== app` (§9.3.13) — a plain-object facade
  // made that check fail forever, so EVERY render took the no-transplant
  // fallback and stacked a fresh shell (the vacuous-identity trap found in
  // batch 9). The node carries the app's state/methods like the real
  // kikx-app custom element does.
  const app = mount;
  app._state = kikxState;
  app._deepLinkReady = true;
  app._disconnectFrameListObserver = () => {};
  app._cleanupReactiveBindings = () => {};
  // THE restore path, wired for real: renderAppShell captures pre-paint user
  // state via _captureRenderSnapshot and hands it back via _afterRender
  // (kikx-frame-scroll). Stubbing these — as the original recipe did —
  // silently disabled value/focus/scroll restoration and made every
  // state-preservation test red for the wrong reason (batch-9, 2026-12-10).
  app._captureRenderSnapshot = () => frameScroll.captureRenderSnapshot(app);
  app._afterRender = (snapshot) => frameScroll.afterRender(app, snapshot);
  // The topbar search input's real handler (kikx-app wires
  // `onSessionSearchInput(this, value)`); missing here, dispatching `input`
  // threw mid-type and no state was ever written (batch-9, 2026-12-10).
  app._onSessionSearchInput = (value) => navigation.onSessionSearchInput(app, value);
  app._requestRender = () => {};
  // Navigation's applyWindowQuery and friends call app._render() on a later
  // tick; without it the search-input test died with "app._render is not a
  // function" AFTER it passed (async activity, batch-9, 2026-12-10).
  app._render = () => {};
  app._frameFilterPopupOpen = false;
  app._overflowPopupOpen = false;

  for (const suffix of ['AuthShell', 'StatusBar', 'RunnerShell', 'SessionGrid', 'WorkspaceGrid',
    'Breadcrumb', 'BreadcrumbCrumb', 'EditableTitle', 'Window', 'ThreadSection',
    'FrameFilterPopup', 'ParticipantsPopup', 'SessionSearch']) {
    const fn = sb['build' + suffix];
    if (typeof fn === 'function') app['_build' + suffix] = (...args) => fn(app, ...args);
  }

  const render = async () => {
    for (let i = 0; i < 12; i++) {
      try { sb.renderAppShell(app); break; }
      catch (e) {
        const m = /app\.(\w+) is not a function/.exec(e.message);
        if (m) {
          app[m[1]] = m[1] === '_captureRenderSnapshot' ? () => ({}) : () => null;
          continue;
        }
        throw e;
      }
    }
    // Emulate the real replace: renderAppShell's no-transplant fallback does
    // `$(app).empty(); app.appendChild(tree)`, but the AEOR `$` engine's
    // empty() is a no-op on this fake app in mini-dom — so every render used
    // to STACK a fresh DIV.kikx-shell and queries bound the stale FIRST one,
    // making identity/value assertions vacuously green (discovered batch 9,
    // 2026-12-10; clean-HEAD harness reproduced it). Keep only the NEWEST
    // shell, exactly as an emptied app would end up; error-surface siblings
    // are left (they are mount-time chrome, not the shell).
    const shells = Array.from(mount.childNodes).filter(
      (n) => n.nodeType === 1 && String(n.className || '').includes('kikx-shell'));
    for (const stale of shells.slice(0, -1)) stale.remove();
    // Flush ReactiveState bindState effects (class/text bindings land async
    // in this harness), so selectors see final attributes.
    await new Promise((resolve) => setTimeout(resolve, 30));
    return true;
  };

  return { app, kikxState, sb, mount, render, query: (s) => mount.querySelector(s) };
}
