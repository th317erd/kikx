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
    let stop = document.querySelector('.kikx-thinking-tip__stop');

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
} finally {
  await browser.close();
}
