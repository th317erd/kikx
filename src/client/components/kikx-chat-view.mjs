'use strict';

import './kikx-frame-item.mjs';
import { markFrameListProgrammaticWrite } from './frame-scroll-programmatic.mjs';
import { guardClientOperation } from '../lib/error-boundary.mjs';
import { endPerfSpan, startPerfSpan } from '../lib/perf-telemetry.mjs';
import { miniPreviewFrames, miniScale, MINI_DESIGN_WIDTH, MINI_DESIGN_HEIGHT } from './chat-view-model.mjs';
import { countRebuild } from './render-stats.mjs';
import { captureFrameListAnchor, restoreFrameListAnchor } from './frame-scroll-anchor.mjs';
import { KikxChatScrollView } from './kikx-chat-scrollview.mjs';
import { prepareFrameEntryAnimation, startFrameEntryAnimation } from './frame-entry-animation.mjs';

// Keep the live thread bounded. The full frame list remains in state (so older
// pages can be revealed without a refetch), but only a recent window is kept in
// the DOM. Scrolling to the top reveals older state frames in chunks; scrolling
// back to the bottom switches back to the newest window.
export const MAX_RENDERED_FRAMES = 120;
export const MAX_TOTAL_RENDERED_FRAMES = 800;
export const RENDER_WINDOW_REVEAL = 40;

export class KikxChatView extends HTMLElement {
  constructor() {
    super();
    this._frames = [];
    this._appState = {};
    this._mode = 'full';
    this._frameList = null;
    this._frameStream = null;
    this._miniScaler = null;
    this._resizeObserver = null;
    this._scrollview = null;
    this._pageContext = null;
    this._pageContextKey = '';
    this._windowStart = 0;
    this._windowEnd = 0;
    this._windowStartFrameID = null;
    this._pinLatestAfterContext = false;
  }

  get mode() {
    return this._mode;
  }

  set mode(value) {
    let next = value === 'mini' ? 'mini' : 'full';
    if (next === this._mode)
      return;

    this._mode = next;
    this._render();
  }

  get frameList() {
    return this._scrollview?.frameList || this.querySelector('.kikx-frame-list');
  }

  get frameStream() {
    return this._scrollview?.frameStream || this.querySelector('.kikx-frame-stream');
  }

  get frames() {
    return this._frames;
  }

  get usesSharedScrollview() {
    return Boolean(this._scrollview?.element);
  }

  get usesPagedScrollview() {
    return Boolean(this._scrollview?.usesPagedSource);
  }

  setPageContext(context) {
    let key = context?.key || '';
    if (key === this._pageContextKey)
      return;
    let previousContext = this._pageContext;
    this._pageContextKey = key;
    this._pageContext = context || null;
    if (this._mode !== 'full' || !this.isConnected || this._frames.length === 0)
      return;

    // Filter/query changes are an in-place projection change. Only a different
    // session or a missing page source needs the mount path.
    if (previousContext?.sessionID === context?.sessionID
      && this._scrollview?.updatePageContext?.(context) === true)
      return;

    this._renderFullShared();
  }

  connectedCallback() {
    if (this.childNodes.length === 0 && this._frames.length > 0)
      this._render();

    this._observeResize();
  }

  disconnectedCallback() {
    this._disconnectResize();
  }

  _observeResize() {
    if (this._resizeObserver || typeof ResizeObserver !== 'function')
      return;

    this._resizeObserver = new ResizeObserver(() => this._applyMiniScale());
    this._resizeObserver.observe(this);
  }

  _disconnectResize() {
    if (!this._resizeObserver)
      return;

    this._resizeObserver.disconnect();
    this._resizeObserver = null;
  }

  update(input = {}) {
    if (Array.isArray(input.frames))
      this._frames = input.frames;

    if (input.appState)
      this._appState = input.appState;
    if (input.pageContext !== undefined)
      this.setPageContext(input.pageContext);

    this._pendingWindowStart = Number.isInteger(input.windowStart) ? input.windowStart : null;
    if (this._mode === 'mini') {
      this.syncFrames(this._frames, this._appState, { animate: false });
      return;
    }
    if (this._scrollview?.element?.isConnected && this._frames.length > 0) {
      this.syncFrames(this._frames, this._appState, {
        windowStart: Number.isInteger(this._pendingWindowStart) ? this._pendingWindowStart : undefined,
        animate: false,
      });
      this._pendingWindowStart = null;
      return;
    }
    this._render();
  }

