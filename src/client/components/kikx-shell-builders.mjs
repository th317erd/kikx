'use strict';

import { elements, $ } from '../lib/aeor-ui.mjs';
import { createIcon } from '../lib/icons.mjs';
// The status bar lives in its own module since the 800-line hard-cap split
// (2026-11-07). Re-exported here so kikx-app and the specs import unchanged.
export { buildStatusBar } from './kikx-statusbar.mjs';
import { stateHasFilters } from '../lib/frame-filters.mjs';
import { buildScrollLockFloatingButton } from './kikx-scroll-lock.mjs';
import { createKikxPageContext } from './kikx-page-context.mjs';
import { activateComposerDraftSession } from './composer-drafts.mjs';
import { installComposerValueCapture } from './composer-value-capture.mjs';
import './kikx-composer-history.mjs';
import './kikx-emoji-picker.mjs';
import './kikx-participants-popup.mjs';
import './kikx-frame-filter-popup.mjs';
import { guardClientOperation } from '../lib/error-boundary.mjs';
import { createErrorSurfaceElement } from './kikx-error-surface.mjs';
import { reattachAnswerNotice } from './answer-notice.mjs';
import './kikx-thinking-rack.mjs';
import {
  getCurrentEntry,
  getDeletedSessions,
  getScopeNoun,
  getSelectedFrames,
  getSessionPreviews,
  getSessions,
  getVisibleSessions,
} from '../state/kikx-state.mjs';
import { hasAnyFrames, threadRenderFrames } from '../state/thinking-state.mjs';
import {
  participantFilterAllowsFrame,
  participantFiltersForSession,
} from '../../shared/participant-frame-filters.mjs';
import { childSessions } from './chat-view-model.mjs';
import { hasSessionDeepLink } from './kikx-app-helpers.mjs';
import { countRebuild } from './render-stats.mjs';
// Unified top toolbar (owner spec pts 1-4). This is the only top bar: it has no
// enable flag and no legacy sibling, so there is nothing to switch at runtime.
import { buildUnifiedTopbar } from './kikx-topbar.mjs';
import {
  SESSION_NAME_INPUT_NAME,
  commitSessionNameOnFocusout,
  syncSessionNameEdit,
} from './kikx-navigation.mjs';
// Owner point 2: User / Account / Agents / Teams / Sign out as sidebar session objects.
// Shell Views P2: the shell no longer builds sidebar clusters or rows —
// those imports left with the old path (the container owns them now).
import { resolveViewSurface } from './client-view-surfaces.mjs';
import { buildProjectsContainer, resolveViewContainer } from './kikx-view-containers.mjs';
import { STATUSBAR_STAT_LABELS, buildStatusBarStats } from '../state/statusbar-stats.mjs';
import { closeSidebarMenu } from './sidebar-menu.mjs';

const { div, main, nav, section, header, h2, p, span, button, form, input, label, textarea } = elements;
const aeorInput = elements['aeor-input'];

// S1: the app render entry point. A throwing shell builder must never wedge the
// app, so the whole build runs inside the error boundary; on failure the
// previous children are put back so the UI is not left blank.
import { captureShellChain, captureTreeChain, transplantShellSkeleton } from './shell-skeleton.mjs';

