// Prove the SERVED brain-STOP module EXECUTES at the public origin.
//
// The byte check proves kikx3 serves the right file. It does not prove the file
// parses, registers, and produces a pressable hexagon where it is served from: a
// truncated response, an edge HTML error page returned with 200, or a syntax
// error would all still satisfy "the bytes changed".
//
// Two facts about the producer that this must respect (both read from
// src/client/components/kikx-thinking-panel.mjs, not guessed):
//   1. the tip is appended to document.body (line ~145), NOT inside the element,
//      so querying the element's subtree finds nothing on a healthy panel;
//   2. the STOP starts `hidden` and is only revealed once an agentID arrives
//      (_applyStopAvailability), so a panel with no entry legitimately has no
//      visible STOP.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const ORIGIN = process.env.KIKX_PUBLIC_ORIGIN || 'https://kikx3.taraani.org';

let browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || '/opt/google/chrome/chrome',
  args: [ '--no-sandbox', '--disable-dev-shm-usage' ],
});

try {
  let page = await browser.newPage();
  let errors = [];
  page.on('pageerror', (error) => errors.push(String(error?.message || error)));

  let response = await page.goto(ORIGIN + '/', { waitUntil: 'domcontentloaded', timeout: 45000 });
  assert.equal(response.status(), 200, 'the public origin answers 200');

  let result = await page.evaluate(async () => {
    let module = await import('/client/components/kikx-thinking-panel.mjs');
    let defined = Boolean(customElements.get('kikx-thinking-panel'));
    let exported = Object.keys(module);

    let element = document.createElement('kikx-thinking-panel');
    document.body.append(element);
    // Supply an identity: without one the STOP is deliberately hidden.
    element.setEntry({ id: 'probe', agentID: 'agent_1', name: 'Probe', text: 'line one\nline two' });
    await new Promise((resolve) => setTimeout(resolve, 120));

    let tip = document.querySelector('.kikx-thinking-tip');

    // The tip starts `hidden` and is only shown by _positionTip(), which needs a
    // brain element to anchor to. A bare origin has no authenticated rack, so the
    // element exists but has no layout: every box below would be 0x0. Reveal it
    // the same way the component does, then let a frame settle so the grid lays
    // out before anything is measured. Without this the geometry assertions are
    // vacuous (0 >= 0 * 2 is true) and the probe reports a false PASS.
    if (tip && tip.hidden) {
      tip.hidden = false;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }

    let stop = document.querySelector('.kikx-thinking-tip__stop');
    let rail = document.querySelector('.kikx-thinking-tip__rail');
    let windowEl = document.querySelector('.kikx-thinking-tip__window');

    // A box in viewport coordinates. `null` when the element is absent, so the
    // assertions below can tell "no rail at all" from "rail in the wrong place".
    let box = (node) => {
      if (!node) return null;
      let r = node.getBoundingClientRect();
      return { x: r.x, y: r.y, left: r.left, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
    };

    return {
      defined,
      exported,
      tipAttachedToBody: Boolean(tip && tip.parentElement === document.body),
      stopPresent: Boolean(stop),
      stopHidden: stop ? stop.hidden : null,
      ariaLabel: stop ? stop.getAttribute('aria-label') : null,
      clipPath: stop ? getComputedStyle(stop).clipPath : null,
      stopPointerEvents: stop ? getComputedStyle(stop).pointerEvents : null,
      tipPointerEvents: tip ? getComputedStyle(tip).pointerEvents : null,
      backgroundColor: stop ? getComputedStyle(stop).backgroundColor : null,
      backgroundImage: stop ? getComputedStyle(stop).backgroundImage : null,
      // Geometry: the ONLY thing that distinguishes "STOP in its own left rail"
      // from "STOP stacked underneath the text". A hexagon looks identical either way.
      stopBox: box(stop),
      railBox: box(rail),
      windowBox: box(windowEl),
      tipBox: box(tip),
      railDisplay: rail ? getComputedStyle(rail).display : null,
      stopInsideRail: Boolean(stop && rail && stop.parentElement === rail),
      stopInsideWindow: Boolean(stop && windowEl && windowEl.contains(stop)),
    };
  });

  assert.equal(result.defined, true, 'the served module registers <kikx-thinking-panel>');
  assert.ok(result.exported.length > 0, 'the served module exports something');
  assert.equal(result.tipAttachedToBody, true, 'the tip attaches to document.body');
  assert.equal(result.stopPresent, true, 'a STOP control exists in the rendered tree');
  assert.equal(result.stopHidden, false, 'the STOP is visible once the agent is identified');
  assert.match(String(result.ariaLabel || ''), /Probe/, 'the STOP names the agent it stops');

  // The hexagon is the point: a rectangle would satisfy "a control exists".
  assert.match(String(result.clipPath), /polygon/i,
    `STOP is clipped to a polygon, got ${result.clipPath}`);
  assert.match(String(result.clipPath), /25%\s*0%/,
    `the polygon carries the hexagon vertices, got ${result.clipPath}`);

  // Only the control is hittable; the window stays transparent to the pointer.
  assert.equal(result.stopPointerEvents, 'auto', 'the STOP itself is pressable');
  assert.equal(result.tipPointerEvents, 'none',
    'the tip container stays transparent so it cannot block the thread');

  // ---- The layout the owner asked for -------------------------------------
  //
  // These are the assertions that FAIL on the old stacked panel. Without them the
  // probe says "the module executes", which is true of both layouts.
  assert.equal(result.stopPresent, true, 'a STOP exists to place');
  assert.ok(result.railBox, 'the STOP has a container of its own (a rail)');
  assert.equal(result.stopInsideRail, true,
    'the STOP is a child of the rail, not of the text window');
  assert.equal(result.stopInsideWindow, false,
    'the STOP is NOT inside the thinking-text window');

  let stop = result.stopBox;
  let rail = result.railBox;
  let windowBox = result.windowBox;
  assert.ok(windowBox, 'the thinking text occupies a window element');

  // A box that never laid out measures 0x0. Asserting relationships on such a box
  // is meaningless -- and worse, `0 >= 0 * 2` PASSES. Name it explicitly so a
  // measurement failure can never masquerade as the layout the owner asked for.
  for (let [label, box] of [['STOP', stop], ['rail', rail], ['text window', windowBox], ['tip', result.tipBox]]) {
    assert.ok(box && box.width > 1 && box.height > 1,
      `the ${label} box has real layout before being measured (got ${box ? box.width + 'x' + box.height : 'null'})`);
  }

  // Left of the text, not below it: the STOP's right edge stops before the text
  // column begins. Stacked layout puts them at the same left edge instead.
  assert.ok(stop.right <= windowBox.left + 1,
    `the STOP sits LEFT of the text (stop.right ${stop.right.toFixed(1)} <= window.left ${windowBox.left.toFixed(1)})`);
  assert.ok(stop.right <= rail.right + 1, 'the STOP is inside the rail\'s own horizontal span');

  // "Double the vertical space": the band must be at least twice the STOP height.
  // Old stacked panel measured 34.5px of band against a 42.4px STOP, so this
  // threshold is below 1x there and comfortably above 2x here.
  assert.ok(windowBox.height >= stop.height * 2,
    `the text band is at least double the STOP height (band ${windowBox.height.toFixed(1)} >= 2 x ${stop.height.toFixed(1)})`);

  assert.deepEqual(errors, [], 'the public origin raised no page errors');

  console.log('PUBLIC_MODULE_EXECUTES=YES');
  console.log(`  origin:              ${ORIGIN}`);
  console.log(`  elements defined:    ${result.defined}`);
  console.log(`  exports:             ${result.exported.join(', ') || '(none)'}`);
  console.log(`  tip on document.body: ${result.tipAttachedToBody}`);
  console.log(`  STOP visible:        ${!result.stopHidden}`);
  console.log(`  STOP aria-label:     ${result.ariaLabel}`);
  console.log(`  STOP clip-path:      ${result.clipPath}`);
  console.log(`  STOP background:     ${result.backgroundImage}`);
  // The red is a GRADIENT, so backgroundColor is rgba(0,0,0,0) by design.
  // Asserting on backgroundColor would call a correctly-painted STOP invisible.
  assert.match(String(result.backgroundImage), /gradient/i, 'the STOP paints a red gradient');
  assert.match(String(result.backgroundImage), /210, 59, 59|#d23b3b/i, 'the gradient is the STOP red');
  console.log(`  pointer-events:      stop=${result.stopPointerEvents} tip=${result.tipPointerEvents}`);
  let g = (b) => (b ? `x${b.x.toFixed(0)} y${b.y.toFixed(0)} w${b.width.toFixed(1)} h${b.height.toFixed(1)} right${b.right.toFixed(1)}` : 'null');
  console.log(`  tip box:             ${g(result.tipBox)}`);
  console.log(`  rail box:            ${g(result.railBox)}  display=${result.railDisplay}`);
  console.log(`  stop box:            ${g(result.stopBox)}`);
  console.log(`  text window box:     ${g(result.windowBox)}`);
  console.log(`  stop inside rail:    ${result.stopInsideRail}  (inside window: ${result.stopInsideWindow})`);
  console.log(`  band / stop height:  ${result.windowBox && result.stopBox ? (result.windowBox.height / result.stopBox.height).toFixed(2) : 'n/a'}x`);
} finally {
  await browser.close();
}
