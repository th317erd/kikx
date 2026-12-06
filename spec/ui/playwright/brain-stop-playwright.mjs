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
async function startThinking(page, sessionID, { agentID = 'agent_1', agentName = 'Zav', text = 'weighing the next step' } = {}) {
  await page.evaluate(({ sessionID, agentID, agentName, text }) => {
    let app = document.querySelector('kikx-app');
    let send = (frame) => app._onRuntimeEvent({ data: JSON.stringify({ type: 'frame.phantom', sessionID, frame: { sessionID, ...frame } }) });
    send({ id: 'resp_stop:typing', type: 'BeginTyping', phantom: true, responseFrameID: 'resp_stop', content: { agentID, agentName } });
    send({ id: 'resp_stop:thinking', type: 'AgentThinking', phantom: true, responseFrameID: 'resp_stop', content: { text } });
  }, { sessionID, agentID, agentName, text });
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
      let railElement = tip.querySelector('.kikx-thinking-tip__rail');
      let rail = railElement?.getBoundingClientRect() || null;
      let textBand = tip.querySelector('.kikx-thinking-tip__window')?.getBoundingClientRect() || null;
      let lineBox = tip.querySelector('.kikx-thinking-tip__line')?.getBoundingClientRect() || null;
      let bandStyle = textBand ? getComputedStyle(tip.querySelector('.kikx-thinking-tip__window')) : null;
      let padTop = bandStyle ? parseFloat(bandStyle.paddingTop) : 0;
      let padBottom = bandStyle ? parseFloat(bandStyle.paddingBottom) : 0;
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
        tipBox: (() => { let b = tip.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height, bottom: b.bottom }; })(),
        // The STOP's own box. Without it the placement assertions below had
        // nothing to read: they referenced a `geometry.stop` sub-object the probe
        // never returned, so the spec threw a TypeError and measured nothing
        // while still appearing to run.
        stopBox: { x: box.x, y: box.y, width: box.width, height: box.height, right: box.right, bottom: box.bottom },
        railBox: rail ? { x: rail.x, y: rail.y, width: rail.width, height: rail.height, bottom: rail.bottom, right: rail.right, display: getComputedStyle(railElement).display } : null,
        textBox: textBand ? { x: textBand.x, y: textBand.y, width: textBand.width, height: textBand.height, bottom: textBand.bottom, right: textBand.right } : null,
        textVisibleHeight: textBand ? textBand.height - padTop - padBottom : null,
        lineHeight: lineBox ? lineBox.height : null,
        hitAtCentre: hitAt(centreX, centreY),
        // A hexagon with vertices at 0%/100% cuts its own bounding-box corners
        // off, so this point is inside the box but OUTSIDE the painted shape.
        hitAtCorner: hitAt(box.x + 3, box.y + 3),
      };
    });

    assert.equal(geometry.found, true, 'the window carries a STOP control');
    assert.equal(geometry.hidden, false, 'the STOP is shown once the panel knows which agent it is');
    assert.equal(geometry.text, 'STOP', 'the control reads STOP');
    console.log('    LAYOUT ' + JSON.stringify({ tip: geometry.tipBox, rail: geometry.railBox, stop: geometry.stopBox, text: geometry.textBox, textVisibleHeight: geometry.textVisibleHeight, lineHeight: geometry.lineHeight }));

    // 1. SHAPE. Not the text: the painted polygon.
    assert.match(geometry.clipPath, /polygon/, 'the control is clipped to a polygon, not a rectangle');
    let vertexCount = (geometry.clipPath.match(/%/g) || []).length / 2;
    assert.equal(vertexCount, 6, `a hexagon has six vertices; got ${vertexCount} from ${geometry.clipPath}`);

    // The geometric control: corner outside, centre inside. A rectangle or an
    // unclipped button would hit at BOTH points and fail here.
    assert.equal(geometry.hitAtCentre, true, 'the centre of the control is actually hit-testable');
    assert.equal(geometry.hitAtCorner, false, 'the bounding-box corner is outside the hexagon, so the shape is real');

    // 2. HITTABILITY through the panel. State-scoped since owner commit
    // bac11f4d ("keep the popup open while the pointer is on it"): an OPEN
    // window must ACCEPT the pointer (otherwise nothing can hold it open and it
    // shuts under the cursor); only a HIDDEN window is transparent to the
    // thread. This geometry is captured with the panel OPEN.
    assert.equal(geometry.tipPointerEvents, 'auto',
      'an OPEN window accepts the pointer so it can be held open (bac11f4d)');
    assert.equal(geometry.pointerEvents, 'auto', 'the STOP carries pointer events of its own');

    // 3. PLACEMENT: the STOP lives in its own container on the LEFT of the
    //    thinking text, not stacked beneath it.
    //
    //    This was the owner's report against the shipped panel: "Stop being at
    //    the bottom leaves precious little room for the thinking text. Can you
    //    please move the STOP button to the left, to be in its own container on
    //    the left side of the text content (not below it)."
    //
    //    Measured before the change, in this same viewport: the STOP occupied a
    //    48px grid row beneath the text and the text band was 34.5px tall. So a
    //    geometric assertion is the only one that can tell the two layouts
    //    apart -- both put a hexagon labelled STOP on the screen.
    assert.ok(geometry.railBox, 'the STOP is wrapped in its own container (the rail)');
    assert.equal(geometry.railBox.display !== 'none', true, 'the rail is rendered when there is a target to stop');
    assert.ok(geometry.textBox, 'the thinking text has a measurable band');

    assert.ok(geometry.stopBox.right <= geometry.textBox.x + 0.5,
      `the STOP must sit LEFT of the text: stop right edge ${geometry.stopBox.right} must not cross the text band's left edge ${geometry.textBox.x}`);
    assert.ok(geometry.stopBox.bottom <= geometry.textBox.bottom + 0.5,
      `the STOP must not be stacked BELOW the text: stop bottom ${geometry.stopBox.bottom} must not fall past the text band's bottom ${geometry.textBox.bottom}`);

    // The rail is the thing that owns that space. If the STOP were merely
    // floated left inside the text column, this would still pass -- so also
    // require the rail to be a real box hugging the STOP.
    assert.ok(geometry.railBox.right <= geometry.textBox.x + 0.5,
      'the rail itself ends before the text column begins');
    assert.ok(geometry.stopBox.x >= geometry.railBox.x - 0.5 && geometry.stopBox.right <= geometry.railBox.right + 0.5,
      'the STOP is contained inside its rail, not loose in the window');

    // 4. VERTICAL SPACE: the text band must stay worth reading.
    //
    //    A fixed pixel floor would drift out of date, and "2x the old band" is
    //    not expressible in a spec that runs on one tree. What is expressible is
    //    the property the floor protects: enough vertical room to read several
    //    wrapped lines instead of a sliver. Measured baseline was 1.21 visible
    //    lines (34.5px band, 18.56px per line); "double" therefore means >= 2.42,
    //    so the floor is 2.4 rather than 2 -- a floor of 2 would still pass a
    //    regression that gave half the owner's gain back.
    assert.ok(geometry.textVisibleHeight > 0, 'the text band has visible height after padding');
    // A null lineHeight would make this ratio Infinity and the floor would pass
    // while measuring nothing, so a real rendered line is required first.
    assert.ok(geometry.lineHeight > 0, `the thinking text renders at least one real line; lineHeight was ${geometry.lineHeight}`);
    let linesVisible = geometry.textVisibleHeight / geometry.lineHeight;
    assert.ok(linesVisible >= 2.4,
      `the thinking text must offer at least 2.4 visible lines (2x the measured 1.21-line baseline); measured ${linesVisible.toFixed(2)} over a ${geometry.textVisibleHeight}px band at ${geometry.lineHeight}px per line`);

    // 5. The window GREW, so re-check what growth can break: it must still open
    //    UPWARD -- clear of the brain and the message input beneath it -- and
    //    stay inside the viewport. Vision property 6 says the window "opens
    //    upward, never downward, so it clears both the icon and the message
    //    input beneath it"; doubling the height is precisely the change that
    //    could violate it, and no spec asserted it before this one.
    let openness = await page.evaluate(() => {
      let tip = document.querySelector('.kikx-thinking-tip')?.getBoundingClientRect();
      let brain = document.querySelector('.kikx-thinking-brain')?.getBoundingClientRect();
      let composer = document.querySelector('.kikx-composer')?.getBoundingClientRect() || null;
      return {
        tipTop: tip ? tip.top : null,
        tipBottom: tip ? tip.bottom : null,
        brainTop: brain ? brain.top : null,
        composerTop: composer ? composer.top : null,
        viewportHeight: window.innerHeight,
      };
    });
    assert.ok(openness.tipBottom != null && openness.brainTop != null,
      'the window and its brain both have geometry');
    assert.ok(openness.tipBottom <= openness.brainTop + 0.5,
      `the window opens UPWARD and stops at its brain: tip bottom ${openness.tipBottom} must not reach past brain top ${openness.brainTop}`);
    assert.ok(openness.tipTop >= 0,
      `the window stays inside the viewport at the top: tip top ${openness.tipTop} must be >= 0`);
    if (openness.composerTop != null)
      assert.ok(openness.tipBottom <= openness.composerTop + 0.5,
        `the window must not cover the message input: tip bottom ${openness.tipBottom} vs composer top ${openness.composerTop}`);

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

