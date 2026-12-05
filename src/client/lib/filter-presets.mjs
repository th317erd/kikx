'use strict';

// Preset executor + toast triggers (filter-system plan §7 / §9; spec seeds
// 10 and 26).
//
// The state unit here is the FLAT filter surface: facets + widen keys +
// scope (the frameFilters bag) plus `q` and `filterSurface`. The app-state
// glue that splits this flat unit into frameFilters / sessionSearch /
// filterSurface lives with the caller (kikx-app-helpers) — this module stays
// pure and unit-testable.
//
// Toasts: the vendor showToast is INJECTED when provided (units pass a spy);
// in the browser we load it lazily from the live vendor checkout and degrade
// silently if it is missing (boot-tolerant optional-load pattern, §9).

import { defaultFrameFilters } from './frame-filters.mjs';

const TOAST_URL = '/vendor/aeor-web-components/components/aeor-toast.js';

async function loadVendorToast() {
  try {
    const mod = await import(TOAST_URL);
    return typeof mod.showToast === 'function' ? mod.showToast : null;
  } catch (_error) {
    return null;
  }
}

function raise(deps, message, options) {
  const injected = deps?.showToast;
  if (typeof injected === 'function') {
    injected(message, options);
    return;
  }
  // Browser path: fire-and-forget; toast timing carries no contract.
  loadVendorToast().then((showToast) => showToast?.(message, options)).catch(() => {});
}

// The INBOX PRESET — the owner's exact declared end-state (§7 full-reset):
//   type members ON        question + the Inbox facet (wire type =
//                           [end-turn, progress, question] via the f_* gate
//                           parser both doorways already speak)
//   include-subsessions ON (the preset declares it, §7)
//   every OTHER filter     disabled (owner: "every other filter is reset")
//   q cleared, scope carried byte-identical, filterSurface = 'inbox'
// Returns { next, snapshot }; exactly ONE Undo toast; snapshot feeds
// undoInboxPreset for the byte-identical restore (seed 26).
export function applyInboxPreset(state, deps = {}) {
  const before = { ...state };
  const next = {
    ...defaultFrameFilters(),
    scope: before.scope ?? 'all',
    question: true,
    inbox: true,
    subsessions: true,
    user: false,
    agent: false,
    session: false,
    tools: false,
    commands: false,
    compaction: false,
    read: false,
    deleted: false,
    q: '',
    filterSurface: 'inbox',
  };
  raise(deps, 'Filters reset to the Inbox view.', {
    actionLabel: 'Undo',
    onAction: () => deps.onUndo?.(next, before),
  });
  return { next, snapshot: before };
}

// Byte-identical restore: the snapshot IS the prior flat state; no toast
// (Undo must not loop — seed 26 / §9).
export function undoInboxPreset(_next, snapshot) {
  return { ...snapshot };
}

// Search-clear alert (§9, owner copy): raised only when a live term died
// (prev q non-empty AND next q empty). Restore re-applies the exact term
// through the caller's minimal-delta writer and raises no further toast.
export function noteSearchCleared(previousState, nextState, deps = {}) {
  const died = typeof previousState?.q === 'string' && previousState.q !== ''
    && (typeof nextState?.q === 'string' ? nextState.q : '') === '';
  if (!died)
    return nextState;

  const term = previousState.q;
  raise(deps, 'We just cleared your search filter term.', {
    actionLabel: 'Restore',
    onAction: () => deps.applyDelta?.({ q: term }),
  });
  return nextState;
}