  setFrames(frames, appState) {
    if (appState)
      this._appState = appState;

    let nextFrames = Array.isArray(frames) ? frames : [];
    if (this._canUseShared() && this._mode === 'full' && this._scrollview?.element?.isConnected && nextFrames.length > 0) {
      this.syncFrames(nextFrames, this._appState, { animate: false });
      return;
    }

    this._frames = nextFrames;
    if (this._canUseShared() && this._mode === 'full') {
      this._renderFullShared();
      return;
    }
    this._render();
  }

  applyParticipantFilters(appState = this._appState) {
    if (appState)
      this._appState = appState;
    for (let item of this.querySelectorAll?.('kikx-frame-item') || [])
      item.applyParticipantFilters?.(this._appState);
    this._scrollview?.applyParticipantFilters?.(this._appState);
  }

  appendLiveFrame(frame) {
    return this._scrollview?.appendFrame?.(frame) === true;
  }

  get windowStart() {
    return this._scrollview?.windowStart ?? this._windowStart;
  }

  get windowStartFrameID() {
    return this._scrollview
      ? this._frames[this.windowStart]?.id || null
      : this._windowStartFrameID;
  }

  get windowEnd() {
    return this._scrollview?.windowEnd ?? this._windowEnd;
  }

  // Incremental update used by the app's frame-runtime flush path. Preserves
  // existing items and only updates touched/new frames, keeping the same DOM
  // contract the UI tests assert. Only the active render window is materialized;
  // frames outside it stay in `_frames` and can be revealed by scrolling up.
  syncFrames(frames, appState, options = {}) {
    let perfSpan = startPerfSpan('dom.apply');
    try {
      return this._syncFramesBody(frames, appState, options);
    } finally {
      endPerfSpan(perfSpan);
    }
  }

  _syncFramesBody(frames, appState, options = {}) {
    if (this._canUseShared() && this._mode === 'full') {
      this._frames = Array.isArray(frames) ? frames : [];
      if (appState)
        this._appState = appState;
      if (!this._scrollview?.element?.isConnected)
        this._renderFullShared();
      let result = this._scrollview.syncFrames(this._frames, this._appState, options);
      this._windowStart = this.windowStart;
      this._windowEnd = this.windowEnd;
      this._windowStartFrameID = this.windowStartFrameID;
      this._applyDeferredLatestPin();
      return result;
    }

    let previousFrames = this._frames;
    this._frames = Array.isArray(frames) ? frames : [];
    if (appState)
      this._appState = appState;

    if (this._mode === 'mini')
      return this._syncMiniFrames();

    let stream = this.frameStream;
    if (!stream) {
      this._render();
      return { insertedNew: false };
    }

    let wasAtBottom = this._isAtBottom();
    let prependedCount = Math.max(0, this._frames.length - previousFrames.length);
    let currentLength = Math.max(0, this._windowEnd - this._windowStart);
    let windowOptions = options;
    if (!Number.isInteger(options.maxRendered) && currentLength > 0)
      windowOptions = { ...windowOptions, maxRendered: Math.min(MAX_TOTAL_RENDERED_FRAMES, currentLength) };
    if (options.prepend === true && prependedCount > 0) {
      windowOptions = {
        ...windowOptions,
        windowStart: Math.max(0, this._windowStart - prependedCount),
        maxRendered: Math.min(
          MAX_TOTAL_RENDERED_FRAMES,
          Math.max(windowOptions.maxRendered || currentLength, currentLength + prependedCount),
        ),
      };
    }

    let window = this._resolveWindow(windowOptions);
    let touchedFrameIDs = options.touchedFrameIDs instanceof Set ? options.touchedFrameIDs : null;
    let animate = options.animate !== false;
    let existingByID = new Map();
    for (let item of Array.from(stream.children).filter((node) => node.matches?.('kikx-frame-item[data-frame-id]')))
      existingByID.set(item.dataset.frameId, item);

    let cursor = stream.firstElementChild;
    let insertedNew = false;

    for (let frame of this._frames.slice(window.start, window.end)) {
      let item = existingByID.get(frame.id);
      let isNewItem = false;
      if (!item) {
        item = guardClientOperation('kikx-chat-view.createFrameItem', () => this._createFrameItem(frame), {
          frameID: frame.id,
          frameType: frame.type,
        });
        if (!item)
          continue;
        isNewItem = true;
      } else {
        existingByID.delete(frame.id);
        if (options.force === true || !touchedFrameIDs || touchedFrameIDs.has(frame.id)) {
          guardClientOperation('kikx-chat-view.updateFrame', () => {
            item.updateFrame(frame, this._appState, { force: options.force === true });
          }, { frameID: frame.id, frameType: frame.type });
        }
      }

      if (item === cursor) {
        cursor = cursor.nextElementSibling;
      } else {
        if (isNewItem && animate)
          prepareFrameEntryAnimation(item);

        stream.insertBefore(item, cursor);

        if (isNewItem) {
          insertedNew = true;
          if (animate)
            startFrameEntryAnimation(item);
        }
      }
    }

    for (let stale of existingByID.values())
      stale.remove();

    this._windowStart = window.start;
    this._windowEnd = window.end;
    this._windowStartFrameID = this._frames[window.start]?.id || null;

    return { insertedNew };
  }

