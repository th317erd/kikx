'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';

import puppeteer from 'puppeteer-core';

import { findChromeExecutable, startStagehandUIServer, waitForScrollviewSettled } from '../stagehand/stagehand-test-utils.mjs';

// Owner report (2026-16-16, item 1): tool messages in the Avatar session show
// NEITHER a summary NOR an expandable Details section — he linked
// 99d61526 (a ShellToolFrame/exec result). Live-DOM measurement on kikx3:
// the disclosure exists but `.kikx-frame--minimized .kikx-frame__compact {
// display: none }` computes it to 0x0 (and `list-style-type:none` kills the
// native marker), so all that renders is the bare meta pill ("Avatar ssh").
// The old design was click-the-header-to-reveal; the owner's ruling is that
// every tool frame must simply SHOW a summary row + a working expander.
// Contract asserted here: minimized tool frames keep the disclosure visible
// (non-zero height) and it opens on click.

const SESSION = 'session_minvis';

function execFrame(id, order, command) {
  const timestamp = 1793328600000000 + order * 1000000;
  return {
    id,
    type: 'ShellToolFrame',
    sessionID: SESSION,
    interactionID: `mv_i_${order}`,
    authorType: 'agent',
    authorID: 'agent_1',
    authorDisplayName: 'Avatar',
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
      sizeBytes: 2910,
      resultType: 'object',
      format: 'json',
    },
  };
}

test('Puppeteer: minimized tool frames SHOW a summary row + expandable Details', async (t) => {
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('Puppeteer minimized-details coverage requires Chrome');
    return;
  }

  const fixture = await startStagehandUIServer({
    sessions: [ { id: SESSION, title: 'Minimized Details', messageCount: 20 } ],
    agents: [ { id: 'agent_1', name: 'Avatar', pluginID: 'test-agent', enabled: true } ],
  });
  fixture.frameRuntime.framesBySessionID.set(SESSION, [
    ...Array.from({ length: 19 }, (_value, index) => ({
      id: `m_${index + 1}`,
      type: 'AgentMessage',
      sessionID: SESSION,
      interactionID: `mv_m_${index + 1}`,
      authorType: 'agent',
      authorID: 'agent_1',
      authorDisplayName: 'Avatar',
      hidden: false,
      deleted: false,
      order: index + 1,
      timestamp: 1793328600000000 + (index + 1) * 1000000,
      createdAt: 1793328600000000 + (index + 1) * 1000000,
      updatedAt: 1793328600000000 + (index + 1) * 1000000,
      content: { text: `Message ${index + 1}: ${'words '.repeat(6)}` },
    })),
    execFrame('tool_1', 50, "ssh -o BatchMode=yes wyatt-desktop 'sudo -n nmcli con up DarkCell2'"),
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
    await page.goto(`http://127.0.0.1:${new URL(fixture.baseURL).port}/?session=${SESSION}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForSelector('kikx-frame-item[data-frame-type="ShellToolFrame"]', { timeout: 15000 });
    await waitForScrollviewSettled(page);

    const state = () => page.evaluate(() => {
      const item = document.querySelector('kikx-frame-item[data-frame-type="ShellToolFrame"]');
      const details = item?.querySelector('details.kikx-frame__compact');
      const row = item?.querySelector('.kikx-frame__compact-summary');
      const cd = details ? getComputedStyle(details) : null;
      return {
        minimized: item?.classList.contains('kikx-frame--minimized') ?? null,
        present: !!details,
        display: cd?.display ?? null,
        detailsH: details ? Math.round(details.getBoundingClientRect().height) : null,
        rowH: row ? Math.round(row.getBoundingClientRect().height) : null,
        open: details?.open ?? null,
        summaryText: row?.textContent?.replace(/\s+/g, ' ').trim().slice(0, 160) ?? null,
        bodyAfterOpen: null,
      };
    });

    let s = await state();
    assert.equal(s.present, true, 'the compact disclosure must exist');
    assert.notEqual(s.display, 'none', `the disclosure must be VISIBLE for a minimized tool frame (the owner sees a bare pill today; display=${s.display})`);
    assert.ok((s.detailsH ?? 0) > 0, `the disclosure must have non-zero height (h=${s.detailsH})`);
    assert.ok((s.rowH ?? 0) > 0, `the summary row must be visible (h=${s.rowH})`);
    assert.ok(s.summaryText && s.summaryText.length > 0, `the summary row must carry text (got ${JSON.stringify(s.summaryText)})`);

    // The expander must actually work: clicking the summary row opens the body.
    await page.evaluate(() => {
      const details = document.querySelector('kikx-frame-item[data-frame-type="ShellToolFrame"] details.kikx-frame__compact');
      details.querySelector('summary').click();
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
    s = await state();
    assert.equal(s.open, true, 'clicking the summary row must open the disclosure');
    s.bodyAfterOpen = await page.evaluate(() => {
      const details = document.querySelector('kikx-frame-item[data-frame-type="ShellToolFrame"] details.kikx-frame__compact');
      return details?.textContent?.replace(/\s+/g, ' ').length ?? 0;
    });
    assert.ok(s.bodyAfterOpen > 0, 'opening must reveal the details body (output/arguments)');
  } finally {
    await browser.close();
    await fixture.close?.();
  }
});
