'use strict';

import { getSessionPaging } from '../state/kikx-state.mjs';
import { scheduleAnimationFrame } from './kikx-app-helpers.mjs';
import {
  ANCHOR_THRESHOLD,
  SCROLL_ANIMATION_MS,
} from './frame-scroll-constants.mjs';
import {
  getScrollLockModeForSession,
  isScrollLockedForSession,
  paintScrollLockButton,
  setScrollLockedForSession,
  setScrollLockModeForSession,
} from './kikx-scroll-lock.mjs';
import { frameItemTopWithinList } from './frame-scroll-anchor.mjs';
import { markFrameListProgrammaticWrite } from './frame-scroll-programmatic.mjs';

export function scrollToLatestMessageTop(app, options = {}) {
  let frameList = app.querySelector('.kikx-frame-list');
  let item = lastFrameItem(app, frameList);
  if (!frameList || !item)
    return false;

  scrollItemTop(app, frameList, item, options);
  app._frameListAnchoredToBottom = false;
  updateMessageHash(app, item.dataset.frameId || '');
  return true;
}

export function scheduleLatestMessageTop(app, options = {}) {
  scheduleAnimationFrame(() => {
    scrollToLatestMessageTop(app, options);
  });
}

export function lockScrollToLatest(app) {
  let sessionID = app._state.selectedSessionID;
  if (!sessionID)
    return false;

  app._ignoreFrameScrollUntil = 0;
  cancelFrameListScrollAnimation(app);
  setScrollLockedForSession(app, true, sessionID);
  setScrollLockModeForSession(app, 'top', sessionID);
  paintScrollLockButton(app, sessionID, true);
  return scrollToLatestMessageTop(app, { animate: false });
}

export function toggleScrollLock(app) {
  let sessionID = app._state.selectedSessionID;
  if (!sessionID)
    return false;

  let next = !isScrollLockedForSession(app, sessionID);
  setScrollLockedForSession(app, next, sessionID);
  paintScrollLockButton(app, sessionID, next);
  if (next) {
    setScrollLockModeForSession(app, 'top', sessionID);
    scrollToLatestMessageTop(app, { animate: true });
  } else {
    app._ignoreFrameScrollUntil = 0;
    cancelFrameListScrollAnimation(app);
  }
  return next;
}

export function lastFrameItemID(app) {
  return lastFrameItem(app)?.dataset.frameId || '';
}

export function topVisibleFrameID(app, frameList) {
  if (!frameList)
    return '';

  // At the bottom the honest answer is the LAST item (owner screenshot,
  // 2026-11-05: the hash read "#message=<old>&bottom=1" while the newest frame
  // was flush with the viewport edge). Rect-walking here picked an upper page's
  // content-visibility placeholder straddling the viewport top, so a deep-link
  // or hash restore could later slam back to that stale frame.
  let max = Math.max(0, frameList.scrollHeight - frameList.clientHeight);
  if (max - frameList.scrollTop <= 8) {
    let items = [ ...frameList.querySelectorAll('kikx-frame-item') ];
    return items.at(-1)?.dataset.frameId || '';
  }

  let listRect = frameList.getBoundingClientRect();
  let items = [ ...frameList.querySelectorAll('kikx-frame-item') ];

  // Mid-list: restrict candidates to the page the viewport STARTS in (segment
  // metadata, immune to placeholder geometry), then take the first real item
  // of that page. Without the restriction an offscreen page whose seeded
  // placeholder overlaps the viewport top can win the walk and poison the hash
  // with a frame that is nowhere near the visible region.
  let host = frameList.closest?.('aeor-scrollview');
  if (host?.pageAtOffset && items.length > 0) {
    let pageIndex = host.pageAtOffset(frameList.scrollTop);
    if (Number.isInteger(pageIndex)) {
      let pageItems = items.filter((item) =>
        item.closest?.('.aeor-scrollview__page')?.dataset?.page === String(pageIndex));
      if (pageItems.length > 0)
        items = pageItems;
    }
  }

  for (let item of items) {
    let rect = item.getBoundingClientRect();
    if (rect.bottom > listRect.top + 1)
      return item.dataset.frameId || '';
  }
  return items.at(-1)?.dataset.frameId || '';
}