export function renderAppShell(app) {
  countRebuild('shell', {
    reason: app._renderReason || 'unspecified',
    scope: app._state.selectedSessionID || null,
    structural: true,
  });

  // Owner item 2b (2026-10-27): an inline rename must not survive a context
  // change. This runs FIRST, before any builder, so the paint about to happen is
  // already correct -- a sweep after the topbar was built would leave one stale
  // frame showing the input. The navigation state subscription in
  // kikx-navigation.mjs covers every path that goes through the navigate*
  // helpers; this also covers a stack written directly by a view builder.
  syncSessionNameEdit(app);
  let renderSnapshot = app._captureRenderSnapshot();
  if (!app._frameWindowStartFrameID && renderSnapshot.preserveWindowStartFrameID) {
    app._frameWindowStartFrameID = renderSnapshot.preserveWindowStartFrameID;
    // Marked: this refeed exists for FRESH mounts (a rebuild must not lose a
    // mid-list reader's window). The thread reconciler's reused view keeps its
    // own anchor through syncFrames — forwarding this as a forced window jump
    // overrode the clear's bottom pin and stranded the view at f4320
    // (search-clear-performance, 2026-12-10). The gate skips marked flags;
    // explicit jumps (deep-link/scrub) are never marked.
    app._frameWindowStartFrameIDPreserved = true;
  }
  let previousChildren = Array.from(app.childNodes);

  // If the app currently has no error surface (the very first render, or a
  // previous render that left none), mount a standalone one OUTSIDE the shell
  // before building. A throwing builder must not leave a blank, silent app; on
  // success the shell's own surface supersedes it.
  if (!app.querySelector('kikx-error-surface'))
    app.appendChild(createErrorSurfaceElement());

  let rendered = guardClientOperation('kikx-app.render', () => {
    let shellChildren = [
      // Bar merge (owner pt 1): ONE header. It replaces the former `kikx-topbar`
      // above the work area and the per-level `kikx-window__header` inside it, so
      // there is exactly one toolbar in the tree. There is no enable flag: the
      // merged bar IS the bar. Rollback is a git checkout of e7b1739, not a switch.
      buildUnifiedTopbar(app),
      app._state.authToken
        ? (hasSessionDeepLink() && app._deepLinkReady !== true
          ? buildStartupLoading(app)
          : app._buildRunnerShell())
        : app._buildAuthShell(),
    ];

    if (app._state.authToken) {
      shellChildren.push(app._buildStatusBar());
      // The mobile menu's dimming backdrop (mobile.css paints it only while
      // `kikx-shell--menu-open` is on the shell root). A sibling of the bar and
      // work area, not a child of either, so it dims the whole shell and taps
      // anywhere outside the drawer close the menu.
      shellChildren.push(buildSidebarMenuScrim(app));
    }

    if (app._state.editingSessionID)
      shellChildren.push(app._buildSessionEditor());

    if (app._state.accountEditorOpen)
      shellChildren.push(app._buildAccountEditor());

    // The mount point for 'settings-panel' descriptors. Mounted the same way the
    // Account editor is, so it is part of the shell's own tree and a plugin panel
    // inside it inherits the dialog's layout rather than needing its own chrome.
    if (app._state.settingsOpen)
      shellChildren.push(app._buildSettingsDialog());

    shellChildren.push(createErrorSurfaceElement());

    // The open/closed class is BOUND, not written here: a menu flip repaints
    // through the state subscription without a broad shell rebuild, and a
    // rebuild re-applies the class from state instead of losing it.
    let tree = div.class
      .bindState(
        (state) => state.sidebarMenuOpen === true ? 'kikx-shell kikx-shell--menu-open' : 'kikx-shell',
        [ 'sidebarMenuOpen' ],
      )
      .context(app)(shellChildren).build(document);

    // Only touch the live DOM once the whole new shell built successfully; a
    // throwing builder must leave the previous DOM and its bindings untouched.
    //
    // Fork A / §9.3.13 (DOM identity gate): instead of emptying the app and
    // appending a fresh tree — which replaced the shell root and sidebar on
    // every paint — GRAFT the preserved chain (root/main/sidebar/header) into
    // the new tree and move this paint's fresh leaves into it. Leaves stay
    // fresh on purpose: static onClick closures capture builder-time values,
    // and only a rebuild keeps them current. Any structural mismatch (auth
    // screen, first render) falls back to the historical path untouched.
    app._disconnectFrameListObserver();
    let transplanted = transplantShellSkeleton({
      app,
      tree,
      previous: captureShellChain(app),
      next: captureTreeChain(tree),
      // Discarded leaves get the same teardown the old global cleanup gave
      // them; the preserved chain's bindings (the root's bound menu class)
      // stay subscribed.
      onDiscard: (node) => app._cleanupReactiveBindings(node),
    });
    if (!transplanted) {
      app._cleanupReactiveBindings();
      $(app).empty();
      app.appendChild(tree);
    } else {
      // A standalone error surface mounted when the shell had none is
      // superseded now that the shell carries its own again.
      let shellNode = captureShellChain(app).shell;
      for (const child of Array.from((app && app.childNodes) || [])) {
        if (child.nodeType === 1 && child !== shellNode && child.localName === 'kikx-error-surface')
          child.remove();
      }
    }

    // The answer notice is mounted beside the app rather than inside it, but a
    // view swap can replace the parent too; re-attach from the live node so a
    // confirmation on screen when the send resolved is not silently dropped.
    reattachAnswerNotice(app);
    let composerInput = app.querySelector?.('textarea[name="message"]');
    if (composerInput)
      installComposerValueCapture(composerInput);
    app._afterRender(renderSnapshot);
    activateComposerDraftSession(app, app._state.selectedSessionID).catch((error) => {
      app._state.status = error.message;
      app._state.statusKind = 'error';
    });
    return true;
  }, { sessionID: app._state.selectedSessionID });

  if (!rendered) {
    if (app.childNodes.length === 0) {
      for (let child of previousChildren)
        app.appendChild(child);
    }

    // First-render (or post-teardown) failure: nothing survived to show the
    // error, so mount a standalone surface now.
    if (!app.querySelector('kikx-error-surface'))
      app.appendChild(createErrorSurfaceElement());
  }
}

