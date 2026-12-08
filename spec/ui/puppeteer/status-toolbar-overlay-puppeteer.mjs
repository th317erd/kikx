'use strict';

// Status-bar + toolbar + STOP overhaul (owner change, 2026-11-05):
//
//   1. mobile status bar keeps the connection DOT, drops the words;
//   2. the tokens WORD is the traced SVG icon (desktop and mobile);
//   3. Debug moved out of the status bar; it and Raw now live in the eye popup
//      BELOW the Hidden gate (owner change, 2026-11-14: "put these two items
//      down at the bottom with Hidden");
//   4. counts collapse to bare slash-joined numbers: `1 / 0 / 1234 / 234`;
//   A. mobile toolbar: the eye becomes a ⋮ popup carrying every toolbar action
//      with the filter checkboxes underneath them;
//   B. STOP floats horizontally centered ABOVE the input field, never beside
//      Send, on both desktop and mobile.
//
// Geometry and visibility are the point here — mini-dom cannot see either.

import assert from 'node:assert/strict';
import test from 'node:test';

import puppeteer from 'puppeteer-core';

import { findChromeExecutable, startStagehandUIServer } from '../stagehand/stagehand-test-utils.mjs';

function frames(count) {
  return Array.from({ length: count }, (_value, index) => {
    let number = index + 1;
    let timestamp = 1781035260000000 + number * 1000000;
    return {
      id: `ovl_frame_${number}`,
      type: number % 2 === 0 ? 'UserMessage' : 'AgentMessage',
      sessionID: 'session_ovl',
      interactionID: `ovl_interaction_${number}`,
      authorType: number % 2 === 0 ? 'user' : 'agent',
      authorID: number % 2 === 0 ? 'ovl_user' : 'ovl_agent',
      authorDisplayName: number % 2 === 0 ? 'Wyatt' : 'Overlay Agent',
      hidden: false,
      deleted: false,
      order: number,
      timestamp,
      createdAt: timestamp,
      updatedAt: timestamp,
      content: { text: `Overlay message ${number}` },
    };
  });
}

