'use strict';

// Real-browser proof for Vision property 6 / condition 2, the Send half:
//
//   "The message surface carries no Send and no STOP, and every stop in the
//    interface lives on a mind."
//
// The unit spec (spec/client/composer-quiet-surface-spec.mjs) proves the send
// control is ABSENT from the rendered composer and from the stylesheet. That is
// a fact about a DOM tree, and a DOM tree is not a surface: a node can be
// present-but-invisible, a stylesheet rule can be overridden by another file the
// spec never read, and neither fact tells you whether a real person on a real
// viewport can still send a message.
//
// So this spec asserts the two things source text cannot:
//
//   1. NOTHING PAINTS where the send control used to be. The composer is
//      measured at a desktop viewport and at a phone viewport, and in BOTH the
//      element at the point beside the textarea is not a button. A `display:
//      none` survivor would pass a DOM-absence test while still being one CSS
//      line away from appearing; a geometry test cannot be fooled that way.
//
//   2. ENTER STILL SENDS ON A PHONE. This is the load-bearing half. The reason
//      the Send button existed was the belief that a touch device cannot submit
//      without it. That belief is testable: emulate a phone, focus the textarea,
//      press Enter, and require that a message actually reaches the server.
//      If this test could not pass, removing Send would have been a regression
//      dressed as a Vision advance.
//
// A deliberate control: the same Enter press is repeated with Shift held, and
// must NOT send. Without it, "a POST happened" would not distinguish the composer
// sending from anything else on the page posting.

import assert from 'node:assert/strict';
import test from 'node:test';

import { chromium, devices } from 'playwright';

import {
  findChromeExecutable,
  startStagehandUIServer,
} from '../stagehand/stagehand-test-utils.mjs';

const MESSAGE_POST = /\/api\/v1\/sessions\/[^/]+\/messages$/;

function isMessagePost(request) {
  return request.method() === 'POST' && MESSAGE_POST.test(new URL(request.url()).pathname);
}