test('the rail layout survives a phone viewport without squeezing the text away', async (t) => {
  let chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('real-browser coverage requires Chrome');
    return;
  }

  // Why this test exists: the change widened the tip from 22rem to 26rem and
  // gave the rail 95px of its own column, with a cap of min(26rem, 72vw). On a
  // 390px phone that cap leaves the TEXT column only 281 - 96 = 185px, and
  // nothing in the 1280x800 lane can see that. Vision property 6 says the
  // window must work "on a desktop window and on a phone", so the left-rail
  // layout has to hold there too, not merely avoid crashing.
  let fixture = await startStagehandUIServer({
    sessions: [ { id: 'session_1', title: 'Brain STOP on a phone', messageCount: 0 } ],
  });

  let browser = await chromium.launch({
    headless: true,
    executablePath: chromePath,
    chromiumSandbox: false,
    args: [ '--no-sandbox', '--disable-setuid-sandbox' ],
  });

  try {
    let page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    let sessionID = await openThinkingSession(page, fixture);
    // Multi-line on purpose: the panel builds .kikx-thinking-tip__line elements
    // from the text, so a one-line text leaves nothing to measure the line
    // height from and the "2.4 visible lines" floor becomes vacuous.
    let phoneText = Array.from({ length: 12 }, (_, i) => `phone thinking line ${i + 1}`).join('\n');
    await startThinking(page, sessionID, { text: phoneText });

    // The tip is position: fixed and is placed by _positionTip(), which needs a
    // brain to anchor to and a hover to trigger. First attempt at this test
    // measured WITHOUT opening the window and got 0x0 boxes on BOTH the target
    // and the pre-change tree -- a "failure" that proved nothing and a "pass"
    // that would have proved nothing either. Open it the same way the desktop
    // test does.
    await page.locator('.kikx-thinking-brain').first().hover({ timeout: 5000 });
    await page.waitForTimeout(120);

    let geometry = await page.evaluate(() => {
      let tipElement = document.querySelector('.kikx-thinking-tip');
      let stop = document.querySelector('.kikx-thinking-tip__stop');
      let railElement = document.querySelector('.kikx-thinking-tip__rail');
      let textElement = document.querySelector('.kikx-thinking-tip__window');
      let lineBox = document.querySelector('.kikx-thinking-tip__line')?.getBoundingClientRect() || null;
      if (!tipElement || !stop || !textElement)
        return { found: false };
      let box = (node) => {
        if (!node) return null;
        let r = node.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
      };
      let textStyle = getComputedStyle(textElement);
      let text = box(textElement);
      // A rendered line box is the honest measure. When none rendered, fall back
      // to the resolved line-height of the container and SAY SO, so the caller
      // can tell a measured line from an inherited style value.
      let linesElement = document.querySelector('.kikx-thinking-tip__lines');
      let renderedLineCount = document.querySelectorAll('.kikx-thinking-tip__line').length;
      let fallbackHeight = linesElement ? parseFloat(getComputedStyle(linesElement).lineHeight) : NaN;
      return {
        found: true,
        tipHidden: tipElement.hidden === true,
        viewportWidth: window.innerWidth,
        tip: box(tipElement),
        stop: box(stop),
        rail: box(railElement),
        railDisplay: railElement ? getComputedStyle(railElement).display : null,
        text,
        textVisibleHeight: text.height - parseFloat(textStyle.paddingTop) - parseFloat(textStyle.paddingBottom),
        renderedLineCount,
        lineHeight: lineBox ? lineBox.height : null,
        lineHeightSource: lineBox ? 'rendered-line' : (Number.isFinite(fallbackHeight) ? 'computed-container' : 'none'),
        lineHeightFallback: Number.isFinite(fallbackHeight) ? fallbackHeight : null,
      };
    });

    assert.equal(geometry.found, true, 'the phone viewport renders a STOP and a text window');
    console.log('    PHONE_LAYOUT ' + JSON.stringify(geometry));

    // A box that never laid out measures 0x0, and every relationship assertion
    // below would then compare 0 with 0 and pass. Name it, like the public probe
    // does, so a measurement failure can never look like the owner's layout.
    assert.equal(geometry.tipHidden, false, 'the window is actually open before it is measured');
    for (let [label, value] of [['tip', geometry.tip], ['STOP', geometry.stop], ['text window', geometry.text]]) {
      assert.ok(value && value.width > 1 && value.height > 1,
        `the ${label} box has real layout at phone width (got ${value ? value.width + 'x' + value.height : 'null'})`);
    }

    // The rail must still exist and still sit left of the text at this width.
    // A media query that collapsed the rail to nothing would pass a "no crash"
    // check but would silently restore the stacked layout the owner rejected.
    assert.ok(geometry.rail, 'the STOP keeps its own rail on a phone viewport');
    assert.notEqual(geometry.railDisplay, 'none', 'the rail is rendered on a phone, not collapsed away');
    assert.ok(geometry.stop.right <= geometry.text.x + 0.5,
      `the STOP still sits LEFT of the text on a phone: stop right ${geometry.stop.right} vs text left ${geometry.text.x}`);

    // The point of the left rail was to give the text room. Squeezing it to a
    // sliver at phone width would defeat the owner's request on exactly the
    // device where the rail costs the most.
    assert.ok(geometry.text.width >= 150,
      `the text column keeps a readable measure on a phone; measured ${geometry.text.width}px`);

    // A tip wider than the viewport would clip its own text, so check the box
    // against the real inner width rather than trusting the vw cap.
    assert.ok(geometry.tip.x >= -0.5 && geometry.tip.right <= geometry.viewportWidth + 0.5,
      `the window stays inside the phone viewport: x ${geometry.tip.x} .. right ${geometry.tip.right} within ${geometry.viewportWidth}`);

    // Same floor as the desktop test, so "double the vertical space" is a
    // property of the panel rather than of one viewport. Require a real rendered
    // line: a container's inherited line-height would still divide to a number,
    // but it would not prove the text has anywhere to be read.
    assert.ok(geometry.renderedLineCount >= 2,
      `the phone panel renders actual thinking lines; renderedLineCount was ${geometry.renderedLineCount}`);
    assert.ok(geometry.lineHeightSource === 'rendered-line',
      `the line height comes from a rendered line, not a style fallback (source: ${geometry.lineHeightSource})`);
    assert.ok(geometry.lineHeight > 0, `the phone viewport renders at least one real line; lineHeight was ${geometry.lineHeight}`);
    let linesVisible = geometry.textVisibleHeight / geometry.lineHeight;
    assert.ok(linesVisible >= 2.4,
      `the phone text band also offers at least 2.4 visible lines; measured ${linesVisible.toFixed(2)}`);
  } finally {
    await browser.close().catch(() => {});
    await fixture.close();
  }
});