// The mobile menu's dimming backdrop: a fixed sheet over the whole shell that
// only paints while `kikx-shell--menu-open` is on the shell root (mobile.css).
// Tapping anywhere outside the drawer closes the menu -- the standard popout
// escape hatch alongside Escape and the hamburger itself. aria-hidden: it
// carries no content; the hamburger (aria-expanded) and Escape are the
// accessible paths.
export function buildSidebarMenuScrim(app) {
  return div
    .class('kikx-sessions-scrim')
    .ariaHidden('true')
    .onClick(() => closeSidebarMenu(app))();
}

export function buildStartupLoading(app = null) {
  let panel = section.class('kikx-startup-loading__panel').role('status').ariaLive('polite')(
    div.class('kikx-startup-loading__spinner').ariaHidden('true')(),
    h2('Loading session'),
    p('Restoring messages and scroll position…'),
    div.class('kikx-startup-loading__track').ariaHidden('true')(
      span.class('kikx-startup-loading__fill')(),
    ),
  );
  if (!app)
    return main.class('kikx-startup-loading').ariaBusy('true')(panel);

  // TD2 (2026-12-27 dogfood perf): keep the Projects rail/tabs mounted while
  // the deep-linked session restores, so the user is not looking at a shell
  // with no controls for the whole load window.
  let entry = getCurrentEntry(app._state);
  let viewName = entry?.view || null;
  return main.class('kikx-main')(
    buildProjectsContainer(app, { entry, viewName }),
    div.class('kikx-view-container__surface kikx-startup-loading').ariaBusy('true')(panel),
  );
}

export function buildAuthShell(app) {
  return main.class('kikx-auth-main')(
    section.class('kikx-auth-panel')(
      h2('Sign in'),
      p('Enter your email and Kikx will send you a sign-in link.'),
      div.class.bindState((state) => `kikx-auth-status kikx-auth-status--${state.authStatusKind}`, ['authStatusKind'])(
        span.textContent.bindState((state) => state.authStatus, ['authStatus'])(),
      ),
      form.class('kikx-auth-form').onSubmit(app._onMagicLinkSubmit)(
        label('Email'),
        aeorInput
          .type('email')
          .name('email')
          .placeholder('you@example.com')
          .value.bindState((state) => state.authEmail, ['authEmail'])
          .onInput(app._syncAuthEmail)(),
        button.type('submit').class('kikx-send-button')('Send link'),
      ),
    ),
  );
}

export function buildBreadcrumb(app) {
  let stack = app._state.navigationStack || [];
  let crumbs = [];

  crumbs.push({
    label: 'Projects',
    depth: 1,
    active: stack.length === 1,
  });

  for (let index = 1; index < stack.length; index++) {
    let entry = stack[index];
    let session = getSessions(app._state).find((candidate) => candidate.id === entry.sessionID);
    let label = session?.title || (entry.sessionID ? String(entry.sessionID).slice(0, 8) : 'Session');
    crumbs.push({
      label,
      sessionTitle: session?.title || '',
      sessionID: entry.sessionID,
      depth: index + 1,
      active: index === stack.length - 1,
    });
  }

  return nav.class('kikx-breadcrumb').ariaLabel('Session navigation')(
    crumbs.flatMap((crumb, index) => {
      let nodes = [];
      if (index > 0)
        nodes.push(span.class('kikx-breadcrumb__sep')('›'));
      nodes.push(buildBreadcrumbCrumb(app, crumb));
      return nodes;
    }),
  );
}