export function updateMessageHash(app, frameID, { atBottom = false } = {}) {
  if (!frameID || !globalThis.location || !globalThis.history?.replaceState)
    return;

  let sessionID = app._state?.selectedSessionID;
  // bottom=1 is written for every bottom position. bottom=0 is only needed
  // on the newest message, where it distinguishes "reading its top" from a
  // legacy anchor that means "was at the bottom".
  let marker = atBottom ? '1' : (frameID === lastFrameItemID(app) ? '0' : '');
  app._hashRestoredSessionID = sessionID ? `${sessionID}:${frameID}:${marker}` : '';
  let key = `${frameID}:${marker}`;
  if (app._lastMessageHashKey === key)
    return;

  app._lastMessageHashKey = key;
  let location = globalThis.location;
  let hash = `#message=${encodeURIComponent(frameID)}${marker ? `&bottom=${marker}` : ''}`;
  let next = `${location.pathname}${location.search}${hash}`;
  if (location.hash !== hash)
    globalThis.history?.replaceState?.(null, '', next);
}

export function updateMessageHashFromScroll(app, frameList = app.querySelector('.kikx-frame-list')) {
  if (!frameList)
    return;
  // A mid-load scroll is layout bookkeeping, not the reader moving: the hash
  // walk is a getBoundingClientRect per mounted item plus a replaceState, and
  // page loads fire scrolls continuously while layout is dirty (owner report,
  // 2026-11-05: "Loading Page... makes everything lock up"). The settled
  // scroll after the load recomputes the hash normally.
  if (frameList.getAttribute?.('aria-busy') === 'true')
    return;
  // Debounce to scroll-quiet: the profiled churn fired this on every scroll
  // event (4,810 rect reads + a replaceState across a 3s window). The hash is
  // a deep-link anchor — 150ms of quiet is plenty of precision, and a burst
  // collapses to ONE walk instead of one per event.
  if (hashFromScrollTimer)
    clearTimeout(hashFromScrollTimer);
  let target = frameList;
  hashFromScrollTimer = setTimeout(() => {
    hashFromScrollTimer = null;
    if (target.isConnected === false || target.getAttribute?.('aria-busy') === 'true')
      return;
    updateMessageHash(app, topVisibleFrameID(app, target), { atBottom: isNearBottom(target) });
  }, 150);
}

let hashFromScrollTimer = null;

// A bottom marker is only meaningful while the anchored message is still the
// last message. Once a new frame is appended at the bottom, keep the ordinary
// message anchor but drop the stale bottom instruction.
export function clearBottomHashMarker(app) {
  if (messageHashAtBottom() !== true)
    return false;

  let frameID = messageHashID();
  if (!frameID)
    return false;

  updateMessageHash(app, frameID, { atBottom: false });
  return true;
}

