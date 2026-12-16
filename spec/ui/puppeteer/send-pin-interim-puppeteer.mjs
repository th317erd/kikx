'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';

import puppeteer from 'puppeteer-core';

import { findChromeExecutable, startStagehandUIServer, waitForScrollviewSettled } from '../stagehand/stagehand-test-utils.mjs';

// Owner report (2026-12-14, "low-ish priority but SUPER annoying"): when HE
// sends a message the scrollview moves only far enough to reveal the sent
// message's TITLEBAR, then stops with the body cut off — and stays there
// until the BOT responds, at which point scrolling continues correctly.
//
// The existing send-pin spec only asserts `after send N with a tall streaming
// reply` — i.e. it covers exactly the state the owner says works. The broken
// window is the INTERIM: after Enter, before any reply frame exists. This
// spec pins that window in BOTH scroll states a send can start from:
//   A. pinned at the bottom (lock pressed, follow on);
//   B. scrolled up / unpinned — the state the owner is usually in when he
//      sends a message he then expects the view to jump to.
// Product contract asserted: a send re-engages the pin (ensureAutoScrollAfterSend
// presses the lock) and the sent message must sit FULLY in view, bottom edge at
// the viewport edge — not its top/titlebar.

const SESSION = 'session_sendinterim';

function frame(id, order, type, text) {
  const timestamp = 1793328600000000 + order * 1000000;
  return {
    id,
    type,
    sessionID: SESSION,
    interactionID: `si_i_${order}`,
    authorType: type === 'UserMessage' ? 'user' : 'agent',
    authorID: type === 'UserMessage' ? 'owner' : 'agent_1',
    authorDisplayName: type === 'UserMessage' ? 'Wyatt' : 'Miri',
    hidden: false,
    deleted: false,
    order,
    timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    content: { text },
  };
}

test('Puppeteer: interim send window — the SENT message lands fully in view BEFORE any reply', async (t) => {
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('Puppeteer interim send coverage requires Chrome');
    return;
  }

  const fixture = await startStagehandUIServer({
    sessions: [ { id: SESSION, title: 'Send Interim', messageCount: 300 } ],
    agents: [ { id: 'agent_1', name: 'Miri', pluginID: 'test-agent', enabled: true } ],
  });
  fixture.frameRuntime.framesBySessionID.set(SESSION, Array.from({ length: 300 }, (_value, index) =>
    frame(`s_${index + 1}`, index + 1, 'AgentMessage', `Message ${index + 1}: ${'body words '.repeat(8)}`)));

  const browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: process.env.KIKX_PUPPETEER_HEADLESS === '0' ? false : 'new',
    args: [ '--no-sandbox', '--disable-setuid-sandbox' ],
  });

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.evaluateOnNewDocument(() => {
      sessionStorage.setItem('kikx.auth.session', JSON.stringify({ token: 't', refresh_token: 'r', expires_at: Date.now() + 86_400_000 }));
    });
    await page.goto(`http://127.0.0.1:${new URL(fixture.baseURL).port}/?session=${SESSION}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForSelector('.kikx-thread-scrollview', { timeout: 15000 });
    await waitForScrollviewSettled(page);

    const snap = () => page.evaluate(() => {
      const app = document.querySelector('kikx-app');
      const list = document.querySelector('.kikx-frame-list');
      const host = list?.closest('aeor-scrollview');
      const lock = document.querySelector('.kikx-session-toolbar__button--lock');
      const items = [ ...document.querySelectorAll('kikx-frame-item') ];
      const last = items.at(-1);
      const lr = list.getBoundingClientRect();
      const fr = last ? last.getBoundingClientRect() : null;
      return {
        near: Math.round(list.scrollHeight - list.scrollTop - list.clientHeight),
        follow: host?.follow ?? null,
        lock: lock?.getAttribute('aria-pressed') ?? 'missing',
        lastId: last?.dataset?.frameId || null,
        lastType: last?.dataset?.frameType || null,
        // How far the newest frame's bottom overshoots the viewport's bottom
        // (>0 = body below the fold = the owner's cut-off), in px.
        visualGap: fr ? Math.round(fr.bottom - lr.bottom) : null,
        frameTopVsViewportTop: fr ? Math.round(fr.top - lr.top) : null,
      };
    });

    const wheelToBottom = async () => {
      await page.mouse.move(640, 400);
      for (let i = 0; i < 14; i++) {
        await page.mouse.wheel({ deltaY: 600 });
        await new Promise((resolve) => setTimeout(resolve, 90));
      }
      await waitForScrollviewSettled(page);
    };

    const sendWithoutReply = async (text) => {
      await page.click('textarea[name="message"]');
      await page.type('textarea[name="message"]', text);
      await page.keyboard.press('Enter');
      // Wait until the SENT frame is actually the newest node — no reply is
      // ever injected in this spec; this is the interim window itself.
      await page.waitForFunction((needle) => {
        const last = [ ...document.querySelectorAll('kikx-frame-item') ].at(-1);
        return last && String(last.dataset.frameId || '').includes(needle);
      }, { timeout: 4000 }, text.replace(/\s+/g, '_')).catch(() => {});
      // Let the send-path easing/follow machinery run its course without any
      // bot activity: this is the exact moment the owner judges.
      await new Promise((resolve) => setTimeout(resolve, 700));
      return snap();
    };

    // ---- State A: pinned at the bottom, then send ------------------------
    await wheelToBottom();
    let s = await snap();
    assert.equal(s.follow, true, 'baseline: pinned before the first send');
    s = await sendWithoutReply('interim_state_a');
    assert.ok(s.near <= 40, `state A (pinned send): must sit at bottom in the interim (near=${s.near})`);
    assert.ok(Math.abs(s.visualGap ?? 999) <= 60, `state A (pinned send): sent message must be FULLY visible, not cut off below the fold (visualGap=${s.visualGap})`);
    assert.equal(s.follow, true, 'state A: send must keep the vendor follow engaged');
    assert.equal(s.lock, 'true', 'state A: the send must keep the lock pressed');

    // ---- State B: scrolled up (unpinned), then send — the owner's state --
    await page.mouse.move(640, 400);
    await page.mouse.wheel({ deltaY: -500 });
    await new Promise((resolve) => setTimeout(resolve, 450));
    s = await snap();
    assert.equal(s.follow, false, 'baseline: wheel-up released follow');
    assert.equal(s.lock, 'false', 'baseline: wheel-up released the lock');

    s = await sendWithoutReply('interim_state_b');
    assert.ok(s.near <= 40, `state B (scrolled-up send): the send must bring the view to bottom in the interim (near=${s.near})`);
    assert.ok(Math.abs(s.visualGap ?? 999) <= 60, `state B (scrolled-up send): the SENT message must be fully in view — the owner sees its titlebar only with the body cut off (visualGap=${s.visualGap})`);
    assert.equal(s.follow, true, 'state B: send must re-engage vendor follow (ensureAutoScrollAfterSend presses the lock; follow must come with it)');
    assert.equal(s.lock, 'true', 'state B: send must re-press the lock');
  } finally {
    await browser.close();
    await fixture.close?.();
  }
});
