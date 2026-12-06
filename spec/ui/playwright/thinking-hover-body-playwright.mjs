'use strict';

// Owner report, 2026-12-06:
//
//   "Hovering over the thinking popup container doesn't prevent it from
//    closing... making it _incredibly difficult_ to get to the 'STOP' button"
//
// This is the gesture the panel got wrong, and no existing spec measured it.
//
// `brain-stop-playwright.mjs` crosses the gap and then hovers the HEXAGON. The
// hexagon is the one descendant allowed by the window's `pointer-events: none`
// scoping, so hovering it keeps the window open even when nothing else does.
// That is why the bug survived a full green UI lane: the only gesture tested
// was the one gesture the CSS scoping happens to permit.
//
// What a person actually does is drag the pointer onto the popup BODY -- the
// name bar, the thinking text -- and read before pressing. Today that cannot
// hold the window open at all: the container is `pointer-events: none`, so it
// is never a hover target, so `mouseenter`/`mouseleave` on the container never
// fire, so the 260ms grace always runs out.
//
// Measured against the shipped tree before any fix (real Chrome, 1280x800):
//
//   point inside the popup rect -> elementFromPoint = .kikx-thread__empty
//   popup hidden at +90ms   : false
//   popup hidden at +800ms  : TRUE      <- pointer was resting on the popup
//   click on STOP           : timeout, 0 cancel requests
//
// The assertions below are written so the pre-fix tree FAILS them and the fixed
// tree passes, and so a regression in either direction is caught:
//
//   1. HIT-TESTING. A point on the popup body must resolve inside the popup.
//      Before the fix it resolved to the transcript underneath.
//   2. SURVIVAL. The window must still be open after the pointer has rested on
//      the body for well past HOVER_GRACE_MS.
//   3. PRESSABILITY. From that resting position the STOP must be clickable and
//      must send a targeted cancel.
//   4. THE THREAD UNDERNEATH STAYS LIVE. The reason the container was inert was
//      to avoid swallowing transcript clicks. That requirement does not go away,
//      so the window must only claim the pointer while it is OPEN, and it must
//      still let go once hidden.

import assert from 'node:assert/strict';
import test from 'node:test';

import { chromium } from 'playwright';

import { findChromeExecutable, startStagehandUIServer } from '../stagehand/stagehand-test-utils.mjs';

// Comfortably longer than the panel's HOVER_GRACE_MS (260).
const BODY_DWELL_MS = 900;

function isCancelRequest(request) {
  return request.method() === 'POST' && request.url().includes('/cancel');
}