function rectProbe(page) {
  return page.evaluate(() => {
    const rect = (selector) => {
      const node = document.querySelector(selector);
      if (!node) return null;
      const box = node.getBoundingClientRect();
      return { x: box.x, y: box.y, width: box.width, height: box.height, right: box.right, bottom: box.bottom };
    };
    // Absent = the computed default for a node that does not exist: 'none'
    // (the contract every consumer below documents — "display: none as the
    // computed default for a node that does not exist"). Owner's 19f35963
    // removed the send control ENTIRELY, so its probe reads absent on every
    // viewport — which satisfies the no-send property even more strongly than
    // a hidden node would. Every other consumer here probes nodes that exist
    // (hidden or shown), so this default changes nothing else.
    const display = (selector) => {
      const node = document.querySelector(selector);
      return node ? getComputedStyle(node).display : 'none';
    };
    // Vision property 6: the send control was removed from the message
    // surface outright (enterkeyhint="send" on the textarea is the only
    // affordance), so this probe is ABSENT-by-design on every device.
    const sendDisplay = display('.kikx-send-button--touch');
    const stats = document.querySelector('.kikx-statusbar__stats');
    const tokens = document.querySelector('.kikx-statusbar__tokens');
    return {
      connectionDisplay: display('.kikx-statusbar__connection'),
      dotRect: rect('.kikx-statusbar__dot'),
      labelCount: document.querySelectorAll('.kikx-statusbar__stat-label').length,
      sepCount: document.querySelectorAll('.kikx-statusbar__stat-sep').length,
      statsText: stats ? stats.textContent.replace(/\s+/g, '') : null,
      statusbarHasDebug: Boolean(document.querySelector('.kikx-statusbar .kikx-debug-toggle')),
      tokensHasIcon: Boolean(tokens?.querySelector('svg[data-icon="tokens"]')),
      tokensViewBox: tokens?.querySelector('svg[data-icon="tokens"]')?.getAttribute('viewBox') || null,
      tokensBBox: (() => {
        const path = tokens?.querySelector('svg[data-icon="tokens"] path');
        if (!path) return null;
        const box = path.getBBox();
        return { width: box.width, height: box.height };
      })(),
      tokensText: tokens ? tokens.textContent.trim() : null,
      eyeDisplay: display('kikx-frame-filter-popup'),
      actionsDisplay: display('.kikx-window__actions'),
      overflowDisplay: display('kikx-overflow-popup'),
      overflowIcon: Boolean(document.querySelector('.kikx-overflow__button svg[data-icon="dots-vertical"]')),
      // View toggles moved into the eye popup (owner change, 2026-11-14), so the
      // bar must carry no Raw/Debug chip at all while the popup carries both,
      // below the Hidden gate.
      barViewChips: document.querySelectorAll('.kikx-raw-toggle, .kikx-debug-toggle').length,
      eyeViewKeys: [ ...(document.querySelector('.kikx-frame-filter__view')?.querySelectorAll('[data-view-key]') || []) ]
        .map((row) => row.dataset.viewKey),
      viewBlockIsAfterGate: (() => {
        let panel = document.querySelector('.kikx-frame-filter__panel');
        let gate = panel?.querySelector('.kikx-frame-filter__gate');
        let view = panel?.querySelector('.kikx-frame-filter__view');
        if (!gate || !view) return null;
        return Boolean(gate.compareDocumentPosition(view) & Node.DOCUMENT_POSITION_FOLLOWING);
      })(),
      eyeButton: rect('.kikx-frame-filter__button'),
      // Only RENDERED copies count: on mobile the bar's copy is display:none and
      // the menu's copy sits in a closed panel, so a raw node count would lie.
      participantsRendered: [ ...document.querySelectorAll('.kikx-participants__button') ]
        .filter((node) => node.getClientRects().length > 0).length,
      participantsAfterEye: (() => {
        let eye = document.querySelector('.kikx-topbar__search-group > kikx-frame-filter-popup');
        if (!eye) return null;
        return eye.nextElementSibling?.localName || null;
      })(),
      participantsButton: rect('.kikx-participants__button'),
      // Probed even though it must be absent: reading the node is what makes
      // `stop === null` a measurement rather than an unasserted hope.
      stop: rect('.kikx-stop-button'),
      stopTag: document.querySelector('.kikx-stop-button')?.localName || null,
      textareaRight: (() => {
        const node = document.querySelector('textarea[name="message"]');
        return node ? node.getBoundingClientRect().right : null;
      })(),
      composer: rect('.kikx-composer'),
      sendLabel: rect('.kikx-send-button__label'),
      sendHint: rect('.kikx-send-button__hint'),
      textarea: rect('textarea[name="message"]'),
      send: rect('.kikx-send-button'),
      sendDisplay,
      viewport: { width: innerWidth, height: innerHeight },
      documentOverflowX: document.documentElement.scrollWidth > innerWidth + 1,
    };
  });
}

