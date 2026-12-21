'use strict';

// One-off live check: does a REAL browser actually FETCH and DECODE the character
// sheet, and does a real progress frame produce the right cell?
//
// The unit and puppeteer specs prove the computed CSS is correct. They do not
// prove the PNG is reachable from the page or that it decodes — a sprite can
// carry a perfect background-position and still show nothing because the URL
// 404s. This closes that gap against the live static route.

import { chromium } from 'playwright';

import { findChromeExecutable, startStagehandUIServer } from '../spec/ui/stagehand/stagehand-test-utils.mjs';

const chromePath = findChromeExecutable();
if (!chromePath) {
  console.log('SKIP no chrome');
  process.exit(0);
}

const fixture = await startStagehandUIServer({
  sessions: [ { id: 'session_1', title: 'Sheet', messageCount: 0 } ],
});
const browser = await chromium.launch({
  headless: true,
  executablePath: chromePath,
  chromiumSandbox: false,
  args: [ '--no-sandbox', '--disable-setuid-sandbox' ],
});

try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.addInitScript(() => {
    sessionStorage.setItem('kikx.auth.session', JSON.stringify({
      token: 'playwright-test-token',
      refresh_token: 'playwright-test-refresh',
    }));
  });

  const sheetResponses = [];
  page.on('response', (response) => {
    if (response.url().includes('emotion-tiles.png')) {
      sheetResponses.push({
        url: response.url(),
        status: response.status(),
        type: response.headers()['content-type'],
        length: response.headers()['content-length'],
      });
    }
  });

  await page.goto(`${fixture.baseURL}/`, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForSelector('kikx-session-card', { timeout: 15000 });
  await page.locator('kikx-session-card').first().locator('article.kikx-session-card').click();
  await page.waitForTimeout(400);

  const sessionID = await page.evaluate(() => document.querySelector('kikx-app')?._state?.selectedSessionID);

  await page.evaluate(({ sessionID }) => {
    const app = document.querySelector('kikx-app');
    app._onRuntimeEvent({
      data: JSON.stringify({
        type: 'frame.phantom',
        sessionID,
        frame: {
          id: 'progress_1',
          sessionID,
          type: 'AgentProgress',
          authorType: 'agent',
          authorID: 'agent_1',
          authorDisplayName: 'Zav',
          content: { text: 'working', mood: 1, moodWord: 'Happy', status: 'progress' },
        },
      }),
    });
  }, { sessionID });

  await page.waitForTimeout(700);

  const probe = await page.evaluate(async () => {
    const sprite = document.querySelector('.kikx-thinking-brain__sprite');
    if (!sprite)
      return { sprite: false };

    const style = getComputedStyle(sprite);
    const match = /url\("?([^")]+)"?\)/.exec(style.backgroundImage || '');
    const url = match ? match[1] : '';
    const box = sprite.getBoundingClientRect();

    let loaded = false;
    let width = 0;
    let height = 0;
    let error = '';
    if (url) {
      try {
        const image = new Image();
        await new Promise((resolve, reject) => {
          image.onload = resolve;
          image.onerror = () => reject(new Error('decode failed'));
          image.src = url;
        });
        loaded = true;
        width = image.naturalWidth;
        height = image.naturalHeight;
      } catch (issue) {
        error = issue.message;
      }
    }

    return {
      sprite: true,
      emotion: sprite.dataset.emotion || '',
      url,
      backgroundSize: style.backgroundSize,
      backgroundPosition: style.backgroundPosition,
      backgroundRepeat: style.backgroundRepeat,
      animation: style.animationName,
      box: { w: Math.round(box.width), h: Math.round(box.height) },
      loaded,
      width,
      height,
      error,
    };
  });

  console.log(JSON.stringify({ sheetResponses, probe }, null, 2));

  const ok = probe.sprite
    && probe.loaded
    && probe.width === 896
    && probe.height === 896
    && sheetResponses.some((entry) => entry.status === 200 && entry.type === 'image/png');

  console.log(ok ? 'LIVE_SHEET_OK' : 'LIVE_SHEET_FAILED');
  process.exit(ok ? 0 : 1);
} finally {
  await browser.close().catch(() => {});
  await fixture.close();
}
