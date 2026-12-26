'use strict';

// Every full frame must wear the shared frame shell.
//
// Owner report (annotated screenshot, 2026-12-25): the collapsed SYSTEM
// HANDOFF card was ugly because it stripped the shared frame shell and drew a
// dashed full-width card of its own. The same class of bug existed for every
// full frame type missing from frame-colors.css's enumerated message list:
// EndTurnToolFrame (the Update report) and session-portal tool frames fell back
// to the old flat 1px/6px shell, and plugin frames would too. This test seeds
// one of each, plus a plugin-like type, and asserts the shell contract in a real
// browser.

import assert from 'node:assert/strict';
import test from 'node:test';

import puppeteer from 'puppeteer-core';

import { findChromeExecutable, startStagehandUIServer } from '../stagehand/stagehand-test-utils.mjs';

function frame(id, type, order, overrides = {}) {
  return {
    id,
    type,
    sessionID: 'session_1',
    interactionID: `int_${id}`,
    order,
    timestamp: 1781035260000000 + order,
    createdAt: 1781035260000000 + order,
    updatedAt: 1781035260000000 + order,
    hidden: false,
    deleted: false,
    ...overrides,
  };
}

test('Puppeteer: every full frame type uses the shared frame shell', async (t) => {
  let chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('Puppeteer frame-shell coverage requires Chrome');
    return;
  }

  let fixture = await startStagehandUIServer({
    sessions: [
      { id: 'session_1', title: 'Shell conformance', messageCount: 4 },
      { id: 'session_child', title: 'Child session', messageCount: 0 },
    ],
  });

  fixture.frameRuntime.framesBySessionID.set('session_1', [
    frame('agent_reference', 'AgentMessage', 1, {
      authorType: 'agent',
      authorID: 'agent_marie',
      authorDisplayName: 'Marie',
      content: { text: 'Reference agent message', status: 'complete' },
    }),
    frame('end_turn', 'EndTurnToolFrame', 2, {
      authorType: 'agent',
      authorID: 'agent_marie',
      authorDisplayName: 'Marie',
      content: {
        text: 'End-turn report body',
        summary: 'End-turn summary',
        status: 'complete',
        turnReport: true,
      },
    }),
    frame('session_portal', 'SessionCreateToolFrame', 3, {
      authorType: 'agent',
      authorID: 'agent_marie',
      authorDisplayName: 'Marie',
      content: {
        toolName: 'session-create',
        phase: 'result',
        status: 'success',
        references: [ { type: 'session', id: 'session_child', title: 'Child session' } ],
      },
    }),
    frame('plugin_frame', 'PluginFrame', 4, {
      authorType: 'agent',
      authorID: 'agent_marie',
      authorDisplayName: 'Marie',
      content: { text: 'Plugin frame body' },
    }),
  ]);

  let browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: process.env.KIKX_PUPPETEER_HEADLESS === '0' ? false : 'new',
    args: [ '--no-sandbox', '--disable-setuid-sandbox' ],
  });

  try {
    let page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });
    await page.evaluateOnNewDocument(() => {
      sessionStorage.setItem('kikx.auth.session', JSON.stringify({
        token: 'puppeteer-test-token',
        refresh_token: 'puppeteer-test-refresh',
      }));
    });

    await page.goto(`${fixture.baseURL}/?view=thread`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForSelector('kikx-frame-item[data-frame-id="plugin_frame"]', { timeout: 15000 });
    await new Promise((resolve) => setTimeout(resolve, 400));

    let measured = await page.evaluate(() => {
      let list = document.querySelector('.kikx-frame-list');
      let ids = [ 'agent_reference', 'end_turn', 'session_portal', 'plugin_frame' ];
      let frames = {};
      for (let id of ids) {
        let item = document.querySelector(`kikx-frame-item[data-frame-id="${id}"]`);
        if (!item) {
          frames[id] = null;
          continue;
        }
        let style = getComputedStyle(item);
        let meta = item.querySelector('.kikx-frame__meta');
        let metaStyle = meta ? getComputedStyle(meta) : null;
        let itemRect = item.getBoundingClientRect();
        let metaRect = meta ? meta.getBoundingClientRect() : null;
        frames[id] = {
          className: item.className,
          borderStyle: style.borderTopStyle,
          borderWidth: style.borderTopWidth,
          borderColor: style.borderTopColor,
          radius: style.borderTopLeftRadius,
          background: style.backgroundColor,
          metaBackground: metaStyle?.backgroundImage || '',
          metaInsideItem: metaRect
            ? metaRect.left >= itemRect.left - 1 && metaRect.right <= itemRect.right + 1
            : false,
          width: Math.round(itemRect.width),
          statusLabel: meta?.querySelector('.kikx-frame__meta-status-label')?.textContent || '',
          hasPortal: Boolean(item.querySelector('kikx-sub-session-frame')),
        };
      }
      return {
        listWidth: Math.round(list.getBoundingClientRect().width),
        frames,
      };
    });

    for (let [ id, frame ] of Object.entries(measured.frames)) {
      assert.ok(frame, `frame ${id} must render`);
      assert.equal(frame.borderStyle, 'solid', `${id}: border-style`);
      assert.equal(frame.borderWidth, '2px', `${id}: border-width`);
      assert.equal(frame.radius, '12px', `${id}: radius`);
      assert.notEqual(frame.background, 'rgba(0, 0, 0, 0)', `${id}: must not strip the frame background`);
      assert.notEqual(frame.background, 'rgb(20, 25, 29)', `${id}: fell back to the old flat tool shell`);
      assert.match(frame.metaBackground, /linear-gradient/, `${id}: header must use the shared gradient`);
      assert.equal(frame.metaInsideItem, true, `${id}: header must stay inside the frame bounds`);
      assert.ok(frame.width <= measured.listWidth * 0.85, `${id}: full frame must stay bounded (${frame.width}/${measured.listWidth})`);
    }

    // The Update report is agent prose: shared success treatment + Message label.
    assert.match(measured.frames.end_turn.className, /kikx-frame--status-success/);
    assert.equal(measured.frames.end_turn.statusLabel, 'Message');
    assert.equal(measured.frames.agent_reference.borderWidth, measured.frames.end_turn.borderWidth);
    assert.equal(measured.frames.agent_reference.radius, measured.frames.end_turn.radius);

    // A session portal still renders its embedded session card inside the frame.
    assert.equal(measured.frames.session_portal.hasPortal, true);
  } finally {
    await browser.close().catch(() => {});
    await fixture.close().catch(() => {});
  }
});
