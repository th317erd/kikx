'use strict';

// =============================================================================
// Shell skeleton transplant (plan §9.3.13 — the DOM identity gate)
// =============================================================================
// Why this module exists: the identity spec asserts that entering System
// Settings keeps the shell root, the sidebar and the Workspace header as the
// SAME nodes. `renderAppShell` used to empty() the app and append a fresh
// tree every paint, so the assertion failed exactly as designed.
//
// The contract, in one paragraph: a paint builds a COMPLETE new tree (fresh
// leaves — that is what keeps every static onClick closure current), then
// this module grafts the preserved FRAME (shell > main) out of the live DOM
// into the new tree, plus the sidebar COLUMN (sidebar > header) when BOTH
// sides have one, moves the fresh children into those preserved containers,
// and reports the replaced old leaves so the caller can run binding teardown
// on them. Anything that does not line up at the FRAME level — no previous
// shell, a non-shell root (auth screen), a missing main — makes it return
// false and touch nothing; the caller then falls back to the historical
// empty-and-append path.
//
// The column is optional since Shell Views P1
// (plan docs/plans/shell-views-campaign.md): container mode renders a left
// rail instead of sidebar > header. Demanding four nodes there would fall
// back to empty-and-append on EVERY settings paint — the identity/perf
// pathology this module was written to end (the §9.3.13 identity gate caught
// it the moment P1 landed). With no column on one or both sides the FRAME
// still grafts and column content enters as fresh leaves.
//
// Deliberate limits: it preserves IDENTITY, not content. The Workspace header
// is static text today; the moment its text changes between paints the
// transplant swaps in the fresh node instead of freezing the old one (asserted
// in spec/client/shell-skeleton-spec.mjs).

function elementChildren(node) {
  return Array.from((node && node.childNodes) || []).filter((child) => child && child.nodeType === 1);
}

function classNames(node) {
  if (!node) return [];
  const raw = typeof node.className === 'string' ? node.className : (node.getAttribute ? node.getAttribute('class') : '') || '';
  return raw.split(/\s+/).filter(Boolean);
}

function hasClass(node, name) {
  return classNames(node).includes(name);
}

function nodeID(node) {
  if (!node) return '';
  if (typeof node.id === 'string' && node.id !== '') return node.id;
  return (node.getAttribute && node.getAttribute('id')) || '';
}

function firstChildWhere(parent, predicate) {
  if (!parent) return null;
  for (const child of elementChildren(parent)) {
    if (predicate(child)) return child;
  }
  return null;
}

// Depth-first descendant search (used for markers that live INSIDE a node,
// e.g. the statusbar's static dot class — the statusbar ROOT's class is
// bindState-bound and not reliable at graft time).
function firstDescendantWhere(root, predicate) {
  if (!root) return null;
  for (const child of elementChildren(root)) {
    if (predicate(child)) return child;
    const nested = firstDescendantWhere(child, predicate);
    if (nested) return nested;
  }
  return null;
}

function chainExtras(shell) {
  const topbar = firstChildWhere(shell, (node) => hasClass(node, 'kikx-topbar'));
  const statusbar = firstChildWhere(shell, (node) =>
    firstDescendantWhere(node, (child) => hasClass(child, 'kikx-statusbar__dot')) !== null);
  return { topbar, statusbar };
}

function findChain(scope, shellPredicate) {
  const shell = firstChildWhere(scope, shellPredicate);
  const main = firstChildWhere(shell, (node) => hasClass(node, 'kikx-main'));
  const sidebar = firstChildWhere(main, (node) => nodeID(node) === 'kikx-sidebar-menu');
  const header = firstChildWhere(sidebar, (node) => hasClass(node, 'kikx-sessions__header'));
  return { shell, main, sidebar, header, ...chainExtras(shell) };
}

// The live chain: looked up among the app element's own children so a
// standalone sibling (the pre-build error surface) can never be mistaken for
// the shell.
export function captureShellChain(app) {
  return findChain(app, (node) => hasClass(node, 'kikx-shell'));
}

// The freshly built tree's chain: the root itself is the shell.
export function captureTreeChain(tree) {
  if (!tree || !hasClass(tree, 'kikx-shell'))
    return { shell: null, main: null, sidebar: null, header: null, topbar: null, statusbar: null };
  const main = firstChildWhere(tree, (node) => hasClass(node, 'kikx-main'));
  const sidebar = firstChildWhere(main, (node) => nodeID(node) === 'kikx-sidebar-menu');
  const header = firstChildWhere(sidebar, (node) => hasClass(node, 'kikx-sessions__header'));
  return { shell: tree, main, sidebar, header, ...chainExtras(tree) };
}

function textOf(node) {
  if (!node) return '';
  if (node.nodeType === 3) return node.textContent || '';
  let out = '';
  for (const child of node.childNodes || []) out += textOf(child);
  return out;
}