  // Reveal older frames already held in state. Returns true when the window
  // actually moved; the caller can then avoid an unnecessary server fetch.
  expandOlderFrames(count = RENDER_WINDOW_REVEAL) {
    if (this._canUseShared() && this._scrollview)
      return this._scrollview.expandOlderFrames(count);
    let amount = Math.max(1, Number.isFinite(count) ? Math.trunc(count) : RENDER_WINDOW_REVEAL);
    let nextStart = Math.max(0, this._windowStart - amount);
    if (nextStart === this._windowStart)
      return false;

    let list = this.frameList;
    let anchor = captureFrameListAnchor(list);
    let beforeHeight = list?.scrollHeight ?? 0;
    let beforeTop = list?.scrollTop ?? 0;
    let added = this._windowStart - nextStart;
    let currentLength = Math.max(0, this._windowEnd - this._windowStart);
    // Grow the rendered window instead of dropping the newest end. Dropping the
    // opposite end forced a large scrollTop correction and looked like a jump.
    let maxRendered = Math.min(MAX_TOTAL_RENDERED_FRAMES, currentLength + added);
    this.syncFrames(this._frames, this._appState, {
      windowStart: nextStart,
      maxRendered: Math.max(MAX_RENDERED_FRAMES, maxRendered),
      animate: false,
    });
    if (list) {
      this._markProgrammaticScroll();
      if (!restoreFrameListAnchor(list, anchor)) {
        // Keep the content under the user's eyes stationary when older frames are
        // inserted above it.
        markFrameListProgrammaticWrite(list, 220);
        list.scrollTop = beforeTop + Math.max(0, list.scrollHeight - beforeHeight);
      }
    }
    return true;
  }

  // Reveal newer state frames without replacing the whole rendered window.
  // The previous top-visible frame stays fixed, so reaching the bottom extends
  // the list downward instead of jumping thousands of pixels to a new window.
  expandNewerFrames(count = RENDER_WINDOW_REVEAL) {
    if (this._canUseShared() && this._scrollview)
      return this._scrollview.expandNewerFrames(count);
    let amount = Math.max(1, Number.isFinite(count) ? Math.trunc(count) : RENDER_WINDOW_REVEAL);
    if (this._windowEnd >= this._frames.length)
      return false;

    let stream = this.frameStream;
    if (!stream) {
      this._render();
      return false;
    }

    let nextEnd = Math.min(
      this._frames.length,
      this._windowEnd + amount,
      this._windowStart + MAX_TOTAL_RENDERED_FRAMES,
    );
    if (nextEnd <= this._windowEnd)
      return false;

    // Append only the newly revealed frames. Do NOT re-render the existing
    // window: an unrelated off-screen message finishing its Markdown can change
    // height above the viewport, and re-rendering it here forced a multi-thousand
    // pixel scrollTop correction (the recorded jump-back).
    for (let frame of this._frames.slice(this._windowEnd, nextEnd))
      stream.appendChild(this._createFrameItem(frame));

    this._windowEnd = nextEnd;
    return true;
  }

  // Return to the newest window after the user has finished reading older
  // frames. Returns true when the window changed.
  pinToLatestAfterContext() {
    this._pinLatestAfterContext = true;
    this._scrollview?.pinToLatestAfterContext?.();
    return true;
  }

  _applyDeferredLatestPin() {
    if (!this._pinLatestAfterContext)
      return false;
    let scrollview = this._scrollview;
    if (!scrollview?.element?.isConnected)
      return false;
    this._pinLatestAfterContext = false;
    scrollview.pinToEnd?.();
    return true;
  }