async function openSession(page, fixture) {
  await page.addInitScript(() => {
    sessionStorage.setItem('kikx.auth.session', JSON.stringify({
      token: 'playwright-test-token',
      refresh_token: 'playwright-test-refresh',
    }));
  });
  await page.goto(`${fixture.baseURL}/`, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.waitForSelector('kikx-session-card', { timeout: 15000 });
  await page.locator('kikx-session-card').first().locator('article.kikx-session-card').click();
  await page.waitForTimeout(500);
  await page.waitForSelector('.kikx-composer textarea[name="message"]', { timeout: 10000 });
}

// What is actually painted at the right-hand end of the input row, where the
// send control used to sit. Reading geometry rather than querying the DOM is the
// whole point: this answers "would a person see a button there", not "is a node
// called send-button in the tree".
function probeInputRowRightEdge() {
  let row = document.querySelector('.kikx-composer__input-row');
  if (!row)
    return { found: false };

  let textarea = row.querySelector('textarea[name="message"]');
  if (!textarea)
    return { found: true, textarea: false };

  let rowRect = row.getBoundingClientRect();
  let taRect = textarea.getBoundingClientRect();

  // Every interactive control in the row, measured. If a send control exists at
  // any viewport, it shows up here with real width -- which a `display: none`
  // survivor cannot fake and a DOM-absence test cannot see.
  let buttons = Array.from(row.querySelectorAll('button, [role="button"], input[type="submit"]'))
    .map((node) => {
      let rect = node.getBoundingClientRect();
      return {
        className: String(node.className || ''),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      };
    });

  // The point immediately right of the textarea -- where the Send button lived.
  // It is allowed to resolve to the row itself (the textarea's right padding);
  // what it may NOT resolve to is a control.
  let probeX = Math.min(rowRect.right - 2, taRect.right + 4);
  let probeY = taRect.top + taRect.height / 2;
  let hit = document.elementFromPoint(probeX, probeY);
  let hitIsControl = !!hit && (hit.tagName === 'BUTTON'
    || hit.getAttribute?.('role') === 'button'
    || hit.tagName === 'INPUT');

  return {
    found: true,
    textarea: true,
    buttons,
    // Horizontal room between the textarea's right edge and the row's inner
    // right edge. A send control used to occupy tens of pixels here.
    roomRightOfTextarea: Math.round(rowRect.right - taRect.right),
    probeTag: hit ? hit.tagName.toLowerCase() : null,
    probeHitIsControl: hitIsControl,
    sendControlCount: row.querySelectorAll('.kikx-send-button, .kikx-composer__actions').length,
    enterKeyHint: textarea.getAttribute('enterkeyhint'),
    placeholder: textarea.getAttribute('placeholder'),
  };
}

test('no send control paints on a desktop viewport', async () => {
  let fixture = await startStagehandUIServer();
  let browser;
  try {
    browser = await startBrowser(fixture);
    let page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await openSession(page, fixture);

    let probe = await page.evaluate(probeInputRowRightEdge);
    assert.equal(probe.found, true, 'the composer input row is rendered');
    assert.equal(probe.textarea, true, 'the message textarea is rendered');
    assert.equal(probe.sendControlCount, 0,
      'no send control and no actions row may exist in the input row');
    assert.deepEqual(probe.buttons.map((button) => button.className), ['kikx-composer-history-button'],
      `the input row must hold the history button and nothing else, got ${JSON.stringify(probe.buttons)}`);
    assert.equal(probe.probeHitIsControl, false,
      `nothing pressable may sit beside the words, but the point right of the textarea hit <${probe.probeTag}>`);
    assert.ok(probe.roomRightOfTextarea <= 16,
      `the textarea must absorb the row; ${probe.roomRightOfTextarea}px left over means something occupies it`);
    assert.equal(probe.placeholder, '(Enter sends)',
      'the placeholder is the only affordance note');
  } finally {
    await browser?.close();
    await fixture?.close?.();
  }
});

test('no send control paints on a phone viewport either', async () => {
  // The old compromise painted a control HERE and nowhere else. This is the
  // viewport that would expose it.
  let fixture = await startStagehandUIServer();
  let browser;
  try {
    browser = await startBrowser(fixture);
    let page = await browser.newPage({ ...devices['Pixel 7'] });
    await openSession(page, fixture);

    let probe = await page.evaluate(probeInputRowRightEdge);
    assert.equal(probe.found, true, 'the composer input row renders on a phone');
    assert.equal(probe.sendControlCount, 0,
      'the touch send control is gone -- the phone must not have an exception');
    assert.deepEqual(probe.buttons.map((button) => button.className), ['kikx-composer-history-button'],
      `a phone gets no send button either, got ${JSON.stringify(probe.buttons)}`);
    assert.equal(probe.probeHitIsControl, false,
      `nothing pressable may sit beside the words on a phone either, hit <${probe.probeTag}>`);
    assert.ok(probe.roomRightOfTextarea <= 16,
      `the textarea must absorb the row on a phone too; ${probe.roomRightOfTextarea}px left over`);
    assert.equal(probe.enterKeyHint, 'send',
      'the soft keyboard return key must be labelled "send", or touch users cannot discover the mechanism');
  } finally {
    await browser?.close();
    await fixture?.close?.();
  }
});

test('Enter sends from a phone viewport, which is why Send could be removed', async () => {
  let fixture = await startStagehandUIServer();
  let browser;
  try {
    browser = await startBrowser(fixture);
    let page = await browser.newPage({ ...devices['Pixel 7'] });
    await openSession(page, fixture);

    let posts = [];
    page.on('request', (request) => {
      if (isMessagePost(request))
        posts.push(request.url());
    });

    let textarea = page.locator('.kikx-composer textarea[name="message"]');

    // CONTROL: Shift+Enter must not send. Asserted first, so a stray POST cannot
    // be mistaken for the composer's.
    await textarea.fill('line one');
    await textarea.press('Shift+Enter');
    await page.waitForTimeout(400);
    assert.equal(posts.length, 0, 'Shift+Enter must not send a message');

    // The real thing: plain Enter on an emulated phone.
    await textarea.fill('sent by a phone with no send button');
    await textarea.press('Enter');

    await page.waitForFunction(() => true, null, { timeout: 1000 }).catch(() => {});
    for (let i = 0; i < 40 && posts.length === 0; i++)
      await page.waitForTimeout(100);
    // A network request may be held by the fixture; the composer clearing is the
    // user-visible half and the POST is the wire half. Require the request.
    assert.ok(posts.length >= 1,
      'plain Enter on a touch viewport must send: this is the mechanism that replaces the removed button');

    let remaining = await textarea.inputValue();
    assert.equal(remaining, '', 'a sent message clears the composer');
  } finally {
    await browser?.close();
    await fixture?.close?.();
  }
});

async function startBrowser(fixture) {
  return chromium.launch({
    executablePath: findChromeExecutable(),
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    // The fixture server is plain http on localhost.
    ...(fixture.baseURL?.startsWith('http://') ? {} : {}),
  });
}