// The breadcrumb is a navigation control: every crumb (including the active
// one) navigates to that depth. Renaming happens on the window header title,
// which is where users expect to click.
export function buildBreadcrumbCrumb(app, crumb) {
  // Owner follow-up (2026-11-13): in Settings the breadcrumb is ONE '< Exit
  // Settings' control (section navigation lives on the sidebar); it pops the
  // mode through the app's own handler, like the removed view Back did.
  if (crumb.exitSettings)
    return button.type('button')
      .class('kikx-breadcrumb__crumb kikx-breadcrumb__exit-settings')
      .title('Exit Settings')
      .ariaLabel('Exit Settings')
      .onClick(() => app._minimizeCurrent?.())(crumb.label);

  if (crumb.active)
    return span.class('kikx-breadcrumb__crumb kikx-breadcrumb__crumb--active')(crumb.label);

  return button.type('button').class('kikx-breadcrumb__crumb').onClick(() => app._navigateToDepth(crumb.depth))(crumb.label);
}

// Editable window title: click the session name to rename it in place. This is
// the prominent title; the breadcrumb stays purely navigational.
export function buildEditableTitle(app, title, sessionID) {
  if (!sessionID)
    return h2(title);

  if (app._state.editingSessionNameID === sessionID) {
    // A native input: aeor-input does not re-dispatch keydown/focusout, which
    // this inline editor needs for Enter/Escape and click-away commit.
    return input
      .type('text')
      .class('kikx-window__title-input')
      .name(SESSION_NAME_INPUT_NAME)
      .value(app._state.editingSessionNameValue || '')
      .onInput((event) => { app._state.editingSessionNameValue = event.target.value; })
      .onKeydown((event) => app._onSessionNameKeydown(event, sessionID))
      .onFocusout((event) => commitSessionNameOnFocusout(app, event, sessionID))();
  }

  return button
    .type('button')
    .class('kikx-window__title kikx-window__title--editable')
    .title('Rename session')
    .onClick(() => app._beginSessionNameEdit(sessionID, title))(title);
}

export function buildRunnerShell(app) {
  let entry = getCurrentEntry(app._state);

  // Shell Views P2: the sidebar scope seam moved WITH the rail —
  // buildProjectsContainer computes the predicate and feeds both the rail
  // tabs and the footer cluster. Pinned in spec/client/sidebar-shell-scope-
  // spec.mjs, which drives this shell through the container.
  // A view entry displaces the work area; the stack decides which one is on top
  // (plan §6: Inbox). Activities was removed at the owner's request
  // (2026-10-28): its counts now live in the status bar.
  // `entry.view` can still be a stale 'activities' from an old bookmark; the
  // parser drops it (`navigation-stack.mjs:204`, VIEW_NAMES), so this falls
  // through to a normal window rather than a blank surface.
  let viewName = entry.view || null;

  // Shell Views P1 (plan docs/plans/shell-views-campaign.md): a View
  // CONTAINER replaces sidebar + surface as ONE unit — table lookup, never a
  // branch on the view name (the P7 grep gate scans raw source, comments
  // included). null falls through to the Projects CONTAINER (P2).
  const container = resolveViewContainer(viewName, app);
  if (container)
    return [ main.class('kikx-main')( container ) ];

  // Shell Views P2: the everyday shell IS the Projects container (rail +
  // chrome rows) with the work-area surface as its own marked grid cell. The
  // marker class places the surface — col 2, spanning the rail's chrome rows
  // — WITHOUT wrapping it, so every existing direct-child rule keeps matching.
  // Dispatch stays a lookup (resolveViewSurface): core table first, plugin
  // descriptors second, null falls to the session window — no name chain.
  let surface = resolveViewSurface(viewName, app._state, app) || buildWindow(app, entry);
  // Finalize BEFORE marking: core/window builders are DSL callables whose
  // property access returns MORE builders — `surface.nodeType` is a function
  // on them, so truthiness guards pass while nothing gets built or marked.
  // An unmarked surface then auto-placed into grid row 1: the owner's
  // annotated "3em rail + huge bottom gap" regression (2026-11-14). Only a
  // real ELEMENT (numeric nodeType) gets the marker; plugin surfaces arrive
  // as elements already.
  if (surface && typeof surface.build === 'function' && typeof surface.nodeType !== 'number')
    surface = surface.build(document);
  if (surface && surface.nodeType === 1 && typeof surface.setAttribute === 'function') {
    surface.setAttribute('class',
      `${surface.getAttribute('class') || ''} kikx-view-container__surface`.trim());
  }

  return [
    main.class('kikx-main')(
      buildProjectsContainer(app, { entry, viewName }),
      surface,
    ),
  ];
}

