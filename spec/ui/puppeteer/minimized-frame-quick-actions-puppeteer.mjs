'use strict';

// Owner report (annotated screenshot 2026-12-25): minimized compact tool frames
// (pwd/git/wc/Question List) are expandable (they show DETAILS) but had no
// Quick-Actions side-menu with Expand on hover. The expand button was already
// built; an old `.kikx-frame--minimized .kikx-frame__quick-actions { display:
// none }` rule hid the whole rail. This real-browser regression pins the rail
// visible on a minimized row and proves its Expand button opens the disclosure.

import test from 'node:test';
import assert from 'node:assert/strict';

import puppeteer from 'puppeteer-core';

import { findChromeExecutable, startStagehandUIServer, waitForScrollviewSettled } from '../stagehand/stagehand-test-utils.mjs';

const SESSION = 'session_minqa';

function shellFrame(id, order, command) {
  const timestamp = 1793328600000000 + order * 1000000;
  return {
    id,
    type: 'ShellToolFrame',
    sessionID: SESSION,
    interactionID: `mqa_i_${order}`,
    authorType: 'agent',
    authorID: 'agent_1',
    authorDisplayName: 'MiMo',
    hidden: false,
    deleted: false,
    order,
    timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    content: {
      toolName: 'exec',
      phase: 'result',
      status: 'success',
      input: { command },
      message: '',
      inline: true,
      stored: true,
      sizeBytes: 1024,
      resultType: 'object',
      format: 'json',
    },
  };
}

test('Puppeteer: a minimized expandable frame shows Quick-Actions with a working Expand action', async (t) => {
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('Puppeteer minimized quick-actions coverage requires Chrome');
    return;
  }

  const fixture = await startStagehandUIServer({
    sessions: [ { id: SESSION, title: 'Minimized Quick Actions', messageCount: 4 } ],
    agents: [ { id: 'agent_1', name: 'MiMo', pluginID: 'test-agent', enabled: true } ],
  });
  fixture.frameRuntime.framesBySessionID.set(SESSION, [
    shellFrame('mqa_tool_1', 50, 'pwd'),
    shellFrame('mqa_tool_2', 51, 'git status --short'),
  ]);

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
    await page.goto(`${fixture.baseURL}/?session=${SESSION}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForSelector('kikx-frame-item[data-frame-id="mqa_tool_1"]', { timeout: 15000 });
    await waitForScrollviewSettled(page);

    await page.hover('kikx-frame-item[data-frame-id="mqa_tool_1"]');
    await new Promise((resolve) => setTimeout(resolve, 200));

    let visible = await page.evaluate(() => {
      const item = document.querySelector('kikx-frame-item[data-frame-id="mqa_tool_1"]');
      const rail = item?.querySelector('.kikx-frame__quick-actions');
      const expand = item?.querySelector('.kikx-frame__quick-action--expand-collapse');
      const railStyle = rail ? getComputedStyle(rail) : null;
      const railRect = rail?.getBoundingClientRect();
      return {
        minimized: item?.classList.contains('kikx-frame--minimized') ?? null,
        railPresent: Boolean(rail),
        railDisplay: railStyle?.display ?? null,
        railOpacity: railStyle?.opacity ?? null,
        railVisibility: railStyle?.visibility ?? null,
        railWidth: Math.round(railRect?.width ?? 0),
        railHeight: Math.round(railRect?.height ?? 0),
        expandPresent: Boolean(expand),
        expandWidth: Math.round(expand?.getBoundingClientRect().width ?? 0),
      };
    });

    assert.equal(visible.minimized, true, 'the row must still be in minimized mode');
    assert.equal(visible.railPresent, true, 'minimized rows must carry the quick-actions rail');
    assert.notEqual(visible.railDisplay, 'none', `rail must be displayed on hover; display=${visible.railDisplay}`);
    assert.equal(visible.railVisibility, 'visible');
    assert.equal(visible.railOpacity, '1');
    assert.ok(visible.railWidth > 0 && visible.railHeight > 0, 'hovered rail must have a hit-testable box');
    assert.equal(visible.expandPresent, true, 'minimized expandable frames must carry the Expand quick action');
    assert.ok(visible.expandWidth > 0, 'Expand quick action must have a visible hit box');

    await page.click('kikx-frame-item[data-frame-id="mqa_tool_1"] .kikx-frame__quick-action--expand-collapse');
    await new Promise((resolve) => setTimeout(resolve, 250));

    let after = await page.evaluate(() => {
      const item = document.querySelector('kikx-frame-item[data-frame-id="mqa_tool_1"]');
      const details = item?.querySelector('details.kikx-frame__compact');
      return {
        open: details?.open ?? null,
        bodyHeight: Math.round(details?.querySelector('.kikx-frame__compact-body')?.getBoundingClientRect().height ?? 0),
      };
    });

    assert.equal(after.open, true, 'the Expand quick action must open the compact disclosure');
    assert.ok(after.bodyHeight > 0, 'opening must reveal the compact body');
  } finally {
    await browser.close().catch(() => {});
    await fixture.close?.();
  }
});