function assertShared(bar) {
  assert.ok(bar.dotRect && bar.dotRect.width > 0, 'the connection dot must stay visible');
  assert.equal(bar.labelCount, 0, 'no label text anywhere');
  assert.equal(bar.sepCount, 3, 'three slash separators join the four counts');
  assert.match(bar.statsText || '', /^\d+(\/\d+){3}$/, `counts must read as bare numbers, got "${bar.statsText}"`);
  assert.equal(bar.statusbarHasDebug, false, 'Debug is gone from the status bar');
  assert.ok(bar.tokensHasIcon, 'the tokens cell carries the traced SVG icon');
  assert.ok(bar.tokensBBox && bar.tokensBBox.width > 100 && bar.tokensBBox.height > 100,
    `the tokens icon must draw real geometry, got ${JSON.stringify(bar.tokensBBox)}`);
  // The glyph follows its viewBox aspect (square circled-T, portrait
  // crossbar mark — whatever assets/icons/tokens.svg currently traces to),
  // rather than pinning one specific drawing.
  {
    const [ , ,vbWidth, vbHeight ] = String(bar.tokensViewBox || '').split(/\s+/).map(Number);
    const viewBoxRatio = vbHeight ? vbWidth / vbHeight : NaN;
    const bboxRatio = bar.tokensBBox.width / bar.tokensBBox.height;
    assert.ok(Math.abs(bboxRatio - viewBoxRatio) <= 0.1,
      `the glyph aspect must match its viewBox (bbox ${bboxRatio.toFixed(2)}, viewBox ${viewBoxRatio.toFixed(2)})`);
  }
  assert.match(bar.tokensText || '', /^\d[\d,]*$/, `the tokens cell is icon + number, got "${bar.tokensText}"`);
  // Owner change (2026-11-14): "I want the RAW and DEBUG items to be under the
  // Filter popup menu with the Eye icon ... put these two items down at the
  // bottom with Hidden." The bar keeps no view chips; the popup carries both.
  assert.equal(bar.barViewChips, 0, 'no Raw/Debug chip anywhere in the bar');
  assert.deepEqual(bar.eyeViewKeys, [ 'raw', 'debug' ],
    'the eye popup carries Raw then Debug, in the order the owner named them');
  assert.equal(bar.viewBlockIsAfterGate, true, 'the view toggles sit BELOW the Hidden gate');

  // NO STOP ON THE MESSAGE SURFACE (Vision property 6, condition 2).
  //
  // This block used to assert the geometry, colour, hold duration and caption of a
  // `.kikx-stop-button` that sat under Send. That control is gone: STOP now lives
  // on each agent's brain (`.kikx-thinking-tip__stop`), where a press targets one
  // agent instead of the whole team.
  //
  // INVERTED, not deleted. "The quiet surface carries no stop" is a property of
  // the finished system, so it should fail loudly if a composer STOP ever returns.
  // Deleting the assertions would have made the surface silently regressible.
  assert.equal(bar.stop, null, 'the composer carries no STOP control');
  assert.equal(bar.stopTag, null, 'no stop element of any kind remains in the composer');

  // NO SEND ON THE MESSAGE SURFACE (Vision property 6, condition 2, first half).
  //
  // This block used to assert a two-line "Send"/"(Enter)" stack whenever the
  // control was painted, i.e. on touch. The control is gone on every viewport
  // now: the premise behind the touch exception (a phone cannot submit without a
  // button) was measured false, and the textarea carries `enterkeyhint="send"`
  // instead. INVERTED rather than deleted, so the surface stays un-regressible.
  assert.equal(bar.sendDisplay, 'none',
    'the composer must paint no send control on ANY viewport');
  assert.ok(!bar.send || (bar.send.width === 0 && bar.send.height === 0),
    `no send control may occupy layout, got ${JSON.stringify(bar.send)}`);
  assert.equal(bar.sendLabel, null, 'the Send label is gone with the control');
  assert.equal(bar.sendHint, null, 'the (Enter) hint line is gone with the control');
}

// Shared by both viewports: the quiet surface is now the SAME on both, so there
// is no difference for a per-viewport assertion to express.
function assertQuietSurface(bar) {
  // One assertion for both viewports, because the property is now the same on
  // both. The old split (quiet on desktop, a 44px control on touch) is gone:
  // see spec/ui/playwright/composer-quiet-surface-playwright.mjs, which presses
  // a real Enter key at a phone viewport and requires a message POST.
  //
  // The node is unrendered, not hidden, so BOTH facts are pinned: it must not
  // paint (`display: none` as the computed default for a node that does not
  // exist) and it must not occupy any layout box.
  assert.equal(bar.sendDisplay, 'none',
    'Vision property 6: the message surface must paint no Send control on any viewport');
  assert.ok(!bar.send || (bar.send.width === 0 && bar.send.height === 0),
    `no send control may occupy layout, got ${JSON.stringify(bar.send)}`);
}