  // Send-path contract (owner's send-scroll cut-off, red-reproduced
  // 2026-12-16): sending must leave the VENDOR follow engaged, not just the
  // app-level lock — otherwise the sent frame's later growth (entry
  // animation, images, reply placeholder) is never pinned and the view stops
  // at the titlebar. Mirrors the appendLiveFrame/showLatestFrames passthrough
  // style: the shared scrollview owns the real behavior.
  pinToEnd() {
    if (this._canUseShared() && this._scrollview)
      return this._scrollview.pinToEnd() === true;
    return false;
  }

  showLatestFrames() {
    if (this._canUseShared() && this._scrollview)
      return this._scrollview.showLatestFrames();
    let latestStart = Math.max(0, this._frames.length - MAX_RENDERED_FRAMES);
    if (latestStart === this._windowStart)
      return false;

    this.syncFrames(this._frames, this._appState, { windowStart: latestStart, animate: false });
    return true;
  }

  _resolveWindow(options = {}) {
    let frames = this._frames;
    let max = Number.isInteger(options.maxRendered) && options.maxRendered > 0
      ? Math.min(options.maxRendered, MAX_TOTAL_RENDERED_FRAMES)
      : MAX_RENDERED_FRAMES;

    let start;
    if (options.followLatest === true) {
      start = Math.max(0, frames.length - max);
    } else if (Number.isInteger(options.windowStart)) {
      start = Math.min(Math.max(0, options.windowStart), Math.max(0, frames.length - 1));
    } else if (this._windowStartFrameID) {
      let index = frames.findIndex((frame) => frame?.id === this._windowStartFrameID);
      start = index >= 0 ? index : Math.max(0, frames.length - max);
    } else {
      start = Math.max(0, frames.length - max);
    }

    let end = Math.min(frames.length, start + max);
    return { start, end };
  }

  _isAtBottom() {
    let list = this.frameList;
    if (!list)
      return true;

    return list.scrollHeight - list.scrollTop - list.clientHeight <= 50;
  }

  _markProgrammaticScroll() {
    let app = this.closest?.('kikx-app');
    if (app)
      app._ignoreFrameScrollUntil = Date.now() + 200;
  }

  _scrollToBottom() {
    let list = this.frameList;
    if (!list)
      return;
    this._markProgrammaticScroll();
    markFrameListProgrammaticWrite(list, 220);
    list.scrollTop = Math.max(0, list.scrollHeight - list.clientHeight);
  }

  _render() {
    guardClientOperation('kikx-chat-view.render', () => {
      if (this._mode === 'mini') {
        this._renderMini();
        return;
      }

      this._renderFull();
    });
  }

  _canUseShared() {
    return typeof customElements !== 'undefined'
      && customElements.get('aeor-scrollview')
      && typeof ResizeObserver === 'function';
  }

  _renderFull() {
    if (this._canUseShared()) {
      this._renderFullShared();
      return;
    }
    countRebuild('chatView');
    this.textContent = '';
    this.classList.add('kikx-chat-view--full');
    this.classList.remove('kikx-chat-view--mini');
    this.setAttribute('role', 'list');

    if (this._frames.length === 0) {
      let empty = document.createElement('div');
      empty.className = 'kikx-thread__empty';
      let message = document.createElement('p');
      message.textContent = 'No messages yet.';
      empty.appendChild(message);
      this.appendChild(empty);
      return;
    }

    let list = document.createElement('div');
    list.className = 'kikx-frame-list';
    list.setAttribute('role', 'list');
    let stream = document.createElement('div');
    stream.className = 'kikx-frame-stream';
    let window = this._resolveWindow(Number.isInteger(this._pendingWindowStart) ? { windowStart: this._pendingWindowStart } : {});
    this._pendingWindowStart = null;
    this._windowStart = window.start;
    this._windowEnd = window.end;
    this._windowStartFrameID = this._frames[window.start]?.id || null;
    for (let frame of this._frames.slice(window.start, window.end))
      stream.appendChild(this._createFrameItem(frame));

    list.appendChild(stream);
    this.appendChild(list);
  }