// The work area. The root renders the project grid; an entered session renders
// its own thread. Child sessions are not rendered as an inline row in the thread.
export function buildWindow(app, entry) {
  let sessionID = entry.sessionID;

  if (!sessionID)
    return buildWorkspaceGrid(app);

  return buildThreadSection(app, sessionID);
}

export function scopeNoun(app) {
  return getScopeNoun(app._state);
}

export function buildFrameFilterPopup(app, sessionID) {
  let popup = document.createElement('kikx-frame-filter-popup');
  popup.configure({
    app,
    appState: app._state,
    sessionID,
  });
  return popup;
}

export function buildParticipantsPopup(app, sessionID) {
  let popup = document.createElement('kikx-participants-popup');
  popup.configure({
    app,
    appState: app._state,
    sessionID,
  });
  return popup;
}

export function buildWorkspaceGrid(app) {
  return section.class('kikx-workspace')(
    buildSessionGrid(app, null),
  );
}

export function buildSessionGrid(app, parentSessionID) {
  let grid = document.createElement('kikx-session-grid');
  // getVisibleSessions applies the title filter and (while the eye is on) the
  // soft-deleted bucket; childSessions inside the grid narrows to this level.
  let visible = getVisibleSessions(app._state);
  let deletedSessionIDs = new Set(getDeletedSessions(app._state).map((session) => session.id));
  grid.update({
    allSessions: visible,
    parentSessionID,
    previews: getSessionPreviews(app._state),
    appState: app._state,
    selectedSessionID: app._state.selectedSessionID,
    loading: app._state.previewsLoading,
    addLabel: `Add ${scopeNoun(app)}`,
    deletingSessionIDs: app._deletingSessionIDs,
    deletedSessionIDs,
  });
  grid.addEventListener('kikx-card-open', (event) => {
    if (event.detail?.sessionID)
      app._openSessionFromCard(event.detail.sessionID);
  });
  grid.addEventListener('kikx-card-add', () => app._createSession());
  grid.addEventListener('kikx-card-delete', (event) => {
    if (event.detail?.sessionID)
      app._deleteSession(event.detail.sessionID);
  });
  grid.addEventListener('kikx-card-restore', (event) => {
    if (event.detail?.sessionID)
      app._restoreSession(event.detail.sessionID);
  });
  return div.class('kikx-workspace__grid')(grid);
}

// The centered session-workspace controls: a title filter. Placed in the window
// header (decision A: the search takes the header center; the editable name
// relocates to the breadcrumb's active crumb).
//
// The floating eye that used to sit here is gone: "show deleted" moved into the
// frame-filter popup, so there is one idiom for every kind of visibility rather
// than a second control bolted onto the search field.
export function buildSessionSearch(app) {
  let input = document.createElement('input');
  input.type = 'search';
  input.className = 'kikx-session-search__input';
  input.name = 'session-search';
  input.placeholder = 'Search';
  input.setAttribute('aria-label', 'Search sessions and frames');
  input.value = app._state.sessionSearch || '';
  input.addEventListener('input', (event) => app._onSessionSearchInput(event.target.value));
  input.addEventListener('keydown', (event) => event.stopPropagation());

  // Clearing is a filter control, not a searchbox affordance: one press has to
  // drop the text query *and* every row in the frame-filter popup, so a person
  // never has to hunt through a menu to get back to "show me everything".
  let clear = document.createElement('button');
  clear.type = 'button';
  clear.className = 'kikx-session-search__clear';
  clear.title = 'Clear all filters';
  clear.setAttribute('aria-label', 'Clear all filters');
  clear.setAttribute('data-search-action', 'clear-filters');
  clear.appendChild(createIcon('circle-x'));
  clear.addEventListener('click', () => app._clearFrameFilters?.());
  clear.hidden = !stateHasFilters(app._state);

  let container = document.createElement('div');
  container.className = 'kikx-session-search';
  container.append(input, clear);
  return container;
}