async function openThinkingSession(page, fixture) {
  await page.addInitScript(() => {
    sessionStorage.setItem('kikx.auth.session', JSON.stringify({ token: 'playwright-test-token', refresh_token: 'playwright-test-refresh' }));
  });
  await page.goto(`${fixture.baseURL}/`, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForSelector('kikx-session-card', { timeout: 15000 });
  await page.locator('kikx-session-card').first().locator('article.kikx-session-card').click();
  await page.waitForTimeout(500);

  let sessionID = await page.evaluate(() => document.querySelector('kikx-app')?._state?.selectedSessionID);
  assert.equal(sessionID, 'session_1', 'the fixture session is selected');
  return sessionID;
}

async function startThinking(page, sessionID) {
  await page.evaluate(({ sessionID }) => {
    let app = document.querySelector('kikx-app');
    let send = (frame) => app._onRuntimeEvent({ data: JSON.stringify({ type: 'frame.phantom', sessionID, frame: { sessionID, ...frame } }) });
    send({ id: 'resp_hover:typing', type: 'BeginTyping', phantom: true, responseFrameID: 'resp_hover', content: { agentID: 'agent_1', agentName: 'Zav' } });
    send({ id: 'resp_hover:thinking', type: 'AgentThinking', phantom: true, responseFrameID: 'resp_hover', content: { text: 'line one\nline two\nline three\nline four' } });
  }, { sessionID });
  await page.waitForTimeout(400);
  assert.ok(await page.locator('.kikx-thinking-brain').count() >= 1, 'a brain is rendered for the thinking agent');
}

// Hover the brain, then move the pointer onto the popup BODY (the name bar,
// above the text) and leave it there. Deliberately NOT the hexagon: the hexagon
// is the easy case that already worked.
async function hoverPopupBody(page) {
  await page.locator('.kikx-thinking-brain').first().hover({ timeout: 5000 });
  await page.waitForTimeout(140);

  let opened = await page.evaluate(() => {
    let tip = document.querySelector('.kikx-thinking-tip');
    return !!tip && tip.hidden === false;
  });
  assert.equal(opened, true, 'hovering the brain opens its window');

  let point = await page.evaluate(() => {
    let tip = document.querySelector('.kikx-thinking-tip');
    let rect = tip.getBoundingClientRect();
    // 75% across, 14px down: inside the head row, clear of the STOP rail.
    let x = rect.x + rect.width * 0.75;
    let y = rect.y + 14;
    let hit = document.elementFromPoint(x, y);
    return {
      x, y,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      pointerEvents: getComputedStyle(tip).pointerEvents,
      hitsPopup: !!(hit && (hit === tip || tip.contains(hit))),
      hitClass: hit ? (hit.className || hit.tagName) : null,
    };
  });

  await page.mouse.move(point.x, point.y);
  return point;
}

test('resting the pointer on the thinking popup keeps it open and its STOP reachable', async (t) => {
  let chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('real-browser coverage requires Chrome');
    return;
  }

  let fixture = await startStagehandUIServer({
    sessions: [ { id: 'session_1', title: 'Thinking hover body', messageCount: 0 } ],
  });

  let browser = await chromium.launch({
    headless: true,
    executablePath: chromePath,
    chromiumSandbox: false,
    args: [ '--no-sandbox', '--disable-setuid-sandbox' ],
  });

  try {
    let page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    let sessionID = await openThinkingSession(page, fixture);
    await startThinking(page, sessionID);

    let point = await hoverPopupBody(page);
    console.log('    BODY_POINT ' + JSON.stringify(point));

    // 1. HIT-TESTING. This is the assertion the shipped tree fails: an inert
    //    container is not a hover target, so the popup cannot know the pointer
    //    arrived. Naming the element that won the hit-test makes the failure
    //    legible instead of just "expected true, got false".
    assert.equal(point.rect.width > 1 && point.rect.height > 1, true,
      `the popup has real layout before it is measured (got ${point.rect.width}x${point.rect.height})`);
    assert.equal(point.hitsPopup, true,
      `a point on the popup body must hit-test inside the popup; it resolved to ${point.hitClass} instead`);

    // 2. SURVIVAL past the grace.
    await page.waitForTimeout(BODY_DWELL_MS);
    let afterDwell = await page.evaluate(() => {
      let tip = document.querySelector('.kikx-thinking-tip');
      return { present: !!tip, hidden: !tip || tip.hidden === true };
    });
    assert.equal(afterDwell.hidden, false,
      `the window must stay open while the pointer rests on it (measured after ${BODY_DWELL_MS}ms on the popup body)`);

    // 3. PRESSABILITY from that resting position.
    let cancelled = page.waitForRequest(isCancelRequest, { timeout: 8000 });
    await page.locator('.kikx-thinking-tip__stop').first().click({ timeout: 5000 });
    let request = await cancelled;
    assert.equal(request.postDataJSON().target, 'agent_1', 'the STOP names the agent whose brain it belongs to');

    // The press closes the window from `_stopAgent`'s `finally`, which runs after
    // the cancel round-trip resolves -- not when the request is merely issued.
    // Reading `hidden` at request time would measure the wrong half of the
    // gesture and fail a window that is about to close correctly, so wait for
    // the documented order (sent, then closed) instead of sampling it.
    await page.waitForFunction(() => {
      let tip = document.querySelector('.kikx-thinking-tip');
      return !tip || tip.hidden === true;
    }, undefined, { timeout: 8000 });
    let afterPress = await page.evaluate(() => {
      let tip = document.querySelector('.kikx-thinking-tip');
      return { hidden: !tip || tip.hidden === true };
    });
    assert.equal(afterPress.hidden, true, 'the window closes after the press');
  } finally {
    await browser.close().catch(() => {});
    await fixture.close();
  }
});

test('the popup only takes the pointer while it is open, so the thread beneath stays usable', async (t) => {
  let chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('real-browser coverage requires Chrome');
    return;
  }

  let fixture = await startStagehandUIServer({
    sessions: [ { id: 'session_1', title: 'Thinking popup pointer scoping', messageCount: 0 } ],
  });

  let browser = await chromium.launch({
    headless: true,
    executablePath: chromePath,
    chromiumSandbox: false,
    args: [ '--no-sandbox', '--disable-setuid-sandbox' ],
  });

  try {
    let page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    let sessionID = await openThinkingSession(page, fixture);
    await startThinking(page, sessionID);

    let point = await hoverPopupBody(page);

    // While open, the popup owns the pointer inside its own box...
    let openPointerEvents = await page.evaluate(() => {
      let tip = document.querySelector('.kikx-thinking-tip');
      return tip ? getComputedStyle(tip).pointerEvents : null;
    });
    assert.equal(openPointerEvents, 'auto',
      'an open window must accept the pointer, or hovering it cannot keep it open');

    // ...and the STOP still re-enables itself explicitly: the window is a
    // container, the control is the control.
    let stopPointerEvents = await page.evaluate(() => {
      let stop = document.querySelector('.kikx-thinking-tip__stop');
      return stop ? getComputedStyle(stop).pointerEvents : null;
    });
    assert.equal(stopPointerEvents, 'auto', 'the STOP stays explicitly pressable');

    // Leaving the window for the transcript hides it and gives the pointer back:
    // the thread must not be covered by a popup nobody can see.
    await page.mouse.move(point.rect.x + point.rect.width / 2, point.rect.y + point.rect.height + 120);
    await page.waitForTimeout(BODY_DWELL_MS);
    let afterLeave = await page.evaluate(() => {
      let tip = document.querySelector('.kikx-thinking-tip');
      return {
        hidden: !tip || tip.hidden === true,
        pointerEvents: tip ? getComputedStyle(tip).pointerEvents : null,
      };
    });
    assert.equal(afterLeave.hidden, true, 'leaving the window still closes it after the grace');
    assert.equal(afterLeave.pointerEvents, 'none',
      'a hidden window must not claim the pointer over the transcript');
  } finally {
    await browser.close().catch(() => {});
    await fixture.close();
  }
});
