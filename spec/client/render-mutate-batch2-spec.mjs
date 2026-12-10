'use strict';

// RENDER-MUTATE CAMPAIGN — batch 2 (owner order: every component, every
// mutation): kikx-frame-item mutations + the bottom-pin/anchor contracts
// behind "the view never stays where I put it".

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { installDom } = await import('./support/mini-dom.mjs');
installDom();

const { snapshot, userState, assertPersisted, assertUserState } = await import('./render-mutate-support.mjs');
const { KikxFrameItem } = await import('../../src/client/components/kikx-frame-item.mjs');
const { isFrameListNearBottom, restoreFrameListScroll } =
  await import('../../src/client/components/kikx-frame-scroll-bottom.mjs');
const { captureVisibleFrameAnchor, restoreFrameListAnchor } =
  await import('../../src/client/components/kikx-frame-list-anchors.mjs');

function progressFrame(overrides = {}) {
  return {
    id: 'f1', type: 'AgentProgress', sessionID: 's1',
    content: { summary: 'Coordinator stepping through phase two.', text: 'long body' },
    read_at: 0, hidden: false, deleted: false,
    ...overrides,
  };
}

function mountItem(frame) {
  const item = new KikxFrameItem();
  item._appState = {};
  item.updateFrame(frame, item._appState);
  return item;
}

// ---------------- kikx-frame-item: one test per mutation -----------------

test('item mutate: read_at 0->ts keeps every node identity (Dismiss flips in place)', () => {
  const item = mountItem(progressFrame());
  const before = snapshot(item);

  item.updateFrame(progressFrame({ read_at: Date.now() }), item._appState);

  assertPersisted(before, snapshot(item), { label: 'item read_at' });
});

test('item mutate: priority normal->high keeps identity', () => {
  const item = mountItem(progressFrame());
  const before = snapshot(item);

  item.updateFrame(progressFrame({ priority: 'high' }), item._appState);

  assertPersisted(before, snapshot(item), { label: 'item priority' });
});

test('item mutate: content summary change patches the child, keeps identity', () => {
  const item = mountItem(progressFrame());
  const before = snapshot(item);

  item.updateFrame(progressFrame({ content: { summary: 'A NEW summary line', text: 'long body' } }), item._appState);

  assertPersisted(before, snapshot(item), { label: 'item summary' });
  assert.match(item.textContent, /A NEW summary line/, 'the new summary is visible');
});

test('item mutate: the EXACT live bug — no-op refresh with Details open inside the child', () => {
  const item = mountItem(progressFrame());
  const details = item.querySelector('details');
  assert.ok(details, 'the update child exposes a details element');
  details.open = true;

  const before = snapshot(item);
  const usBefore = userState(item);

  item.updateFrame(progressFrame(), item._appState);

  assertPersisted(before, snapshot(item), { label: 'item no-op refresh' });
  assertUserState(usBefore, userState(item), { label: 'item no-op refresh' });
});

// ---------------- bottom-pin + anchor contracts --------------------------

function fakeList({ top = 0, height = 5000, client = 500 } = {}) {
  return {
    scrollTop: top, scrollHeight: height, clientHeight: client,
    className: 'aeor-scrollview__viewport kikx-frame-list',
    getBoundingClientRect: () => ({ top: 0, bottom: 500, left: 0, right: 1000, width: 1000, height: 500 }),
    querySelectorAll: () => [],
    querySelector: () => null,
    ownerDocument: { defaultView: { getComputedStyle: () => ({ getPropertyValue: () => '0px' }) } },
  };
}

test('pin detection: near-bottom within 120px counts as pinned; mid-list does not', () => {
  const app = { querySelector: () => null };
  const atBottom = fakeList({ top: 4500, height: 5000, client: 500 });
  const midList = fakeList({ top: 1000, height: 5000, client: 500 });

  assert.equal(isFrameListNearBottom(app, atBottom), true, 'gap 0 = pinned');
  assert.equal(isFrameListNearBottom(app, midList), false, 'mid-list = NOT pinned');
});

test('restoreFrameListScroll puts a non-pinned view back where it was, not at the bottom', () => {
  const list = fakeList({ top: 1000 });
  restoreFrameListScroll({ querySelector: () => list }, { frameListScrollTop: 1000, frameListScrollHeight: 5000 });

  assert.equal(list.scrollTop, 1000, 'a mid-list position survives the restore (owner: never snap me to the bottom)');
});

test('anchor capture: the visible frame id + its viewport offset are recorded', () => {
  const list = fakeList({ top: 2000 });
  const item = {
    dataset: { frameId: 'f_anchor' },
    getBoundingClientRect: () => ({ top: 100, bottom: 300 }),
  };
  list.querySelectorAll = (sel) => (String(sel).includes('data-frame-id') ? [item] : []);

  const anchor = captureVisibleFrameAnchor(list);
  assert.ok(anchor, 'captured');
  assert.equal(anchor.frameID, 'f_anchor', 'the visible frame is the anchor');
  assert.equal(anchor.offset, 100, 'offset = item top relative to the viewport top');
});

test('capture with no visible anchor returns null (never throws)', () => {
  const list = fakeList({ top: 777 });
  const anchor = captureVisibleFrameAnchor(list);
  assert.equal(anchor, null, 'no items in view = no anchor');
});
