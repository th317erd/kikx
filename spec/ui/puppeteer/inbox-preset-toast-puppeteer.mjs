'use strict';

// S5b-test (filter-system §9 / §7; spec seeds 26 + 10): the LIVE toast round
// trip driven by the real sidebar gesture. Module-level red-first was paid
// in 9cb5bb3c (module missing → 3/3 green after); this pins the behavior
// where the owner experiences it:
//   click sidebar Inbox → the exact §7 end-state + exactly ONE Undo toast
//   Undo → byte-identical restore of the seeded noise, toast gone, no loop.

import assert from 'node:assert/strict';
import test from 'node:test';

import puppeteer from 'puppeteer-core';

import { findChromeExecutable, startStagehandUIServer } from '../stagehand/stagehand-test-utils.mjs';
import { normalizeFrameFilters } from '../../../src/client/lib/frame-filters.mjs';

const SESSION = 'toast_session';

function frame(id, type, order, sessionID) {
  return {
    id,
    order,
    type,
    sessionID,
    createdAt: Date.now(),
    content: { text: `${type} frame ${id}` },
  };
}

function readFlatState(page) {
  return page.evaluate(() => {
    const app = document.querySelector('kikx-app');
    return {
      ...app._state.frameFilters,
      q: app._state.sessionSearch,
      filterSurface: app._state.filterSurface,
    };
  });
}

test('sidebar Inbox applies the exact preset with one Undo toast that restores byte-identical', async (t) => {
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('preset toast browser coverage requires Chrome');
    return;
  }

  const fixture = await startStagehandUIServer({
    sessions: [ { id: SESSION, title: 'Toast Session', messageCount: 3 } ],
  });
  t.after(() => fixture.close?.());
  fixture.frameRuntime.framesBySessionID.set(SESSION, [
    frame('t_u1', 'UserMessage', 1, SESSION),
    frame('t_a1', 'AgentMessage', 2, SESSION),
    frame('t_q1', 'Question', 3, SESSION),
  ]);

  const browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: process.env.KIKX_PUPPETEER_HEADLESS === '0' ? false : 'new',
    args: [ '--no-sandbox', '--disable-setuid-sandbox' ],
  });
  t.after(() => browser.close());

  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  await page.evaluateOnNewDocument(() => {
    sessionStorage.setItem('kikx.auth.session', JSON.stringify({ token: 'preset-toast-token', refresh_token: 'preset-toast-refresh' }));
  });
  await page.goto(`${fixture.baseURL}/?session=${SESSION}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
  // The LIVE sidebar Inbox = the Shell Views rail tab (aeor-tab-view left
  // bar, label 'Inbox') — not the legacy hand-rendered row.
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll('aeor-tab-view [role="tab"]'))
      .some((tab) => (tab.textContent || '').includes('Inbox')), { timeout: 15000 });

  // Seed noisy pre-state through the same top-level assignments the app uses.
  const before = await page.evaluate(() => {
    const app = document.querySelector('kikx-app');
    app._state.sessionSearch = 'deploy';
    app._state.filterSurface = null;
    app._state.frameFilters = {
      ...app._state.frameFilters,
      user: false,
      tools: false,
      read: true,
      deleted: true,
      subsessions: false,
    };
    return {
      ...app._state.frameFilters,
      q: app._state.sessionSearch,
      filterSurface: app._state.filterSurface,
    };
  });
  assert.equal(before.q, 'deploy');

  // The real gesture: the rail tab's click.
  await page.evaluate(() => {
    const tab = Array.from(document.querySelectorAll('aeor-tab-view [role="tab"]'))
      .find((candidate) => (candidate.textContent || '').includes('Inbox'));
    tab.click();
  });
  const toast = await page.waitForSelector('.toast-container .toast .toast-action', { timeout: 10000 });
  const message = await page.evaluate(() => document.querySelector('.toast-container .toast .toast-message')?.textContent || '');
  assert.ok(message.includes('Filters reset to the Inbox view'), `toast copy pinned — got: "${message}"`);

  const after = await readFlatState(page);
  assert.equal(after.question, true, 'type member on');
  assert.equal(after.inbox, true, 'type member on');
  assert.equal(after.subsessions, true, 'the preset declares it');
  assert.equal(after.user, false, 'every OTHER filter disabled (owner)');
  assert.equal(after.agent, false);
  assert.equal(after.tools, false);
  assert.equal(after.read, false);
  assert.equal(after.deleted, false);
  assert.equal(after.q, '', 'q cleared');
  assert.equal(after.filterSurface, 'inbox', 'popup rows follow the surface');

  // Undo: byte-identical restore; the toast leaves with no successor (loop guard).
  await toast.click();
  await page.waitForFunction(() => {
    const app = document.querySelector('kikx-app');
    return app._state.sessionSearch === 'deploy' && app._state.filterSurface === null;
  }, { timeout: 10000 });

  const restored = await readFlatState(page);
  // setFrameFilters normalizes on write (identical to every popup click), so
  // the byte-identical contract is against the normalized prior — with q and
  // filterSurface compared alongside (normalize drops those non-filter keys).
  const { q: rQ, filterSurface: rS, ...rFilters } = restored;
  const { q: bQ, filterSurface: bS, ...bFilters } = before;
  assert.deepEqual(rFilters, normalizeFrameFilters(bFilters), 'Undo restores the filter bag byte-identical');
  assert.equal(rQ, bQ, 'search term restored');
  assert.equal(rS, bS, 'surface restored');

  const toastCleared = await page.waitForFunction(
    () => document.querySelector('.toast-container .toast .toast-action') == null,
    { timeout: 10000 },
  ).then(() => true).catch(() => false);
  assert.ok(toastCleared, 'toast dismissed after Undo — no second toast (no loop)');
});