// The editable session name, relocated off the header center. Click to rename;
// an inline input while editing. Returns an h2 for non-session headers.
export function buildBreadcrumbTitle(app, title, sessionID) {
  if (!sessionID)
    return h2(title);

  if (app._state.editingSessionNameID === sessionID) {
    return input
      .type('text')
      .class('kikx-breadcrumb__title-input')
      .name(SESSION_NAME_INPUT_NAME)
      .value(app._state.editingSessionNameValue || '')
      .onInput((event) => { app._state.editingSessionNameValue = event.target.value; })
      .onKeydown((event) => app._onSessionNameKeydown(event, sessionID))
      .onFocusout((event) => commitSessionNameOnFocusout(app, event, sessionID))();
  }

  return button
    .type('button')
    .class('kikx-breadcrumb__title')
    .title('Rename session')
    .onClick(() => app._beginSessionNameEdit(sessionID, title))(title);
}

// ---- Phase-2 thread reconciler (render-mutate honesty audit, 2026-12-10) ----
// §9.3.13 keeps the FRAME and moves fresh leaves in — which rebuilt the WHOLE
// thread (section, viewport, frame items, composer, thinking rack) every
// paint, killing the composer/viewport/question identity contracts (batch-6
// todos) and re-mounting the scrollview (double page requests, per
// kikx-chat-view's own note). The section is now built ONCE per app+session:
// same session + same view-shape returns the stored section and refreshes the
// chat view through its OWN reuse path (view.update -> syncFrames -> keyed
// item reconcile). Structural flips (empty/error/filtered/none) rebuild —
// allowed transitions, exactly like the popup's structure-signature gate.
// Store lives on the app (not a WeakMap) so a harness page-reset can drop it
// with `delete app._threadSectionStore`.
function threadViewState(app) {
  if (!app._state.selectedSessionID)
    return { kind: 'none' };
  let allFrames = getSelectedFrames(app._state);
  let frames = threadRenderFrames(allFrames, {
    includeHidden: app._state.frameFilters?.deleted === true,
  }).filter((frame) => frame && !frame.deleted);
  let participantFilters = participantFiltersForSession(app._state, app._state.selectedSessionID);
  let participantVisibleFrames = frames.filter((frame) => participantFilterAllowsFrame(frame, participantFilters));
  if (frames.length === 0 || participantVisibleFrames.length === 0) {
    let loadError = app._state.frameLoadErrorsBySessionID?.[app._state.selectedSessionID]
      || (app._state.statusKind === 'error' ? app._state.status : null);
    if (loadError)
      return { kind: 'error', frames, allFrames, loadError };
    if (hasAnyFrames(allFrames))
      return { kind: 'filtered', frames, allFrames };
    return { kind: 'empty', frames, allFrames };
  }
  return { kind: 'view', frames, allFrames };
}

export function buildThreadSection(app, sessionID) {
  let view = threadViewState(app);
  let prior = app._threadSectionStore;
  if (view.kind === 'view'
    && prior && prior.sessionID === sessionID && prior.kind === 'view' && prior.view) {
    // An EXPLICIT jump (deep-link/message scrub) wins this paint; a
    // preserve-refeed does not — the reused view already holds its window, and
    // forcing it here replays a stale anchor over newer intent (the clear's
    // bottom pin). createChatViewElement keeps honoring both: its mount would
    // otherwise lose the mid-list position the refeed exists to save.
    let preserved = app._frameWindowStartFrameIDPreserved === true;
    let startFrameID = preserved ? null : app._frameWindowStartFrameID;
    let startIndex = startFrameID ? view.frames.findIndex((frame) => frame?.id === startFrameID) : -1;
    app._frameWindowStartFrameID = null;
    app._frameWindowStartFrameIDPreserved = false;
    prior.view.update({
      frames: view.frames,
      appState: app._state,
      windowStart: startIndex >= 0 ? startIndex : undefined,
    });
    return prior.section;
  }
  let section = buildThreadSectionFresh(app, sessionID, view);
  // buildThreadSectionFresh returns the DSL CHAIN (the shell auto-builds
  // nested builders on append — the "previous mixed return type" noted at
  // clearFrameFiltersAction). The store needs the REALIZED node, otherwise
  // every gate hit hands the shell a proxy that rebuilds fresh DOM per paint
  // while the store points at a builder (found via String(nodeType) throwing,
  // batch-6 composer identity red, 2026-12-10).
  if (section && section.nodeType !== 1 && typeof section.build === 'function')
    section = section.build(document);
  app._threadSectionStore = {
    sessionID,
    kind: view.kind,
    section,
    view: view.kind === 'view' ? section.querySelector('kikx-chat-view') : null,
  };
  return section;
}

