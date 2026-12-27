'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';
import puppeteer from 'puppeteer-core';
import { findChromeExecutable, startStagehandUIServer } from '../stagehand/stagehand-test-utils.mjs';

function messageFrame(index, timestamp) {
  return {
    id: `boot_msg_${index}`,
    type: 'AgentMessage',
    sessionID: 'session_boot',
    authorType: 'agent',
    authorID: 'agent_1',
    authorDisplayName: 'Zav',
    timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    order: index + 1,
    hidden: false,
    deleted: false,
    content: { status: 'complete', text: `Message ${index}` },
  };
}

test('Puppeteer: boot fetches client-components once and quick-action rails build lazily (TD3/TD5)', async (t) => {
  let chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('Puppeteer boot performance requires Chrome');
    return;
  }

  const FRAME_COUNT = 30;
  let fixture = await startStagehandUIServer({
    sessions: [ { id: 'session_boot', title: 'Boot Perf', messageCount: FRAME_COUNT } ],
  });
  let timestamp = 1781035260000000;
  fixture.frameRuntime.framesBySessionID.set(
    'session_boot',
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
    let componentRequests = 0;
    page.on('request', (request) => {
      try {
        if (new URL(request.url()).pathname === '/api/v1/client-components')
          componentRequests++;
      } catch (_error) {}
    });
    await page.evaluateOnNewDocument(() => {
      sessionStorage.setItem('kikx.auth.session', JSON.stringify({ token: 'puppeteer-test-token', refresh_token: 'puppeteer-test-refresh' }));
    });
    await page.goto(`${fixture.baseURL}/?session=session_boot`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForSelector('kikx-frame-item', { timeout: 20000 });
    await page.evaluate(() => new Promise((resolve) => {
      if (document.querySelector('kikx-app')?._startupSettled === true)
        resolve();
      else
        document.querySelector('kikx-app')?.addEventListener('kikx-startup-settled', resolve, { once: true });
    }));

    assert.equal(componentRequests, 1, 'boot descriptor fetch and shell load share one /api/v1/client-components request');

    let railsAtRest = await page.evaluate(() => document.querySelectorAll('.kikx-frame-list .kikx-frame__quick-actions').length);
    assert.equal(railsAtRest, 0, 'no quick-action rails are built for unhovered frames (TD5)');

    let first = await page.$('kikx-frame-item');
    await first.hover();
    await new Promise((resolve) => setTimeout(resolve, 150));
    let railsAfterHover = await page.evaluate(() => document.querySelectorAll('.kikx-frame-list .kikx-frame__quick-actions').length);
    assert.ok(railsAfterHover >= 1, 'hovering a frame builds its quick-action rail lazily');
  } finally {
    await browser.close().catch(() => {});
    await fixture.close().catch(() => {});
  }
});
