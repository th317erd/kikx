'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';
import puppeteer from 'puppeteer-core';
import { findChromeExecutable, startStagehandUIServer } from '../stagehand/stagehand-test-utils.mjs';

function frame(id, order, text) {
  let timestamp = 1793328600000000 + order * 1000000;
  return { id, type: 'UserMessage', sessionID: 'session_clear', interactionID: `i${order}`, parentID: null, authorType: 'user', authorID: 'owner', authorDisplayName: 'Wyatt', hidden: false, deleted: false, order, timestamp, createdAt: timestamp, updatedAt: timestamp, content: { text } };
}

test('Puppeteer clearing search does not re-render every previously loaded page', async (t) => {
  let chromePath = findChromeExecutable();
  if (!chromePath) { t.skip('Puppeteer clear-search coverage requires Chrome'); return; }
  let frames = [];
  for (let index = 1; index <= 5000; index++)
    frames.push(frame(`f${index}`, index, index % 100 === 0 ? `target ${index}` : `filler ${index}`));
  let fixture = await startStagehandUIServer({ sessions: [ { id: 'session_clear', title: 'Clear search', messageCount: frames.length } ] });
  fixture.frameRuntime.framesBySessionID.set('session_clear', frames);
  let browser = await puppeteer.launch({ executablePath: chromePath, headless: 'new', args: [ '--no-sandbox', '--disable-setuid-sandbox' ] });
  try {
    let page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.evaluateOnNewDocument(() => sessionStorage.setItem('kikx.auth.session', JSON.stringify({ token: 'clear-token', refresh_token: 'clear-refresh' })));
    await page.goto(`${fixture.baseURL}/?session=session_clear`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForSelector('kikx-frame-item', { timeout: 15000 });
    await new Promise((resolve) => setTimeout(resolve, 800));

    // Move around the session. Under U1 scroll-time eviction, previously
    // visited far pages are evicted instead of accumulating; the loaded set is
    // bounded by the read-ahead band. Clearing search still must not rebuild
    // every page the reader visited.
    for (let pageIndex of [ 0, 5, 10, 15, 20, 25, 30, 35, 38 ]) {
      await page.evaluate((index) => document.querySelector('kikx-chat-view')._scrollview.element.scrollToPage(index, { align: 'start', animate: false }), pageIndex);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    let before = await page.evaluate(() => {
      let scrollview = document.querySelector('kikx-chat-view')._scrollview;
      return { loadedPages: scrollview.element.metrics().loadedPages, mountedItems: scrollview.element.metrics().mountedItems };
    });
    assert.ok(before.loadedPages >= 2 && before.loadedPages <= 7,
      `scroll-time eviction keeps loaded pages inside the read-ahead band (got ${before.loadedPages})`);

    let input = await page.$('.kikx-session-search input');
    await input.click();
    await page.keyboard.type('target');
    await new Promise((resolve) => setTimeout(resolve, 1400));
    let searched = await page.evaluate(() => {
      let scrollview = document.querySelector('kikx-chat-view')._scrollview;
      return { loadedPages: scrollview.element.metrics().loadedPages, mountedItems: scrollview.element.metrics().mountedItems };
    });
    assert.ok(searched.mountedItems < before.mountedItems, 'search did not reduce the mounted frame set');

    await page.click('.kikx-session-search__clear');
    // Measurement is deliberately deferred after a clear (a clear is not a
    // mid-build moment): the post-clear chain converges on the vendor's own
    // 250ms settle tick, loading and measuring the tail band — observed to
    // complete within ~4-6s on a 5000-frame session, not the original 2.6s.
    await new Promise((resolve) => setTimeout(resolve, 6000));

    let cleared = await page.evaluate(() => {
      let scrollview = document.querySelector('kikx-chat-view')._scrollview;
      let metrics = scrollview.element.metrics();
      let input = document.querySelector('.kikx-session-search input');
      let clear = document.querySelector('.kikx-session-search__clear');
      return {
        search: document.querySelector('kikx-app')?._state?.sessionSearch || '',
        inputValue: input?.value ?? null,
        clearHidden: clear?.hidden === true,
        loadedPages: metrics.loadedPages,
        mountedItems: metrics.mountedItems,
        nearBottom: metrics.maxScrollTop - metrics.scrollTop,
        follow: scrollview.element.follow === true,
        lastVisible: [ ...document.querySelectorAll('kikx-frame-item') ].at(-1)?.getAttribute('data-frame-id') || null,
      };
    });

    assert.equal(cleared.search, '', 'search state did not clear');
    assert.equal(cleared.inputValue, '', 'clear button did not clear the search input');
    assert.equal(cleared.clearHidden, true, 'clear button stayed visible after clearing');
    assert.ok(cleared.mountedItems >= 120,
      `clearing search did not restore the visible page content: mounted=${cleared.mountedItems} `
      + `pages=${cleared.loadedPages} lastVisible=${cleared.lastVisible} nearBottom=${Math.round(cleared.nearBottom)} follow=${cleared.follow} searched=${searched.mountedItems} before=${before.mountedItems}/${before.loadedPages}`);
    assert.ok(cleared.mountedItems < 1800, `clearing search mounted too many offscreen frames: ${cleared.mountedItems}`);
    assert.ok(cleared.loadedPages <= 6, `clearing search kept too many offscreen pages loaded: ${cleared.loadedPages}`);
    assert.ok(cleared.follow, 'clearing search did not restore bottom follow');
    assert.ok(cleared.nearBottom <= 2, `clearing search did not pin to the bottom: ${cleared.nearBottom}px away`);
    assert.equal(cleared.lastVisible, 'f5000', 'clearing search did not land on the newest frame');

    // A live/runtime sync may arrive immediately after the clear. The bottom
    // pin must survive that sync, not just the first projection pass.
    await page.evaluate(() => document.querySelector('kikx-app')._syncFrameThread('session_clear', { force: true, preserveScroll: true }));
    // The sync may prefetch pages that finish measuring over the next few frames.
    // Wait for the hold pin to settle rather than sampling one transient frame.
    await page.waitForFunction(() => {
      let scrollview = document.querySelector('kikx-chat-view')._scrollview;
      if (!scrollview?.element)
        return false;
      let metrics = scrollview.element.metrics();
      return metrics.maxScrollTop - metrics.scrollTop <= 2;
    }, { timeout: 2500 });
    let afterSync = await page.evaluate(() => {
      let scrollview = document.querySelector('kikx-chat-view')._scrollview;
      let metrics = scrollview.element.metrics();
      return { nearBottom: metrics.maxScrollTop - metrics.scrollTop, follow: scrollview.element.follow === true };
    });
    assert.ok(afterSync.follow, 'a sync after clearing dropped bottom follow');
    assert.ok(afterSync.nearBottom <= 2, `a sync after clearing left the viewport ${afterSync.nearBottom}px above the bottom`);
  } finally {
    await browser?.close();
    await fixture.close();
  }
});