function buildThreadSectionFresh(app, sessionID, view) {
  let hasSelectedSession = Boolean(sessionID);

  // Pinned to the lower-left (participant space): per-agent "thinking" panels,
  // so the thread never grows/collapses as an agent streams.
  let thinkingRack = document.createElement('kikx-thinking-rack');
  // The brain's STOP calls the app's existing cancellation path
  // (`app._cancelAgents(target)` -> `cancelAgents(app, target)` ->
  // `POST /api/v1/sessions/:id/cancel {target}`). Configured here rather than
  // looked up from the panel, which has no route to the app.
  thinkingRack.configure?.({ app });
  let composerHistory = document.createElement('kikx-composer-history');
  composerHistory.configure({ app, sessionID });
  // Owner request 2026-10-30: a Slack/Discord-style `:` typeahead, mounted
  // inside the composer form (see the note at the mount site).
  // Registered by importing the module at the top of this file; the optional
  // call keeps a harness that never imported it (mini-dom returns a plain
  // element there) from throwing, exactly as _toggleComposerHistory?.() does
  // for the history popover.
  let emojiPicker = document.createElement('kikx-emoji-picker');
  emojiPicker.configure?.({ app });
  let historyChevron = createIcon('chevron-left');
  historyChevron.classList.add('kikx-composer-history-button__chevron');

  return section.class('kikx-thread')(
    div.class('kikx-thread__body')(
      buildFrameThread(app),
      sessionID ? buildScrollLockFloatingButton(app, sessionID) : null,
    ),
    div.class('kikx-thinking-dock')(
      thinkingRack,
    ),
    form.class('kikx-composer').onSubmit(app._onSubmit)(
      composerHistory,
      // The picker lives INSIDE the form, whose .kikx-composer is already
      // position:relative (app.css:1998), so the popup anchors to the input row.
      // It must NOT be a .kikx-thread child: that grid is a pinned 3-track
      // layout (thread-dock-grid-spec:222) and a 4th child mis-assigns the rows.
      emojiPicker,
      div.class('kikx-composer__input-row')(
        button
          .type('button')
          .class('kikx-composer-history-button')
          .title('Message history (Ctrl+R)')
          .ariaLabel('Message history')
          .disabled(!hasSelectedSession)
          .onClick(() => app._toggleComposerHistory?.())(historyChevron),
        textarea
          .name('message')
          // Not an attribute the DSL knows by name -- the builder turns any
          // unknown accessor into a plain attribute, and this one is the native
          // HTML hint that asks a soft keyboard to label its return key "send".
          // Without it a phone's Enter is still a real Enter keydown and still
          // submits; with it, the person can see that before pressing.
          .enterkeyhint('send')
          .placeholder(hasSelectedSession ? '(Enter sends)' : 'Create or select a session first')
          .disabled(!hasSelectedSession)
          .onKeydown(app._onComposerKeydown)
          .onValuechange(app._onComposerValueChange)
          .onInput(app._syncDraft)(app._activeComposerDraftSessionID === sessionID ? app._state.draft : '')
        // Vision property 6 (the quiet surface): there is no send control
        // here, and there is no actions row to hold one. The message surface is
        // the textarea and nothing else; the placeholder `(Enter sends)` is the
        // only affordance note.
        //
        // The earlier compromise -- a `.kikx-send-button--touch` hidden above
        // the mobile breakpoint so phones could still submit -- rested on an
        // assumption that has since been measured as false. A phone has no
        // physical Enter key, but its soft keyboard still emits a real
        // `keydown` with `key: 'Enter'` when the user taps the return key, and
        // that is the exact event `onComposerKeydown` already handles. So the
        // button was never load-bearing on touch: `enterkeyhint('send')` below
        // relabels the soft keyboard's return key, which is what makes the
        // mechanism discoverable on a phone without any button at all. Both
        // halves are pinned in composer-quiet-surface-spec and
        // spec/ui/playwright/composer-quiet-surface-playwright.mjs.
        //
        // Removing the <button type="submit"> does NOT remove the ability to
        // submit: pressing Enter calls `event.target.form.requestSubmit()`,
        // which fires the form's submit event whether or not an element of type
        // submit exists.
      ),
    ),
  );
}

