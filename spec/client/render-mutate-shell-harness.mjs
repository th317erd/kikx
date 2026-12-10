'use strict';

// Full-render harness for renderAppShell (batch 6 recipe, discovered
// 2026-12-09 — see HANDOFF). Mounts on document.body (mini-dom has no
// documentElement), forces the shell path, binds every real builder, and
// imports the custom-element modules whose .update() the builders call.

export async function makeShellHarness({ frames = [], questions = [] } = {}) {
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
  const { pushThread, createNavigationStack } = await import('../../src/client/state/navigation-stack.mjs');

  kikxState.authToken = 'test-token';
  kikxState.selectedSessionID = 's1';
  // Enter the session thread so the window renders thread + composer + list.
  kikxState.navigationStack = pushThread(createNavigationStack(), 's1');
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
  const app = {
    _state: kikxState,
    _deepLinkReady: true,
    _disconnectFrameListObserver() {},
    _cleanupReactiveBindings() {},
    _afterRender() {},
    _requestRender() {},
    _frameFilterPopupOpen: false,
    _overflowPopupOpen: false,
    childNodes: [],
    querySelector: (s) => mount.querySelector(s),
    querySelectorAll: (s) => mount.querySelectorAll(s),
    appendChild(c) { mount.appendChild(c); this.childNodes.push(c); return c; },
  };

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
    // Flush ReactiveState bindState effects (class/text bindings land async
    // in this harness), so selectors see final attributes.
    await new Promise((resolve) => setTimeout(resolve, 30));
    return true;
  };

  return { app, kikxState, sb, mount, render, query: (s) => mount.querySelector(s) };
}