// The search GROUP is kept for its caret-critical input + filter popup only.
// Its other children (participants roster, overflow, clear button and their
// host containers) come from the fresh side so session-scoped controls appear,
// disappear and update their roster with the current paint. Freezing the whole
// group at the first root paint is what made the Participants button vanish
// after entering a session.
function sameParticipantsSession(previous, next) {
  return Boolean(previous?._sessionID && previous._sessionID === next?._sessionID);
}

function refreshSearchGroup(prevSearch, nextSearch, { discardedRoots, isInside }) {
  const prevInput = firstDescendantWhere(prevSearch, (node) => hasClass(node, 'kikx-session-search__input'));
  const nextInput = firstDescendantWhere(nextSearch, (node) => hasClass(node, 'kikx-session-search__input'));
  const prevPopup = firstDescendantWhere(prevSearch, (node) => node.localName === 'kikx-frame-filter-popup');
  const nextPopup = firstDescendantWhere(nextSearch, (node) => node.localName === 'kikx-frame-filter-popup');
  const prevParticipants = firstDescendantWhere(prevSearch, (node) => node.localName === 'kikx-participants-popup');
  const nextParticipants = firstDescendantWhere(nextSearch, (node) => node.localName === 'kikx-participants-popup');
  const keepPopup = Boolean(prevPopup && nextPopup);
  const keepParticipants = Boolean(prevParticipants && nextParticipants && sameParticipantsSession(prevParticipants, nextParticipants));

  for (const child of elementChildren(prevSearch)) {
    if (child === prevPopup && keepPopup)
      continue;
    if (child === prevParticipants && keepParticipants)
      continue;
    discardedRoots.push(child);
  }

  prevSearch.replaceChildren(...elementChildren(nextSearch));

  if (prevInput && nextInput && isInside(nextInput, prevSearch)) {
    discardedRoots.push(nextInput);
    nextInput.replaceWith(prevInput);
  }
  if (keepPopup && isInside(nextPopup, prevSearch)) {
    discardedRoots.push(nextPopup);
    nextPopup.replaceWith(prevPopup);
  }
  if (keepParticipants && isInside(nextParticipants, prevSearch)) {
    discardedRoots.push(nextParticipants);
    nextParticipants.replaceWith(prevParticipants);
    // Same session: keep the popup element (and its open panel/row identity),
    // but refresh it in place from the fresh side's context so roster changes
    // and app-state updates still land. configure() -> _patchRender().
    prevParticipants.configure?.({
      app: nextParticipants._app || null,
      appState: nextParticipants._appState || null,
      sessionID: nextParticipants._sessionID || null,
    });
  }
}

