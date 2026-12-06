'use strict';

// Frame-list anchor capture/restore, extracted from kikx-chat-scrollview.mjs
// when that file crossed the 800-line hard cap (the fix (b) estate arc).
// Scroll doctrine: a filter change keeps the reader where they were — capture
// the nearest frame identity + offset, restore by order (nearest clamp, never
// a bottom fallback).

import { frameItemTopWithinList } from './frame-scroll-anchor.mjs';
import { markFrameListProgrammaticWrite } from './frame-scroll-programmatic.mjs';

export function captureFilterAnchor(frameList) {
  if (!frameList)
    return null;
  let listTop = frameList.getBoundingClientRect().top;
  let items = [ ...frameList.querySelectorAll('kikx-frame-item[data-frame-id]') ];
  let item = items.find((candidate) => candidate.getBoundingClientRect().bottom > listTop);
  if (!item)
    return null;

  let order = Number(item._frame?.order);
  return {
    order: Number.isFinite(order) ? order : null,
    offset: item.getBoundingClientRect().top - listTop,
  };
}

export function restoreFilterAnchor(frameList, anchor) {
  if (!frameList || !anchor)
    return false;

  let items = [ ...frameList.querySelectorAll('kikx-frame-item[data-frame-id]') ];
  if (items.length === 0 || !Number.isFinite(anchor.order))
    return false;

  let ordered = items
    .map((item) => ({ item, order: Number(item._frame?.order) }))
    .filter((entry) => Number.isFinite(entry.order))
    .sort((left, right) => left.order - right.order);
  if (ordered.length === 0)
    return false;

  let candidate = ordered.find((entry) => entry.order >= anchor.order) || ordered.at(-1);
  let listTop = frameList.getBoundingClientRect().top;
  let target = frameItemTopWithinList(frameList, candidate.item) - anchor.offset;
  let max = Math.max(0, frameList.scrollHeight - frameList.clientHeight);
  markFrameListProgrammaticWrite(frameList, 220);
  frameList.scrollTop = Math.min(Math.max(0, target), max);
  return true;
}

export function captureVisibleFrameAnchor(frameList) {
  if (!frameList)
    return null;
  let listRect = frameList.getBoundingClientRect();
  let item = [ ...frameList.querySelectorAll('kikx-frame-item[data-frame-id]') ]
    .find((candidate) => {
      let rect = candidate.getBoundingClientRect();
      return rect.bottom > listRect.top && rect.top < listRect.bottom;
    });
  if (!item)
    return null;
  return {
    frameID: item.dataset.frameId,
    offset: item.getBoundingClientRect().top - listRect.top,
  };
}