export function messageHashID() {
  let hash = globalThis.location?.hash || '';
  let match = /(?:^#|&)message=([^&]+)/.exec(hash);
  if (!match)
    return '';
  try {
    return decodeURIComponent(match[1]);
  } catch (_error) {
    return '';
  }
}

export function messageHashAtBottom() {
  let hash = globalThis.location?.hash || '';
  let match = /(?:^#|&)bottom=(1|0)(?:&|$)/.exec(hash);
  return match ? match[1] === '1' : null;
}

export async function maybeRestoreMessageHash(app, onPlaced = null) {
  let frameID = messageHashID();
  let sessionID = app._state.selectedSessionID;
  let bottomState = messageHashAtBottom();
  if (!frameID || !sessionID || isScrollLockedForSession(app, sessionID))
    return false;
  // Any marker for this frame id means the viewport was already placed there.
  // Comparing the exact marker caused a legacy id to look "unrestored" after a
  // scroll rewrote the hash without a bottom marker, which re-anchored the view
  // repeatedly while the user was reading.
  if (app._hashRestoreInFlight
    || String(app._hashRestoredSessionID || '').startsWith(`${sessionID}:${frameID}:`))
    return false;

  app._hashRestoreInFlight = true;
  try {
    let frameList = app.querySelector('.kikx-frame-list');
    // A following shared view owns the position: restoring an old message
    // hash under it un-pins the reader to a stale frame while the lock icon
    // still claims bottom (owner screenshot, 2026-11-05). The settled scroll
    // rewrites the hash honestly anyway.
    if (frameList?.closest?.('aeor-scrollview')?.follow === true)
      return false;
    let items = [ ...(frameList?.querySelectorAll('kikx-frame-item') || []) ];
    let item = items.find((candidate) => candidate.dataset.frameId === frameID);

    // A detached anchor used to walk backward through every newer page. Load
    // the one window that starts at the anchor instead.
    if (!item && bottomState !== true && app._loadFramesAtMessage) {
      try {
        await app._loadFramesAtMessage(sessionID, frameID);
      } catch (_error) {}
      frameList = app.querySelector('.kikx-frame-list');
      items = [ ...(frameList?.querySelectorAll('kikx-frame-item') || []) ];
      item = items.find((candidate) => candidate.dataset.frameId === frameID);
    }

    if (item) {
      // Legacy anchors only carried a message id. If that id is the newest
      // message, the user was almost certainly at the bottom; aligning its
      // top would leave them a page short. New anchors carry an explicit
      // bottom=0/1 marker so the top of the newest message is still exact.
      let isLastItem = item === items.at(-1);
      // bottom=1 is authoritative only for the message it was written on while
      // that message was still the newest. A new bottom message makes it stale;
      // restore the ordinary top anchor instead of slamming to the bottom.
      let restoreBottom = isLastItem && (bottomState === true || bottomState == null);
      if (restoreBottom) {
        cancelFrameListScrollAnimation(app);
        setFrameListScrollTop(app, frameList, frameList.scrollHeight - frameList.clientHeight, { programmatic: true });
      } else {
        scrollItemTop(app, frameList, item, { animate: false });
      }
      // Restoring an anchor is a one-shot placement, not a decision to keep
      // following the bottom. The user is still unlocked; only the 3s
      // bottom-rest re-arms pinning.
      app._frameListAnchoredToBottom = false;
      let restoredMarker = restoreBottom ? '1' : '0';
      app._hashRestoredSessionID = `${sessionID}:${frameID}:${restoredMarker}`;
      app._hashAnchorPending = false;
      app._sentinelSuppressed = true;
      app._anchorRestoredScrollTop = frameList.scrollTop;
      app._anchorRestoreAt = Date.now();
      updateMessageHash(app, frameID, { atBottom: restoreBottom });
      onPlaced?.(frameList, { bottom: restoreBottom });
      if (frameList.scrollHeight <= frameList.clientHeight + 1 && pagingHasOlder(app, sessionID))
        await app._fillOlderFrames?.(frameList);
      return true;
    }

    if (bottomState === true) {
      if (!frameList || items.length === 0)
        return false;
      cancelFrameListScrollAnimation(app);
      setFrameListScrollTop(app, frameList, frameList.scrollHeight - frameList.clientHeight, { programmatic: true });
      app._frameListAnchoredToBottom = false;
      let lastID = lastFrameItemID(app);
      app._hashRestoredSessionID = `${sessionID}:${lastID}:1`;
      app._hashAnchorPending = false;
      app._sentinelSuppressed = true;
      app._anchorRestoredScrollTop = frameList.scrollTop;
      app._anchorRestoreAt = Date.now();
      updateMessageHash(app, lastID, { atBottom: true });
      onPlaced?.(frameList, { bottom: true });
      if (frameList.scrollHeight <= frameList.clientHeight + 1 && pagingHasOlder(app, sessionID))
        await app._fillOlderFrames?.(frameList);
      return true;
    }

    // Fallback for an old server/build that does not understand start=<id>.
    for (let attempt = 0; attempt < 20; attempt++) {
      if (app._state.selectedSessionID !== sessionID || isScrollLockedForSession(app, sessionID))
        return false;

      let paging = getSessionPaging(app._state, sessionID);
      if (paging.hasMoreOlder !== true || paging.loading === true)
        break;
      let load = app._loadOlderFrames?.(sessionID);
      if (!load)
        break;
      await load;
      await new Promise((resolve) => setTimeout(resolve, 0));

      frameList = app.querySelector('.kikx-frame-list');
      items = [ ...(frameList?.querySelectorAll('kikx-frame-item') || []) ];
      item = items.find((candidate) => candidate.dataset.frameId === frameID);
      if (!item)
        continue;

      scrollItemTop(app, frameList, item, { animate: false });
      app._frameListAnchoredToBottom = false;
      app._hashRestoredSessionID = `${sessionID}:${frameID}:0`;
      app._hashAnchorPending = false;
      app._sentinelSuppressed = true;
      updateMessageHash(app, frameID, { atBottom: false });
      onPlaced?.(frameList, { bottom: false });
      return true;
    }
    return false;
  } finally {
    app._hashRestoreInFlight = false;
    if (app._hashAnchorPending === true)
      app._hashAnchorPending = false;
  }
}

export function breakScrollLockFromUser(app) {
  let sessionID = app._state.selectedSessionID;
  if (!sessionID || !isScrollLockedForSession(app, sessionID))
    return;

  app._ignoreFrameScrollUntil = 0;
  app._bottomLockIntent = false;
  cancelFrameListScrollAnimation(app);
  // Also release the shared scrollview's own follow driver.
  //
  // The vendor releases follow by itself only where it can see the gesture:
  // _onScroll does it for scrolls that land while _userIntentUntil is armed,
  // and that window is opened by pointerdown/touchstart/touchmove/wheel alone
  // (aeor-scrollview.js:132-138, 1220). A KEYBOARD scroll opens kikx's gesture
  // window (kikx-frame-scroll.mjs _onFrameListKeydown) but not the vendor's,
  // so PageUp/ArrowUp broke the lock and left follow on. The next page load
  // then called _followPlaceBottom and yanked the reader back to the tail --
  // the pin looked pressed-then-lost, and a reader who scrolled up by keyboard
  // could not stay there. Owner rule (2026-11-05): "ANY scroll from me, up or
  // down, should unpin." Wheel and touch already behave this way, so the
  // keyboard path must match rather than diverge.
  let host = app.querySelector?.('.kikx-frame-list')?.closest?.('aeor-scrollview');
  if (host)
    host.follow = false;
  setScrollLockedForSession(app, false, sessionID);
  paintScrollLockButton(app, sessionID, false);
}

// Sending your own message is an explicit intent to stay with the conversation
// tail. It overrides a manual top pin: the new message must be visible now,
// not after an animation from the top of the thread.
export function ensureAutoScrollAfterSend(app) {
  let sessionID = app._state.selectedSessionID;
  if (!sessionID)
    return false;

  setScrollLockedForSession(app, true, sessionID);
  setScrollLockModeForSession(app, 'bottom', sessionID);
  paintScrollLockButton(app, sessionID, true);
  // Re-engage the VENDOR follow alongside the lock (owner's send-scroll
  // cut-off): a scrolled-up send used to press the lock while leaving
  // aeor-scrollview follow=false, so the sent frame's subsequent growth was
  // never pinned — the view stopped with the sent message's titlebar at the
  // fold and only the BOT's response (which pins through its own path) ever
  // moved it again. pinToEnd sets follow:true and eases to the then-current
  // end; everything that grows afterwards is pinned by the vendor driver.
  app.querySelector?.('kikx-chat-view')?.pinToEnd?.();
  return true;
}

// Lock immediately when the user reaches the bottom. No dwell timer: reaching
// the bottom is the intent. Loaded-but-unrendered frames are revealed first so
// the lock is attached to the true conversation tail, not the edge of an older
// render window.
export function lockScrollAtBottom(app) {
  let sessionID = app._state.selectedSessionID;
  if (!sessionID || isScrollLockedForSession(app, sessionID))
    return false;

  let frameList = app.querySelector('.kikx-frame-list');
  if (!frameList || !isNearBottom(frameList))
    return false;

  let view = app.querySelector('.kikx-thread__body kikx-chat-view');
  // Compare against the frames actually present in the thread projection. The
  // raw state array may include a hidden/phantom tail entry that the chat view
  // will never render, which made the old tail guard fail forever.
  let loadedFrames = Array.isArray(view?.frames)
    ? view.frames.length
    : (app._state.framesBySessionID?.[sessionID]?.length || 0);
  let expanded = false;
  if (view?.expandNewerFrames) {
    for (let step = 0; step < 20 && view.windowEnd < loadedFrames; step++) {
      if (!view.expandNewerFrames())
        break;
      expanded = true;
    }
  }
  if (view && view.windowEnd < loadedFrames)
    return false;

  let paging = getSessionPaging(app._state, sessionID);
  if (paging.hasMoreNewer === true)
    return false;

  setScrollLockedForSession(app, true, sessionID);
  // Reaching the bottom engages bottom-follow, but does not move the viewport
  // at this instant. If newer loaded frames had to be revealed, follow them so
  // the lock is attached to the true tail.
  setScrollLockModeForSession(app, 'bottom', sessionID);
  paintScrollLockButton(app, sessionID, true);
  app._frameListAnchoredToBottom = true;
  app._bottomLockIntent = false;
  if (expanded)
    app._scrollFramesToBottomImmediate?.();
  return true;
}

// Owner jump #4 (telemetry seq 275-295, 2026-11-07): a +6174px EASED
// animation ran with zero user input — easing across more than a viewport
// reads as a runaway scroll, and native chat surfaces snap for large growth.
// Small, continuous corrections (follow nudges, focus arrivals) still ease.
export function shouldSnapFrameListScroll(delta, viewportHeight) {
  const withRatio = Math.max(600, (Number(viewportHeight) || 0) * 1.25);
  return !Number.isFinite(delta) || Math.abs(delta) > withRatio;
}

export function animateFrameListScroll(app, frameList, resolveTarget, options = {}) {
  cancelFrameListScrollAnimation(app);
  let duration = Number.isFinite(options.duration) ? Math.max(0, options.duration) : SCROLL_ANIMATION_MS;
  let startTop = frameList.scrollTop;
  let reduced = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
  let target = clampedScrollTop(frameList, resolveTarget());
  if (reduced || duration === 0 || Math.abs(target - startTop) < 1
    || shouldSnapFrameListScroll(target - startTop, frameList.clientHeight)) {
    setFrameListScrollTop(app, frameList, target, { programmatic: true });
    options.onComplete?.();
    return;
  }

  let token = Symbol('frame-scroll-animation');
  let startedAt = null;
  app._frameListScrollAnimation = token;
  app._ignoreFrameScrollUntil = Date.now() + duration + 250;

  let step = (timestamp) => {
    if (app._frameListScrollAnimation !== token)
      return;

    let now = Number.isFinite(timestamp)
      ? timestamp
      : (globalThis.performance?.now?.() ?? Date.now());
    if (startedAt == null)
      startedAt = now;

    let progress = Math.min(1, Math.max(0, (now - startedAt) / duration));
    let eased = progress < 0.5
      ? 4 * progress * progress * progress
      : 1 - Math.pow(-2 * progress + 2, 3) / 2;
    target = clampedScrollTop(frameList, resolveTarget());
    markFrameListProgrammaticWrite(frameList, 220);
    frameList.scrollTop = startTop + (target - startTop) * eased;

    if (progress < 1) {
      scheduleAnimationFrame(step);
      return;
    }

    app._frameListScrollAnimation = null;
    setFrameListScrollTop(app, frameList, target, { programmatic: true });
    options.onComplete?.();
  };

  scheduleAnimationFrame(step);
}

export function cancelFrameListScrollAnimation(app) {
  app._frameListScrollAnimation = null;
}

function scrollItemTop(app, frameList, item, { animate = false } = {}) {
  // Prefer the layout offset. getBoundingClientRect() includes the enter
  // animation's transform, so recomputing from it mid-animation makes the
  // target chase the current scrollTop instead of converging on the card.
  let resolveTarget = () => frameItemTopWithinList(frameList, item);

  if (animate) {
    animateFrameListScroll(app, frameList, resolveTarget);
    return;
  }

  cancelFrameListScrollAnimation(app);
  setFrameListScrollTop(app, frameList, clampedScrollTop(frameList, resolveTarget()), { programmatic: true });
}

function setFrameListScrollTop(app, frameList, top, { programmatic = false } = {}) {
  if (programmatic)
    app._ignoreFrameScrollUntil = Date.now() + 150;
  markFrameListProgrammaticWrite(frameList, 220);
  frameList.scrollTop = Math.max(0, top);
}

function clampedScrollTop(frameList, top) {
  let max = Math.max(0, frameList.scrollHeight - frameList.clientHeight);
  return Math.min(Math.max(0, top), max);
}

function lastFrameItem(app, frameList = app.querySelector('.kikx-frame-list')) {
  if (!frameList)
    return null;
  let items = frameList.querySelectorAll('kikx-frame-item');
  return items[items.length - 1] || null;
}

function pagingHasOlder(app, sessionID) {
  return getSessionPaging(app._state, sessionID).hasMoreOlder === true;
}

function isNearBottom(frameList) {
  return frameList.scrollHeight - frameList.scrollTop - frameList.clientHeight <= ANCHOR_THRESHOLD;
}