test('Puppeteer status bar + toolbar overflow + floating STOP on mobile and desktop', async (t) => {
  let chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('Puppeteer status/toolbar overlay coverage requires Chrome');
    return;
  }

  let fixture = await startStagehandUIServer({
    sessions: [ { id: 'session_ovl', title: 'Overlay Session', messageCount: 8 } ],
    agents: [ { id: 'ovl_agent', name: 'Overlay Agent', pluginID: 'test-agent', enabled: true } ],
  });
  fixture.frameRuntime.framesBySessionID.set('session_ovl', frames(8));

  let browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: process.env.KIKX_PUPPETEER_HEADLESS === '0' ? false : 'new',
    args: [ '--no-sandbox', '--disable-setuid-sandbox' ],
  });

  try {
    // ---- Mobile ----------------------------------------------------------
    let mobile = await browser.newPage();
    await mobile.setViewport({ width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
    await mobile.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1');
    await mobile.evaluateOnNewDocument(() => {
      sessionStorage.setItem('kikx.auth.session', JSON.stringify({ token: 'ovl-token', refresh_token: 'ovl-refresh' }));
    });
    await mobile.goto(`${fixture.baseURL}/?session=session_ovl`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await mobile.waitForSelector('.kikx-thread-scrollview', { timeout: 15000 });
    await new Promise((resolve) => setTimeout(resolve, 350));

    let m = await rectProbe(mobile);
    assertShared(m);
    assertQuietSurface(m);
    assert.equal(m.connectionDisplay, 'none', 'mobile drops the connection TEXT');
    assert.equal(m.eyeDisplay, 'none', 'the eye gives its slot to the ⋮ on mobile');
    assert.equal(m.actionsDisplay, 'none', 'the actions cluster moves into the ⋮ menu on mobile');
    assert.match(m.overflowDisplay, /^(block|inline-block)$/, 'the ⋮ is shown on mobile');
    assert.ok(m.overflowIcon, 'the ⋮ carries the vertical triple-dot icon');
    assert.equal(m.documentOverflowX, false, 'nothing overflows horizontally');
    // The Participants button now lives in the bar's search group, where the
    // eye already yields its slot to the ⋮ at this width. Neither copy may be
    // reachable while the menu is shut, or the compact bar shows it twice.
    assert.equal(m.participantsRendered, 0,
      'the closed compact bar offers no Participants button -- it travels with the ⋮');

    // Open the menu: actions on top, filter checkboxes underneath.
    await mobile.click('.kikx-overflow__button');
    await mobile.waitForFunction(() => {
      let panel = document.querySelector('.kikx-overflow__panel');
      return panel && !panel.hidden;
    }, { timeout: 5000 });

    let menu = await mobile.evaluate(() => {
      let panel = document.querySelector('.kikx-overflow__panel');
      let text = panel ? panel.textContent : '';
      let rows = [...(panel?.querySelectorAll('.kikx-overflow__filters .kikx-frame-filter__row') || [])];
      return {
        hasRaw: text.includes('Raw'),
        hasDebug: text.includes('Debug'),
        hasSettings: Boolean(panel.querySelector('.kikx-settings-open')),
        hasAdd: /\+\s*Add/.test(text),
        dividerCount: panel.querySelectorAll('.kikx-overflow__divider').length,
        embeddedPanelVisible: (() => {
          let embedded = panel.querySelector('.kikx-overflow__filters .kikx-frame-filter__panel');
          return Boolean(embedded) && !embedded.hidden;
        })(),
        filterRowCount: rows.length,
        hiddenChecked: rows.find((row) => row.dataset.filterKey === 'deleted')
          ?.querySelector('input')?.checked ?? null,
        viewKeys: [ ...panel.querySelectorAll('.kikx-frame-filter__view [data-view-key]') ]
          .map((row) => row.dataset.viewKey),
        participantsRendered: [ ...document.querySelectorAll('.kikx-participants__button') ]
          .filter((node) => node.getClientRects().length > 0).length,
        panelBottom: panel.getBoundingClientRect().bottom,
        viewportHeight: innerHeight,
      };
    });
    assert.ok(menu.hasRaw && menu.hasDebug && menu.hasAdd,
      `the menu must carry every toolbar action; got ${JSON.stringify(menu)}`);
    // Owner ruling (2026-11-07): settings is brand-only — no cluster gear, so
    // no overflow row either. Brand stays visible on mobile above this menu.
    assert.equal(menu.hasSettings, false,
      'Settings is NOT an overflow action — the brand mark is its only entry');
    assert.equal(menu.dividerCount, 1, 'one divider between actions and filters');
    assert.ok(menu.embeddedPanelVisible, 'the filter checkboxes render open at the bottom');
    assert.ok(menu.filterRowCount >= 5, `expected master + categories + Hidden, got ${menu.filterRowCount}`);
    assert.equal(menu.hiddenChecked, false, 'the Hidden gate starts off');
    assert.ok(menu.panelBottom <= menu.viewportHeight + 1, 'the menu fits the phone viewport');
    assert.deepEqual(menu.viewKeys, [ 'raw', 'debug' ],
      'the merged menu keeps the eye\'s own view toggles, in owner order');
    assert.equal(menu.participantsRendered, 1,
      'exactly ONE Participants button is reachable on mobile -- the bar copy yields to the menu');

    // Toggling a filter from the menu writes app state.
    await mobile.click('.kikx-overflow__filters [data-filter-key="deleted"]');
    await mobile.waitForFunction(
      () => document.querySelector('kikx-app')._state.frameFilters?.deleted === true,
      { timeout: 5000 },
    );

    // Escape closes the menu.
    await mobile.keyboard.press('Escape');
    await mobile.waitForFunction(() => {
      let panel = document.querySelector('.kikx-overflow__panel');
      return panel && panel.hidden;
    }, { timeout: 5000 });
    await mobile.close();

    // ---- Desktop ---------------------------------------------------------
    let desktop = await browser.newPage();
    await desktop.setViewport({ width: 1280, height: 800 });
    await desktop.evaluateOnNewDocument(() => {
      sessionStorage.setItem('kikx.auth.session', JSON.stringify({ token: 'ovl-token', refresh_token: 'ovl-refresh' }));
    });
    await desktop.goto(`${fixture.baseURL}/?session=session_ovl`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await desktop.waitForSelector('.kikx-thread-scrollview', { timeout: 15000 });
    await new Promise((resolve) => setTimeout(resolve, 350));

    let d = await rectProbe(desktop);
    assertShared(d);
    assertQuietSurface(d);
    assert.notEqual(d.connectionDisplay, 'none', 'desktop keeps the connection text');
    assert.notEqual(d.eyeDisplay, 'none', 'desktop keeps the eye');
    assert.notEqual(d.actionsDisplay, 'none', 'desktop keeps the actions cluster');
    assert.equal(d.overflowDisplay, 'none', 'no ⋮ on desktop');
    assert.equal(d.documentOverflowX, false, 'nothing overflows horizontally on desktop');

    // Participants was moved to sit immediately right of the eye at the eye's
    // height (owner change, 2026-11-14). Geometry only, so it is asserted here
    // where the eye is actually laid out.
    assert.equal(d.participantsAfterEye, 'kikx-participants-popup',
      "Participants is the eye's immediate next sibling in the bar");
    assert.ok(d.participantsButton && d.participantsButton.width > 0, 'Participants renders on desktop');
    assert.ok(d.eyeButton && d.eyeButton.height > 0, 'the eye button renders on desktop');
    assert.ok(Math.abs(d.participantsButton.height - d.eyeButton.height) <= 0.5,
      `Participants must be the eye's height (participants=${d.participantsButton.height}, eye=${d.eyeButton.height})`);

    // There is no stop control left on this surface to hold, so the hold-to-stop
    // contract cannot be exercised here. It moved with the control and is covered
    // where the control now lives: spec/ui/playwright/brain-stop-playwright.mjs
    // presses the brain hexagon and asserts the resulting cancel request.
    //
    // What remains this spec's business is the negative, and it is asserted
    // per-family rather than by one selector, because a replacement control would
    // most plausibly arrive as a different component of the same kind.
    const stoppables = await desktop.evaluate(() => ({
      composerStops: document.querySelectorAll('.kikx-stop-button').length,
      confirmButtons: document.querySelectorAll('aeor-confirm-button').length,
      // `aeor-progress-button` stopped being STOP-specific: it is now the shared
      // round DISMISS control every message frame builds
      // (message-frame-element.mjs `createDismissControl`, class
      // `kikx-update__dismiss`, duration 0). Counting the TAG therefore counts
      // dismiss buttons, which are supposed to be there — the old zero-count was
      // pinning an accident of which control happened to use the component.
      //
      // The negative this spec exists for is "no STOP control remains", so it now
      // asks that of the component kind the replacement would most plausibly
      // arrive as: a progress button that is NOT a dismiss control.
      dismissProgressButtons: [ ...document.querySelectorAll('aeor-progress-button') ]
        .filter((node) => node.classList.contains('kikx-update__dismiss')).length,
      foreignProgressButtons: [ ...document.querySelectorAll('aeor-progress-button') ]
        .filter((node) => !node.classList.contains('kikx-update__dismiss')).length,
    }));
    assert.equal(stoppables.composerStops, 0, 'no composer STOP exists to hold');
    assert.equal(stoppables.confirmButtons, 0, 'no hold-to-confirm control remains on the surface');
    assert.equal(stoppables.foreignProgressButtons, 0,
      'no STOP/ring control arrived as a progress button; every progress button on the surface is the shared Dismiss control');
    assert.ok(stoppables.dismissProgressButtons > 0,
      'the dismiss controls are present, which is what makes the assertion above meaningful rather than vacuous');
    await desktop.close();
  } finally {
    await browser.close();
    await fixture.close();
  }
});