  _renderFullShared() {
    countRebuild('chatView');
    this.classList.add('kikx-chat-view--full');
    this.classList.remove('kikx-chat-view--mini');
    this.setAttribute('role', 'list');
    if (this._frames.length === 0) {
      this.textContent = '';
      this._scrollview = null;
      let empty = document.createElement('div');
      empty.className = 'kikx-thread__empty';
      let message = document.createElement('p');
      message.textContent = 'No messages yet.';
      empty.appendChild(message);
      this.appendChild(empty);
      return;
    }
    if (!this._scrollview)
      this._scrollview = new KikxChatScrollView({
        host: this,
        pageSize: MAX_RENDERED_FRAMES,
        createFrameItem: (frame) => this._createFrameItem(frame),
        getAppState: () => this._appState,
      });
    // A full repaint is common during startup and filter changes. Reusing a
    // connected scrollview for the same session/filter keeps its page source,
    // in-flight requests and mounted pages; remounting it issued every visible
    // page request twice.
    let pageKey = this._pageContext?.key || '';
    let scrollKey = this._scrollview.pageContext?.key || '';
    if (this._scrollview.element?.isConnected && pageKey === scrollKey)
      this._scrollview.syncFrames(this._frames, this._appState);
    else
      this._scrollview.mount(this._frames, this._pageContext);
    this._windowStart = this._scrollview.windowStart;
    this._windowEnd = this._scrollview.windowEnd;
    this._windowStartFrameID = this._frames[this._windowStart]?.id || null;
    this._applyDeferredLatestPin();
  }

  _syncMiniFrames() {
    let stream = this._miniScaler?.querySelector?.('.kikx-frame-stream') || this.frameStream;
    if (!stream) {
      this._renderMini();
      return { insertedNew: false };
    }

    let frames = miniPreviewFrames(this._frames);
    let existingByID = new Map();
    for (let item of Array.from(stream.children).filter((node) => node.matches?.('kikx-frame-item[data-frame-id]')))
      existingByID.set(item.dataset.frameId, item);

    let cursor = stream.firstElementChild;
    let insertedNew = false;
    for (let frame of frames) {
      let item = existingByID.get(frame.id);
      if (!item) {
        item = guardClientOperation('kikx-chat-view.createMiniFrameItem', () => this._createFrameItem(frame), {
          frameID: frame.id,
          frameType: frame.type,
        });
        if (!item)
          continue;
        insertedNew = true;
      } else {
        existingByID.delete(frame.id);
        guardClientOperation('kikx-chat-view.updateMiniFrameItem', () => {
          item.updateFrame(frame, this._appState);
        }, { frameID: frame.id, frameType: frame.type });
      }

      if (item === cursor)
        cursor = cursor.nextElementSibling;
      else
        stream.insertBefore(item, cursor);
    }

    for (let stale of existingByID.values())
      stale.remove();

    this._windowStart = 0;
    this._windowEnd = frames.length;
    this._windowStartFrameID = frames[0]?.id || null;
    return { insertedNew };
  }

  _renderMini() {
    countRebuild('chatView');
    this.textContent = '';
    this.classList.add('kikx-chat-view--mini');
    this.classList.remove('kikx-chat-view--full');
    this.setAttribute('aria-hidden', 'true');

    // Render the real chat thread (same DOM as full mode) inside a scaler that
    // is sized to the design dimensions and scaled down to fit the card.
    let scaler = document.createElement('div');
    scaler.className = 'kikx-chat-view__scaler';
    // A preview is a picture, not a control surface. CSS already makes the
    // subtree non-hit-testable, but `inert` also takes the preview out of the
    // tab order and the accessibility tree, which is what keeps a card reading
    // as one click target rather than a small interactive thread.
    scaler.setAttribute('inert', '');
    scaler.style.setProperty('--kikx-mini-design-width', `${MINI_DESIGN_WIDTH}px`);
    scaler.style.setProperty('--kikx-mini-design-height', `${MINI_DESIGN_HEIGHT}px`);

    let list = document.createElement('div');
    list.className = 'kikx-frame-list';
    let stream = document.createElement('div');
    stream.className = 'kikx-frame-stream';
    for (let frame of miniPreviewFrames(this._frames))
      stream.appendChild(this._createFrameItem(frame));

    list.appendChild(stream);
    scaler.appendChild(list);
    this.appendChild(scaler);

    this._miniScaler = scaler;
    this._applyMiniScale();
  }

  _applyMiniScale() {
    if (this._mode !== 'mini' || !this._miniScaler)
      return;

    let rect = this.getBoundingClientRect();
    let scale = miniScale({ containerWidth: rect.width, containerHeight: rect.height });
    if (scale > 0)
      this._miniScaler.style.setProperty('--kikx-mini-scale', String(scale));
  }

  _createFrameItem(frame) {
    let item = document.createElement('kikx-frame-item');
    item.updateFrame(frame, this._appState);
    return item;
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('kikx-chat-view'))
  customElements.define('kikx-chat-view', KikxChatView);