// Graft `previous` (live) into `tree` (fresh) and move fresh children in.
// Returns false — having touched nothing — unless both chains are complete.
// `onDiscard(node)` fires for every replaced old leaf ROOT and for fresh
// nodes that lost their slot, so the caller can run cleanupBindings on them.
export function transplantShellSkeleton({ app, tree, previous, next, onDiscard = () => {} }) {
  if (!app || !tree || !previous || !next) return false;
  const { shell: prevShell, main: prevMain, sidebar: prevSidebar, header: prevHeader, topbar: prevTopbar, statusbar: prevStatusbar } = previous;
  const { shell: nextShell, main: nextMain, sidebar: nextSidebar, header: nextHeader, topbar: nextTopbar, statusbar: nextStatusbar } = next;
  // The FRAME (shell > main) is the invariant; the column (sidebar > header)
  // grafts only when BOTH sides have one — container mode has no column
  // (Shell Views P1). The merged bar and the statusbar are shell-level keeps:
  // both sides must have them (the statusbar only exists when authed — both
  // sides render under the same state within one paint, so this is safe).
  if (!prevShell || !prevMain || !nextShell || !nextMain) return false;
  // The preserved nodes must still be where we found them.
  if (prevShell.parentNode !== app) return false;
  const columnKept = Boolean(prevSidebar && prevHeader && nextSidebar && nextHeader);
  const topbarKept = Boolean(prevTopbar && nextTopbar);
  const statusbarKept = Boolean(prevStatusbar && nextStatusbar);
  const isInside = (node, ancestor) => {
    for (let n = node; n; n = n.parentNode)
      if (n === ancestor) return true;
    return false;
  };

  // Old leaves = the direct children being replaced at each preserved level.
  // Shell-level keeps (bar/statusbar) are NOT leaves being replaced — they get
  // re-grafted below, so they must not be handed to onDiscard here.
  const preservedShellChildren = new Set([
    prevMain,
    ...(topbarKept ? [ prevTopbar ] : []),
    ...(statusbarKept ? [ prevStatusbar ] : []),
  ]);
  const discardedRoots = [
    ...elementChildren(prevShell).filter((node) => !preservedShellChildren.has(node)),
    ...(columnKept
      ? [
        ...elementChildren(prevMain).filter((node) => node !== prevSidebar),
        ...elementChildren(prevSidebar).filter((node) => node !== prevHeader),
      ]
      : elementChildren(prevMain)),
  ];

  // Detach the preserved chain FIRST and graft entirely OFF-DOCUMENT. Fresh
  // nodes must connect to the document exactly ONCE — the final mount. The
  // historical empty-and-append gave every node a single connect; grafting
  // through still-connected ancestors made each fresh node connect and
  // disconnect several times mid-transplant, which re-ran custom-element
  // lifecycles (scrollview and popup re-init), double-fired observers, made
  // renders ~3x slower and broke in-flight interactions. The preserved chain
  // holds only plain elements, so its disconnect is harmless; the discarded
  // leaves disconnect here too — exactly what the old empty() did.
  prevShell.remove();

  const headerKept = columnKept && textOf(prevHeader) === textOf(nextHeader);
  if (columnKept) {
    // Header first (it sits deepest): identical text keeps the old node, so the
    // gate's third selector holds; changed text keeps the FRESH one instead of
    // freezing stale content.
    if (headerKept) {
      onDiscard(nextHeader);
      nextHeader.replaceWith(prevHeader);
    }

    prevSidebar.replaceChildren(...elementChildren(nextSidebar));
    nextSidebar.replaceWith(prevSidebar);
    onDiscard(nextSidebar); // the scaffolding shell is spent
  }

  prevMain.replaceChildren(...elementChildren(nextMain));
  nextMain.replaceWith(prevMain);

  prevShell.replaceChildren(...elementChildren(nextShell));

  // Shell-level keeps: fresh scaffolding out, preserved node in its place —
  // the same graft the column does, just at the shell level (merged bar =
  // search caret contract + filter popup host; statusbar = connection dot).
  //
  // The KEPT NODE's children are REFRESHED from the fresh side: a whole-node
  // keep froze the bar's content at first paint (settings mode never dropped
  // search/Add Project, the exit control never appeared — settings-chrome,
  // search-clear and view-polish went red, 2026-02-10). Only the
  // caret-critical descendants are kept, and only when BOTH sides carry them
  // — the sidebar header's rule; settings mode has neither, so they drop
  // with their bindings.
  if (topbarKept) {
    const prevSearch = firstDescendantWhere(prevTopbar, (node) => hasClass(node, 'kikx-topbar__search-group'));
    const nextSearch = firstDescendantWhere(nextTopbar, (node) => hasClass(node, 'kikx-topbar__search-group'));
    const prevPopup = firstDescendantWhere(prevTopbar, (node) => node.localName === 'kikx-frame-filter-popup');
    const nextPopup = firstDescendantWhere(nextTopbar, (node) => node.localName === 'kikx-frame-filter-popup');
    const popupNested = Boolean(prevSearch && prevPopup && isInside(prevPopup, prevSearch));
    for (const child of elementChildren(prevTopbar)) {
      if (child !== prevSearch && child !== prevPopup)
        discardedRoots.push(child);          // old bar leaves, replaced below
    }
    if (!(prevSearch && nextSearch) && prevSearch)
      discardedRoots.push(prevSearch);       // dropped with the fresh side (settings mode)
    if (!(prevPopup && nextPopup) && prevPopup && !popupNested)
      discardedRoots.push(prevPopup);
    prevTopbar.replaceChildren(...elementChildren(nextTopbar));
    // The popup nests INSIDE the search group: left alone it travels WITH the
    // kept search group (prevPopup is already inside prevSearch) — swapping it
    // first would park it in the fresh group that the search keep then
    // discards (batch-8 red: popup vanished, 2026-12-10). Only an INDEPENDENT
    // popup (not inside the search group) needs its own swap, done first while
    // its fresh counterpart is still reachable in the kept bar.
    if (prevPopup && nextPopup && !popupNested && isInside(nextPopup, prevTopbar)) {
      discardedRoots.push(nextPopup);
      nextPopup.replaceWith(prevPopup);
    }
    if (prevSearch && nextSearch) {
      refreshSearchGroup(prevSearch, nextSearch, { discardedRoots, isInside });
      discardedRoots.push(nextSearch);       // spent fresh scaffolding (its
      // fresh descendants were either moved in or replaced by kept nodes)
      nextSearch.replaceWith(prevSearch);
    }
    nextTopbar.replaceWith(prevTopbar);
    discardedRoots.push(nextTopbar);         // empty scaffolding bar is spent
  }
  if (statusbarKept) {
    for (const child of elementChildren(prevStatusbar))
      discardedRoots.push(child);            // old stats/labels, refreshed below
    prevStatusbar.replaceChildren(...elementChildren(nextStatusbar));
    nextStatusbar.replaceWith(prevStatusbar);
    discardedRoots.push(nextStatusbar);      // empty scaffolding bar is spent
  }

  // Single mount: the assembled tree (preserved chain + fresh leaves)
  // connects once, matching the old flow's one appendChild.
  app.appendChild(prevShell);

  for (const root of discardedRoots) onDiscard(root);
  if (headerKept)
    onDiscard(nextHeader);
  else if (columnKept)
    onDiscard(prevHeader);
  // The graft shells themselves are spent scaffolding.
  onDiscard(nextShell);
  onDiscard(nextMain);

  return true;
}
