'use strict';

// Scroll-time helpers extracted from KikxChatScrollView to keep that adapter
// under the 800-line hard cap. Own the passive, rAF-throttled center-page
// budget enforcement (U1) and search-observer coverage after page mounts (U2).

import { bindMountedFrameSearchObservers } from './frame-item-search.mjs';

export function installScrollBudgetListener(view, viewport) {
  if (!viewport || view._scrollBudgetViewport === viewport)
    return;
  view._scrollBudgetViewport = viewport;
  viewport.addEventListener('scroll', () => {
    if (!view.pageSource || view._scrollBudgetRaf != null)
      return;
    let schedule = typeof globalThis.requestAnimationFrame === 'function'
      ? globalThis.requestAnimationFrame.bind(globalThis)
      : (callback) => setTimeout(callback, 16);
    view._scrollBudgetRaf = schedule(() => {
      view._scrollBudgetRaf = null;
      if (!view.element?.metrics)
        return;
      let center = Number(view.element.metrics().centerPage);
      if (!Number.isInteger(center))
        return;
      view._enforceLoadedPageBudget(center);
    });
  }, { passive: true });
}

export function bindScrollViewSearchObservers(view) {
  let query = view.pageContext?.getQuery?.() || view.getAppState?.()?.sessionSearch || '';
  if (!query)
    return 0;
  return bindMountedFrameSearchObservers(view.frameList || view.host);
}


// Visible page indexes using segment metadata, not rects (owner cap
// regression, 2026-11-05): with content-visibility, placeholder geometry
// drifts from metadata and rect intersection kept extra pages "near" the
// viewport, flapping the post-clear loaded-page count 5..8 against the <=6 cap.
export function visiblePageIndexes(view, indexes) {
  let element = view.element;
  if (!element?.metrics)
    return indexes.slice();
  let metrics = element.metrics();
  let top = metrics.scrollTop;
  let bottom = top + metrics.clientHeight;
  let margin = Math.max(0, metrics.clientHeight * 0.5);
  let visible = indexes.filter((index) => {
    let bounds = element.pageBounds?.(index);
    return Boolean(bounds) && bounds.bottom >= top - margin && bounds.top <= bottom + margin;
  });
  if (visible.length === 0) {
    let center = Number(metrics.centerPage);
    if (Number.isInteger(center) && indexes.includes(center))
      visible.push(center);
    else if (indexes.length > 0)
      visible.push(indexes[indexes.length - 1]);
  }
  return visible.sort((left, right) => left - right);
}
