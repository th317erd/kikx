'use strict';

// Real-browser proof for the brain STOP, per Vision property 6:
//
//   "the STOP control moves onto each brain ... inside it sits the one
//    deliberately loud control in the interface: a big red hexagonal STOP.
//    Pressing it stops *that* agent and no one else."
//
// The unit spec (spec/client/thinking-brain-stop-spec.mjs) proves the wiring by
// reading source and the stylesheet. This spec proves the three things source
// text cannot: that a real browser PAINTS the shape, that the control inside an
// otherwise `pointer-events: none` overlay is actually HITTABLE, and that a real
// click produces a real cancel request naming the agent whose brain it is.
//
// Three deliberate controls, so none of this can pass while measuring nothing:
//
//   1. SHAPE, geometrically. `clip-path` text alone would be a tautology. A
//      hexagon's bounding-box corner is OUTSIDE the polygon, so
//      elementFromPoint at the corner must NOT resolve to the button while the
//      centre must. A rectangle resolves to the button at both points.
//   2. HITTABILITY. elementFromPoint at the centre must be the STOP itself; if
//      the overlay's `pointer-events: none` were inherited, it would resolve to
//      the tip instead and the press would be dead.
//   3. NO-PRESS. The same hover gesture without the click must produce no cancel
//      request at all and must leave the brain mounted — otherwise "the press
//      stopped it" is indistinguishable from "it stopped on its own".

import assert from 'node:assert/strict';
import test from 'node:test';

import { chromium } from 'playwright';

import {
  findChromeExecutable,
  startStagehandUIServer,
} from '../stagehand/stagehand-test-utils.mjs';

const CANCEL_PATH = '/cancel';

function isCancelRequest(request) {
  return request.method() === 'POST' && request.url().includes(CANCEL_PATH);
}

async function openThinkingSession(page, fixture) {
  await page.addInitScript(() => {
    sessionStorage.setItem('kikx.auth.session', JSON.stringify({ token: 'playwright-test-token', refresh_token: 'playwright-test-refresh' }));
  });
  await page.goto(`${fixture.baseURL}/`, { waitUntil: 'domcontentloaded', timeout: 10000 });
  await page.waitForSelector('kikx-session-card', { timeout: 10000 });
  await page.locator('kikx-session-card').first().locator('article.kikx-session-card').click();
  await page.waitForTimeout(500);

  let sessionID = await page.evaluate(() => document.querySelector('kikx-app')?._state?.selectedSessionID);
  assert.equal(sessionID, 'session_1', 'the fixture session is selected');
  return sessionID;
}

// Start one agent thinking. Identity travels the same way production sends it:
// BeginTyping names the agent, and the rack must carry that identity through to
// the panel so the STOP knows which mind it is aimed at.
async function startThinking(page, sessionID, { agentID = 'agent_1', agentName = 'Zav' } = {}) {
  await page.evaluate(({ sessionID, agentID, agentName }) => {
    let app = document.querySelector('kikx-app');
    let send = (frame) => app._onRuntimeEvent({ data: JSON.stringify({ type: 'frame.phantom', sessionID, frame: { sessionID, ...frame } }) });
    send({ id: 'resp_stop:typing', type: 'BeginTyping', phantom: true, responseFrameID: 'resp_stop', content: { agentID, agentName } });
    send({ id: 'resp_stop:thinking', type: 'AgentThinking', phantom: true, responseFrameID: 'resp_stop', content: { text: 'weighing the next step' } });
  }, { sessionID, agentID, agentName });
  await page.waitForTimeout(300);

  let brainCount = await page.locator('.kikx-thinking-brain').count();
  assert.ok(brainCount >= 1, 'a brain is rendered for the thinking agent');
}

