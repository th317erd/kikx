'use strict';

// The NON-paged frame source for KikxChatScrollView — the local-array twin of
// KikxThreadPageSource (small windows with no server paging). Extracted from
// kikx-chat-scrollview at the 800-line hard cap; the symmetry is deliberate:
// one file per source flavor.
//
// Same item shape ({ key, index, frame }) on both paths, so the scrollview's
// keyed identity contract (filter-system rule 4) is identical here: `matches`
// lets a reset drop rejected frames instantly instead of at re-projection
// (view-scope first-paint invariant — never paint an excluded frame).

import { frameMatchesWindowFilters } from '../../shared/frame-window-filters.mjs';
import { pageCount } from './kikx-page-context.mjs';

export function createLocalFrameSource({ frames, pageSize, createFrameItem, getAppState }) {
  return {
    pageSize,
    totalItems: frames.length,
    totalPages: pageCount(frames, pageSize),
    pageToken: (index) => String(index),
    loadPage: async ({ start, end }) => ({
      start,
      end,
      items: frames.slice(start, end).map((frame, index) => ({
        key: frame.id,
        index: start + index,
        frame,
      })),
    }),
    renderItem: (item) => createFrameItem(item.frame),
    estimatePageHeight: () => Math.max(2400, pageSize * 160),
    matches: (item) => frameMatchesWindowFilters(
      item?.frame,
      getAppState?.()?.frameFilters ?? null,
      getAppState?.()?.sessionSearch ?? '',
    ),
  };
}
