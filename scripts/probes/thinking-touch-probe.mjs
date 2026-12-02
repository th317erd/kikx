'use strict';

// Does a TOUCH open the thinking popup today?
//
// The owner's premise for "flip the popup UP" is that upward placement works on
// desktop AND mobile. That premise only holds if the popup can be opened on a
// touch device at all. This probe measures the current behaviour rather than
// assuming it.
//
// Arm 1 (hover):     mouse hover, the desktop path.
// Arm 2 (tap):       touchscreen.tap on the brain. Chrome synthesises
//                    compatibility mouse events after a tap, so this may open
//                    via mouseenter.
// Arm 3 (longpress): touchStart, hold 600ms, touchEnd.
// Arm 4 (CONTROL):   tap 250px away from the brain. If the popup opens here too,
//                    the probe is measuring something other than the gesture and
//                    arms 2/3 mean nothing.
//
// Each arm starts from a fresh page so one arm's state cannot mask another's.

import puppeteer from 'puppeteer-core';

import {
  findChromeExecutable,
  startStagehandUIServer,
} from '../../spec/ui/stagehand/stagehand-test-utils.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const tipState = (page) => page.evaluate(() => {
  let tip = document.querySelector('.kikx-thinking-tip');
  let brain = document.querySelector('.kikx-thinking-brain');
  if (!brain)
    return { brain: false };
  if (!tip)
    return { brain: true, tip: false };
  let style = getComputedStyle(tip);
  let rect = tip.getBoundingClientRect();
  let brainRect = brain.getBoundingClientRect();
  return {
    brain: true,
    tip: true,
    hidden: tip.hidden === true,
    display: style.display,
    visibility: style.visibility,
    opacity: style.opacity,
    height: Math.round(rect.height),
    tipBottom: Math.round(rect.bottom),
    brainTop: Math.round(brainRect.top),
    opensUpward: rect.height > 0 ? rect.bottom <= brainRect.top + 1 : null,
  };
});

const visible = (state) => state.brain && state.tip && state.hidden === false
  && state.display !== 'none' && state.visibility !== 'hidden' && Number(state.opacity) > 0;

async function arm(browser, fixture, name, gesture) {
  let page = await browser.newPage();
  await page.setViewport({ width: 390, height: 700, isMobile: true, hasTouch: true });
  await page.evaluateOnNewDocument(() => {
    sessionStorage.setItem('kikx.auth.session', JSON.stringify({ token: 'puppeteer-test-token', refresh_token: 'puppeteer-test-refresh' }));
  });
  await page.goto(`${fixture.baseURL}/?view=thread`, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForSelector('kikx-thinking-rack', { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('kikx-app')?._state?.selectedSessionID === 'session_1', { timeout: 10000 });

  await page.evaluate(() => {
    let app = document.querySelector('kikx-app');
    for (let frame of [
      { id: 'resp_1:typing', type: 'BeginTyping', phantom: true, responseFrameID: 'resp_1', content: { agentID: 'agent_1', agentName: 'Zav' } },
      { id: 'resp_1:thinking', type: 'AgentThinking', phantom: true, responseFrameID: 'resp_1', content: { text: 'reason line\nsecond line' } },
    ])
      app._onRuntimeEvent({ data: JSON.stringify({ type: 'frame.phantom', sessionID: 'session_1', frame: { sessionID: 'session_1', ...frame } }) });
  });
  await delay(300);

  let before = await tipState(page);
  let box = await page.evaluate(() => {
    let brain = document.querySelector('.kikx-thinking-brain');
    let rect = brain.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });

  await gesture(page, box);

  let immediate = await tipState(page);
  await delay(400);
  let settled = await tipState(page);

  await page.close();
  return { name, before, immediate, settled, box };
}

let chromePath = findChromeExecutable();
if (!chromePath) {
  console.log('SKIP: no Chrome executable found');
  process.exit(0);
}

let fixture = await startStagehandUIServer({
  sessions: [ { id: 'session_1', title: 'Touch', messageCount: 0 } ],
});

let browser = await puppeteer.launch({
  executablePath: chromePath,
  headless: 'new',
  args: [ '--no-sandbox', '--disable-setuid-sandbox' ],
});

let results = [];
try {
  results.push(await arm(browser, fixture, 'hover', async (page, box) => {
    await page.mouse.move(box.x, box.y);
  }));

  results.push(await arm(browser, fixture, 'tap', async (page, box) => {
    await page.touchscreen.tap(box.x, box.y);
  }));

  results.push(await arm(browser, fixture, 'longpress', async (page, box) => {
    await page.touchscreen.touchStart(box.x, box.y);
    await delay(600);
    await page.touchscreen.touchEnd();
  }));

  // CONTROL: a tap far from the brain must NOT open the popup.
  results.push(await arm(browser, fixture, 'CONTROL-tap-elsewhere', async (page, box) => {
    await page.touchscreen.tap(box.x + 250, Math.max(20, box.y - 250));
  }));
} finally {
  await browser.close();
  await fixture.close?.();
}

console.log('HAS_TOUCH viewport 390x700 isMobile\n');
for (let result of results) {
  let opened = visible(result.settled);
  console.log(`--- ${result.name} ---`);
  console.log(`  brain at ${Math.round(result.box.x)},${Math.round(result.box.y)}`);
  console.log(`  before  : visible=${visible(result.before)} hidden=${result.before.hidden}`);
  console.log(`  settled : visible=${opened} hidden=${result.settled.hidden} h=${result.settled.height} opensUpward=${result.settled.opensUpward}`);
}

let hoverOpens = visible(results[0].settled);
let tapOpens = visible(results[1].settled);
let longPressOpens = visible(results[2].settled);
let controlOpens = visible(results[3].settled);

console.log(`\nhover opens      = ${hoverOpens}`);
console.log(`tap opens        = ${tapOpens}`);
console.log(`longpress opens  = ${longPressOpens}`);
console.log(`CONTROL elsewhere= ${controlOpens}  (must be false)`);

if (controlOpens) {
  console.log('\nFAIL: the control opened the popup, so no gesture measurement here is meaningful.');
  process.exit(1);
}

let mobileOpenable = tapOpens || longPressOpens;
console.log(`\nMOBILE_OPENABLE = ${mobileOpenable}`);
console.log(`UPWARD_ON_MOBILE = ${tapOpens ? results[1].settled.opensUpward : results[2].settled.opensUpward}`);
process.exit(mobileOpenable ? 0 : 1);