// Hover the brain, then cross the GAP into the window, then reach the STOP.
//
// The crossing has to be simulated, not teleported. Playwright's `hover()` moves
// the pointer straight onto the target, so `mouseleave` on the brain and
// `mouseenter` on the tip arrive in the same event batch and the grace timer
// never gets a chance to fire — an earlier version of this helper made the
// no-grace control pass, i.e. the assertion was measuring nothing.
//
// A real pointer leaves the brain into empty space and takes some milliseconds
// to arrive. So: leave the brain by moving onto a point in the gap, DWELL there,
// and only then move onto the STOP.
//
// The dwell must sit INSIDE the grace window, not beyond it. Measured the hard
// way: at 420ms (> HOVER_GRACE_MS = 260) the window correctly closed and BOTH
// tests failed even with the grace present, because the grace buys a FAST
// crossing, not an indefinite one. At 120ms the crossing is real and still
// within the grace. A dwell much longer than this is a different product
// question (should a slow hand keep the window open?), not a bug.
async function hoverIntoStop(page, { dwellMs = 120 } = {}) {
  await page.locator('.kikx-thinking-brain').first().hover({ timeout: 5000 });
  await page.waitForTimeout(120);
  let tipVisibleAfterBrainHover = await page.evaluate(() => {
    let tip = document.querySelector('.kikx-thinking-tip');
    return !!tip && tip.hidden === false;
  });
  assert.equal(tipVisibleAfterBrainHover, true, 'hovering the brain opens its window');

  // Park the pointer in the dead space between the brain and the window.
  let gapPoint = await page.evaluate(() => {
    let brain = document.querySelector('.kikx-thinking-brain')?.getBoundingClientRect();
    let tip = document.querySelector('.kikx-thinking-tip')?.getBoundingClientRect();
    if (!brain || !tip)
      return null;
    // The window opens UPWARD, so the gap is between the window's bottom edge
    // and the brain's top edge. Aim at its midpoint; if they touch, step 2px up.
    let gapBottom = brain.top;
    let gapTop = tip.bottom;
    let y = gapTop < gapBottom ? (gapTop + gapBottom) / 2 : gapTop - 2;
    return { x: brain.x + brain.width / 2, y };
  });
  assert.ok(gapPoint, 'the brain and the window both have geometry to bridge');

  await page.mouse.move(gapPoint.x, gapPoint.y);
  await page.waitForTimeout(dwellMs);

  // The grace is what decides whether the window is still there to press.
  let tipVisibleAfterGap = await page.evaluate(() => {
    let tip = document.querySelector('.kikx-thinking-tip');
    return { present: !!tip, hidden: !tip || tip.hidden === true };
  });

  let arrived = false;
  if (!tipVisibleAfterGap.hidden) {
    await page.locator('.kikx-thinking-tip__stop').first().hover({ timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(120);
    arrived = await page.evaluate(() => {
      let stop = document.querySelector('.kikx-thinking-tip__stop');
      return !!stop && stop.hidden === false;
    });
  }

  return { tipVisibleAfterGap, arrived };
}

test('the brain STOP is a painted hexagon that is hittable and targets its own agent', async (t) => {
  let chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('real-browser coverage requires Chrome');
    return;
  }

  let fixture = await startStagehandUIServer({
    sessions: [ { id: 'session_1', title: 'Brain STOP', messageCount: 0 } ],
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

    let crossing = await hoverIntoStop(page);

    // The grace is load-bearing: the window must still be open after the pointer
    // spent longer than HOVER_GRACE_MS in the gap between brain and window.
    assert.equal(crossing.tipVisibleAfterGap.hidden, false,
        'the window survived the pointer crossing the gap (this is what HOVER_GRACE_MS buys)');
    assert.equal(crossing.arrived, true, 'the pointer reached the STOP across the gap');
    let geometry = await page.evaluate(() => {
      let stop = document.querySelector('.kikx-thinking-tip__stop');
      let tip = document.querySelector('.kikx-thinking-tip');
      if (!stop || !tip)
        return { found: false };

      let style = getComputedStyle(stop);
      let box = stop.getBoundingClientRect();
      let centreX = box.x + box.width / 2;
      let centreY = box.y + box.height / 2;
      let hitAt = (x, y) => {
        let node = document.elementFromPoint(x, y);
        return node === stop || (!!node && stop.contains(node));
      };

      return {
        found: true,
        hidden: stop.hidden === true,
        text: (stop.textContent || '').trim(),
        clipPath: style.clipPath,
        pointerEvents: style.pointerEvents,
        tipPointerEvents: getComputedStyle(tip).pointerEvents,
        width: Math.round(box.width),
        height: Math.round(box.height),
        backgroundColor: style.backgroundImage || style.backgroundColor,
        hitAtCentre: hitAt(centreX, centreY),
        // A hexagon with vertices at 0%/100% cuts its own bounding-box corners
        // off, so this point is inside the box but OUTSIDE the painted shape.
        hitAtCorner: hitAt(box.x + 3, box.y + 3),
      };
    });

    assert.equal(geometry.found, true, 'the window carries a STOP control');
    assert.equal(geometry.hidden, false, 'the STOP is shown once the panel knows which agent it is');
    assert.equal(geometry.text, 'STOP', 'the control reads STOP');

    // 1. SHAPE. Not the text: the painted polygon.
    assert.match(geometry.clipPath, /polygon/, 'the control is clipped to a polygon, not a rectangle');
    let vertexCount = (geometry.clipPath.match(/%/g) || []).length / 2;
    assert.equal(vertexCount, 6, `a hexagon has six vertices; got ${vertexCount} from ${geometry.clipPath}`);

    // The geometric control: corner outside, centre inside. A rectangle or an
    // unclipped button would hit at BOTH points and fail here.
    assert.equal(geometry.hitAtCentre, true, 'the centre of the control is actually hit-testable');
    assert.equal(geometry.hitAtCorner, false, 'the bounding-box corner is outside the hexagon, so the shape is real');

    // 2. HITTABILITY through the inert overlay.
    assert.equal(geometry.tipPointerEvents, 'none', 'the window itself stays transparent so it cannot swallow thread clicks');
    assert.equal(geometry.pointerEvents, 'auto', 'the STOP alone re-enables pointer events');

    // 3. THE PRESS produces a real cancel request naming this agent.
    let cancelled = page.waitForRequest(isCancelRequest, { timeout: 8000 });
    await page.locator('.kikx-thinking-tip__stop').first().click({ timeout: 5000 });
    let request = await cancelled;
    let payload = request.postDataJSON();

    assert.equal(payload.target, 'agent_1', 'the STOP names the agent whose brain it belongs to, not the whole team');
    assert.match(request.url(), /sessions\/session_1\/cancel$/, 'the press calls this session\'s cancel route');

    await page.waitForTimeout(300);
    let afterPress = await page.evaluate(() => {
      let tip = document.querySelector('.kikx-thinking-tip');
      return { tipHidden: !tip || tip.hidden === true };
    });
    assert.equal(afterPress.tipHidden, true, 'the window closes after the press');
  } finally {
    await browser.close().catch(() => {});
    await fixture.close();
  }
});

test('the same hover without a press stops nothing', async (t) => {
  let chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('real-browser coverage requires Chrome');
    return;
  }

  let fixture = await startStagehandUIServer({
    sessions: [ { id: 'session_1', title: 'Brain STOP control', messageCount: 0 } ],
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

    // Record every cancel request for the whole test, so "none arrived" is a
    // measurement rather than an absence of looking.
    let cancelRequests = [];
    page.on('request', (request) => {
      if (isCancelRequest(request))
        cancelRequests.push(request.url());
    });

    await startThinking(page, sessionID);
    let crossing = await hoverIntoStop(page);
    await page.waitForTimeout(1200);

    assert.equal(crossing.tipVisibleAfterGap.hidden, false, 'the window survived the gap crossing');

    assert.deepEqual(cancelRequests, [], 'hovering the STOP without pressing it cancels nothing');

    let stillThinking = await page.evaluate(() => {
      let tip = document.querySelector('.kikx-thinking-tip');
      return {
        panels: document.querySelectorAll('kikx-thinking-panel').length,
        tipHidden: !tip || tip.hidden === true,
      };
    });
    assert.equal(stillThinking.panels, 1, 'the agent is still mounted and thinking');
    assert.equal(stillThinking.tipHidden, false, 'the window stayed open under the hovering pointer');
  } finally {
    await browser.close().catch(() => {});
    await fixture.close();
  }
});
