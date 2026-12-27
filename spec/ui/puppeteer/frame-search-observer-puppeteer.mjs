'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';
import puppeteer from 'puppeteer-core';
import { findChromeExecutable, startStagehandUIServer } from '../stagehand/stagehand-test-utils.mjs';

function messageFrame(index, timestamp) {
  return {
    id: `search_msg_${index}`,
    type: 'AgentMessage',
    sessionID: 'session_search',
    authorType: 'agent',
    authorID: 'agent_1',
    authorDisplayName: 'Zav',
    timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    order: index + 1,
    hidden: false,
    deleted: false,
    content: { status: 'complete', text: `Message ${index}\nbody text `.repeat(8) },
  };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('Puppeteer binds a search observer to every mounted frame item after scrolling with a query active (U2)', async (t) => {
  let chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('Puppeteer search observer coverage requires Chrome');
    return;
  }

  const FRAME_COUNT = 600;
  let fixture = await startStagehandUIServer({
    sessions: [ { id: 'session_search', title: 'Search Observer', messageCount: FRAME_COUNT } ],
  });
  let timestamp = 1781035260000000;
  fixture.frameRuntime.framesBySessionID.set(
    'session_search',
    Array.from({ length: FRAME_COUNT }, (_value, index) => messageFrame(index, timestamp + index * 1000)),
  );

  let browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: 'new',
    args: [ '--no-sandbox', '--disable-setuid-sandbox' ],
  });
  try {
    let page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.evaluateOnNewDocument(() => {
      sessionStorage.setItem('kikx.auth.session', JSON.stringify({ token: 'puppeteer-test-token', refresh_token: 'puppeteer-test-refresh' }));
    });
    await page.goto(`${fixture.baseURL}/?session=session_search`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForSelector('kikx-frame-item', { timeout: 20000 });
    await delay(800);

    let input = await page.$('.kikx-session-search input');
    await input.click();
    await page.keyboard.type('Message');
    await delay(1200);

    let before = await page.evaluate(() => {
      let items = [ ...document.querySelectorAll('.kikx-frame-list kikx-frame-item') ];
      return {
        items: items.length,
        observers: items.filter((item) => Boolean(item._searchObserver)).length,
      };
    });
    assert.ok(before.items > 0, 'search-active view mounts frame items');
    assert.equal(before.observers, before.items, 'all items mounted while search is active have observers');

    let box = await page.evaluate(() => {
      let rect = document.querySelector('.kikx-frame-list').getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    await page.mouse.move(box.x, box.y);
    for (let step = 0; step < 50; step++) {
      let atTop = await page.evaluate(() => (document.querySelector('.kikx-frame-list')?.scrollTop ?? 0) <= 2);
      if (atTop)
        break;
      await page.mouse.wheel({ deltaY: -1500 });
      await delay(30);
    }
    await delay(2200);

    let after = await page.evaluate(() => {
      let items = [ ...document.querySelectorAll('.kikx-frame-list kikx-frame-item') ];
      return {
        items: items.length,
        observers: items.filter((item) => Boolean(item._searchObserver)).length,
      };
    });
    assert.ok(after.items > 0, 'scrolling with a query keeps mounted items');
    assert.equal(after.observers, after.items,
      `all ${after.items} mounted items stay observed after scrolling with an active query (got ${after.observers})`);
  } finally {
    await browser.close().catch(() => {});
    await fixture.close().catch(() => {});
  }
});