// (buildStatusBar moved to kikx-statusbar.mjs — 800-line hard-cap split,
// 2026-11-07; re-exported above.)

// Always returns a built ELEMENT — never a builder.

// Always returns a built ELEMENT — never a builder. Callers use the result both
// as a DOM node (body.replaceChildren(...)) and as a builder child (the DSL
// passes pre-built nodes through unchanged), so the previous mixed return type
// (a builder for some branches, an element for others) broke both call styles.

// The one real way out of an empty thread. Calls the app handler that is
// already bound (kikx-app.mjs:245) - no new plumbing, no second render path.
function clearFrameFiltersAction(app) {
  return button.type('button').class('kikx-inline-action')
    .onClick(() => app._clearFrameFilters?.())('Show all frames');
}

export function buildFrameThread(app, view = null) {
  let state = view || threadViewState(app);

  if (state.kind === 'none') {
    return div.class('kikx-thread__empty')(
      p('Create a session to start.'),
      button.type('button').class('kikx-inline-action').onClick(app._createSession)('+ New Session'),
    ).build(document);
  }

  if (state.kind === 'view')
    return createChatViewElement(app, state.frames);

  if (state.kind === 'error') {
    // A failed load leaves no frames behind, so this state used to fall through
    // to "No messages yet" and tell the user the session was empty when in fact
    // it could not be read at all. The statusline is easy to miss, so say it
    // here and offer a real way out.
    let loadError = state.loadError;
    return div.class('kikx-thread__empty kikx-thread__empty--error')(
      p('This session could not be loaded: ' + (loadError || 'unknown error')),
      p.class('kikx-thread__empty-hint')('Nothing was lost - the frames are still stored. Showing all frames loads whatever did read successfully.'),
      clearFrameFiltersAction(app),
    ).build(document);
  }

  if (state.kind === 'filtered') {
    // Frames exist but every filter is off: say so, rather than claiming the
    // session is empty. A real control, not a sentence pointing at the header
    // popup - prose is not an affordance, and this state previously offered the
    // user nothing to press.
    return div.class('kikx-thread__empty kikx-thread__empty--filtered')(
      p('No frames match the current filters.'),
      p.class('kikx-thread__empty-hint')('Every frame in this session is currently filtered out.'),
      clearFrameFiltersAction(app),
    ).build(document);
  }

  return div.class('kikx-thread__empty')(
    p('No messages yet.'),
    p.class('kikx-thread__empty-hint')("Type /invite 'name of party' to invite an agent, or other party"),
  ).build(document);
}

export function createChatViewElement(app, frames, mode = 'full') {
  let view = document.createElement('kikx-chat-view');
  view.mode = mode;
  view.setPageContext?.(createKikxPageContext(app, app._state.selectedSessionID));
  let startFrameID = app._frameWindowStartFrameID;
  let startIndex = startFrameID ? frames.findIndex((frame) => frame?.id === startFrameID) : -1;
  app._frameWindowStartFrameID = null;
  app._frameWindowStartFrameIDPreserved = false;
  view.update({
    frames,
    appState: app._state,
    windowStart: startIndex >= 0 ? startIndex : undefined,
  });
  return view;
}

export function createFrameItemElement(app, frame) {
  let item = document.createElement('kikx-frame-item');
  item.updateFrame(frame, app._state);
  return item;
}
