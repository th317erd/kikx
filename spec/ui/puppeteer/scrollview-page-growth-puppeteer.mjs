'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';
import puppeteer from 'puppeteer-core';
import { findChromeExecutable, startStagehandUIServer, waitForScrollviewSettled } from '../stagehand/stagehand-test-utils.mjs';

// Owner report (2026-12-19, Vetro session on :3001): "Connected" but no frames
// arrive for hours. Live-DOM measurement of that tab: the scrollview element's
// `_pages`/`_totalPages` stayed at the page count from MOUNT TIME (2-4 pages)
// while the session grew to 98 pages — `pageSource.totalPages` grew, but the
// element's page array never did. `_flushPendingLiveFrames()` then targets
// `pages[lastPage]` = undefined, `preloadPage(lastPage)` clamps to the OLD last
// page (already loaded), and every live frame parks in `_pendingLiveFrames`
// forever (measured: 574 queued) while the DOM stays frozen on old messages.
//
// Contract: when the session's page count grows after mount (frames appended
// server-side + a frames-window refresh that reports the new total), the
// scrollview must grow its page registry and render the live frames.

const SESSION = 'session_page_growth';

function frame(id, order, text) {
  const timestamp = 1793328600000000 + order * 1000000;
  return {
    id,
    type: 'UserMessage',
    sessionID: SESSION,
    interactionID: `pg_i_${order}`,
    authorType: 'user',
    authorID: 'owner',
    authorDisplayName: 'Wyatt',
    hidden: false,
    deleted: false,
    order,
    timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    content: { text },
  };
}

test('Puppeteer: a session growing past its mounted page count keeps rendering live frames', async (t) => {
  const chromePath = findChromeExecutable();
  if (!chromePath) { t.skip('Puppeteer page-growth coverage requires Chrome'); return; }

  // 240 frames = 2 pages at pageSize 120. Mount here.
  const frames = [];
  for (let order = 1; order <= 240; order++)
    frames.push(frame(`g${order}`, order, `Message ${order}`));

  const fixture = await startStagehandUIServer({
    sessions: [ { id: SESSION, title: 'Page Growth', messageCount: frames.length } ],
  });
  fixture.frameRuntime.framesBySessionID.set(SESSION, frames);

  const browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: process.env.KIKX_PUPPETEER_HEADLESS === '0' ? false : 'new',
    args: [ '--no-sandbox', '--disable-setuid-sandbox' ],
  });

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.evaluateOnNewDocument(() => {
      sessionStorage.setItem('kikx.auth.session', JSON.stringify({ token: 't', refresh_token: 'r', expires_at: Date.now() + 86_400_000 }));
    });
    await page.goto(`http://127.0.0.1:${new URL(fixture.baseURL).port}/?session=${SESSION}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForSelector('.kikx-thread-scrollview', { timeout: 15000 });
    await waitForScrollviewSettled(page);

    const baseline = await page.evaluate(() => {
      const sv = document.querySelector('kikx-chat-view')?._scrollview;
      return {
        pages: sv?.element?.pages?.length ?? -1,
        loaded: sv?.pageSource?.totalPages ?? -1,
        totalRaw: sv?.pageSource?.totalRawFrames ?? -1,
      };
    });
    assert.equal(baseline.pages, 2, 'mount with 240 frames must create exactly 2 pages');
    assert.equal(baseline.loaded, 2, 'pageSource starts at 2 pages');

    // The session grows after mount: 300 more frames → 540 total = 5 pages.
    for (let order = 241; order <= 540; order++)
      frames.push(frame(`g${order}`, order, `Message ${order}`));

    // A frames-window refresh (what the reconnect resync does) reports the new
    // total and merges the newest tail frames into the client window.
    await page.evaluate(async (sessionID) => {
      await document.querySelector('kikx-app')._loadFrames(sessionID, { merge: true });
    }, SESSION);

    // The tail page (index 4) must exist and the newest frame must render.
    await page.waitForFunction(() => (
      document.querySelector('kikx-frame-item[data-frame-id="g540"]')
    ), { timeout: 15000 }).catch(() => {});

    const after = await page.evaluate(() => {
      const sv = document.querySelector('kikx-chat-view')?._scrollview;
      const item = document.querySelector('kikx-frame-item[data-frame-id="g540"]');
      return {
        pages: sv?.element?.pages?.length ?? -1,
        loaded: sv?.pageSource?.totalPages ?? -1,
        pending: sv?._pendingLiveFrames?.size ?? -1,
        lastDomId: [...document.querySelectorAll('kikx-frame-item')].at(-1)?.dataset?.frameId || null,
        hasNewest: !!item,
      };
    });

    assert.equal(after.loaded, 5, 'the grown session must have 5 source pages');
    assert.ok(after.pages >= 5, `the scrollview element page registry must grow with the source (got ${after.pages} pages)`);
    assert.equal(after.pending, 0, 'no live frame may stay parked in _pendingLiveFrames after the page count grows');
    assert.equal(after.hasNewest, true, 'the newest live frame (g540) must render in the DOM');
  } finally {
    await browser.close();
    await fixture.close?.();
  }
});
