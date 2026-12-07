'use strict';

// P0 SELF-CONFIRMATION (owner 2026-12-06: "you should be confirming your own
// work"): the browser-level round trip for the Inbox→session restore bug —
// in the REAL UI, driving the REAL rail tab and the REAL back navigation:
//   1. a stored per-session filter-flag blob seeds cold start;
//   2. the rail Inbox applies the preset (surface marked, flags flip);
//   3. going BACK restores that session's OWN flags and clears the surface.
// The unit spec pins the function chain; this pins the wiring the user clicks.

import assert from 'node:assert/strict';
import test from 'node:test';

import puppeteer from 'puppeteer-core';

import { findChromeExecutable, startStagehandUIServer } from '../stagehand/stagehand-test-utils.mjs';

const SESSION = 'p0_return_session';

// The per-session blob exactly as writeSessionViewScope stores it: flags only
// (scope rides navigation), one query string. Distinct from BOTH the all-on
// default (question/tools off here) and the Inbox preset (user/agent stay on,
// question off — the preset turns question ON), while keeping the thread
// visible: a child-sessions-only seed would show no frames at all.
const SEED_FILTERS = {
  user: true,
  agent: true,
  question: false,
  inbox: false,
  session: false,
  tools: false,
  commands: false,
  compaction: false,
  deleted: false,
  read: false,
  subsessions: false,
};

function frame(id, type, order) {
  return {
    id,
    order,
    type,
    sessionID: SESSION,
    createdAt: Date.now(),
    content: { text: `${type} frame ${id}` },
  };
}

function readFlatState(page) {
  return page.evaluate(() => {
    const app = document.querySelector('kikx-app');
    return {
      ...app._state.frameFilters,
      filterSurface: app._state.filterSurface ?? null,
    };
  });
}

test('P0 browser round trip: Inbox preset applies, back restores the session flags', async (t) => {
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('P0 browser coverage requires Chrome');
    return;
  }

  const fixture = await startStagehandUIServer({
    sessions: [ { id: SESSION, title: 'P0 Return', messageCount: 3 } ],
  });
  t.after(() => fixture.close?.());
  fixture.frameRuntime.framesBySessionID.set(SESSION, [
    frame('p0_u1', 'UserMessage', 1),
    frame('p0_a1', 'AgentMessage', 2),
  ]);

  const browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: process.env.KIKX_PUPPETEER_HEADLESS === '0' ? false : 'new',
    args: [ '--no-sandbox', '--disable-setuid-sandbox' ],
  });
  t.after(() => browser.close());

  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  await page.evaluateOnNewDocument((blob) => {
    sessionStorage.setItem('kikx.auth.session', JSON.stringify({ token: 'p0-token', refresh_token: 'p0-refresh' }));
    // Seed the session's per-session filter-flag blob (owner: each session
    // stores its own very small blob).
    localStorage.setItem(`kikx.viewScope.${blob.sessionID}`, JSON.stringify({ filters: blob.filters, query: '' }));
  }, { sessionID: SESSION, filters: SEED_FILTERS });

  await page.goto(`${fixture.baseURL}/?session=${SESSION}&view=thread`, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForSelector('kikx-frame-item', { timeout: 15000 });

  // 1. Cold start applies the STORED flags (state/view-scope-bootstrap chain).
  const cold = await readFlatState(page);
  assert.equal(cold.question, false, 'cold start seeds the stored flags (default would be true)');
  assert.equal(cold.tools, false, 'stored flags, not leftovers');
  assert.equal(cold.user, true, 'the thread stays visible under this seed');

  // 2. The real gesture: click the rail Inbox tab.
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll('aeor-tab-view [role="tab"]'))
      .some((tab) => (tab.textContent || '').includes('Inbox')), { timeout: 15000 });
  await page.evaluate(() => {
    const tab = Array.from(document.querySelectorAll('aeor-tab-view [role="tab"]'))
      .find((node) => (node.textContent || '').includes('Inbox'));
    tab.click();
  });
  await page.waitForFunction(() => {
    const app = document.querySelector('kikx-app');
    return app?._state?.filterSurface === 'inbox';
  }, { timeout: 10000 });

  const inboxView = await readFlatState(page);
  assert.equal(inboxView.filterSurface, 'inbox', 'the preset marks the inbox surface');
  assert.equal(inboxView.question, true, 'the preset flags are live');

  // 3. Back via the app's REAL entry point — what a session-card click
  // dispatches (kikx-app:562) and the exact syncViewScopeForSelection path the
  // unit spec drives. goBack was a no-op: the rail preset pushes no history.
  await page.evaluate(async (sessionID) => {
    const app = document.querySelector('kikx-app');
    await app._openSessionFromCard(sessionID);
  }, SESSION);
  await page.waitForFunction(() => {
    const app = document.querySelector('kikx-app');
    return app?._state?.filterSurface !== 'inbox'
      && app?._state?.frameFilters?.user === true
      && app?._state?.frameFilters?.question === false;
  }, { timeout: 10000 });

  const restored = await readFlatState(page);
  for (const [ key, value ] of Object.entries(SEED_FILTERS))
    assert.equal(restored[key], value,
      `session flag '${key}' restored to ITS OWN stored value — not the Inbox preset`);
  assert.equal(restored.filterSurface, null, 'the inbox surface marker is gone on the session');
});
