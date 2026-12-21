'use strict';

// Real-browser coverage for the pinned thinking rack lifecycle. The rack is a
// projection of runtime events, not the persisted thread: it must clear on
// EndTyping even when a silenced turn emits no final AgentMessage, and it must
// render one brain for one agent even when responses overlap. Frames from other
// sessions must never leak into the selected thread's rack.

import assert from 'node:assert/strict';
import test from 'node:test';

import puppeteer from 'puppeteer-core';

import {
  findChromeExecutable,
  startStagehandUIServer,
} from '../stagehand/stagehand-test-utils.mjs';

test('Puppeteer clears the thinking rack on EndTyping and keeps one brain per agent', async (t) => {
  let chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('Puppeteer local smoke requires Chrome');
    return;
  }

  let fixture = await startStagehandUIServer({
    sessions: [
      { id: 'session_1', title: 'Thinking Rack', messageCount: 0 },
      { id: 'session_2', title: 'Other Session', messageCount: 0 },
    ],
  });

  let browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: process.env.KIKX_PUPPETEER_HEADLESS === '0' ? false : 'new',
    args: [ '--no-sandbox', '--disable-setuid-sandbox' ],
  });

  try {
    let page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.evaluateOnNewDocument(() => {
      sessionStorage.setItem('kikx.auth.session', JSON.stringify({ token: 'puppeteer-test-token', refresh_token: 'puppeteer-test-refresh' }));
    });
    await page.goto(`${fixture.baseURL}/?view=thread`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForSelector('kikx-thinking-rack', { timeout: 15000 });
    await page.waitForFunction(() => document.querySelector('kikx-app')?._state?.selectedSessionID === 'session_1', { timeout: 10000 });

    let inject = (sessionID, frames) => page.evaluate(({ sessionID, frames }) => {
      let app = document.querySelector('kikx-app');
      for (let frame of frames)
        app._onRuntimeEvent({ data: JSON.stringify({ type: 'frame.phantom', sessionID, frame: { sessionID, ...frame } }) });
    }, { sessionID, frames });

    let snapshot = () => page.evaluate(() => ({
      panels: document.querySelectorAll('kikx-thinking-panel').length,
      brains: document.querySelectorAll('.kikx-thinking-brain').length,
      ids: [ ...document.querySelectorAll('kikx-thinking-panel') ].map((panel) => panel.dataset.thinkingId),
      rackHidden: document.querySelector('kikx-thinking-rack')?.hidden === true,
      breatheAnimations: [ ...document.querySelectorAll('.kikx-thinking-brain__sprite') ].map((art) => getComputedStyle(art).animationName),
      // The emotion character is a sprite-sheet window, not an SVG: probe the
      // sheet URL and the cell offset instead of an SVG shiver animation.
      sprites: [ ...document.querySelectorAll('.kikx-thinking-brain__sprite') ].map((node) => ({
        image: getComputedStyle(node).backgroundImage,
        position: getComputedStyle(node).backgroundPosition,
        emotion: node.dataset.emotion || '',
        svgDescendants: node.querySelectorAll('svg').length,
      })),
    }));

    let animationProbe = () => page.evaluate(() => {
      let art = document.querySelector('.kikx-thinking-brain__sprite');
      let brain = document.querySelector('.kikx-thinking-brain__sprite');
      let breathe = art?.getAnimations?.()[0] || null;
      let shiver = brain?.getAnimations?.()[0] || null;
      let rect = brain?.getBoundingClientRect();
      let style = brain ? getComputedStyle(brain) : null;
      let artStyle = art ? getComputedStyle(art) : null;
      return {
        transformBox: style?.transformBox || '',
        origin: style?.transformOrigin || '',
        artOrigin: artStyle?.transformOrigin || '',
        breatheStartTime: breathe?.startTime ?? null,
        breatheCurrentTime: breathe?.currentTime ?? null,
        shiverStartTime: shiver?.startTime ?? null,
        shiverCurrentTime: shiver?.currentTime ?? null,
        width: rect?.width ?? 0,
        height: rect?.height ?? 0,
      };
    });

    await inject('session_1', [
      { id: 'resp_1:typing', type: 'BeginTyping', phantom: true, responseFrameID: 'resp_1', content: { agentID: 'agent_1', agentName: 'Zav' } },
      { id: 'resp_1:thinking', type: 'AgentThinking', phantom: true, responseFrameID: 'resp_1', content: { text: 'reasoning' } },
      { id: 'resp_1:delta', type: 'AgentMessageDelta', phantom: true, responseFrameID: 'resp_1', content: { text: 'answer' } },
    ]);
    await delay(250);

    let active = await snapshot();
    assert.equal(active.panels, 1, 'one panel for the active agent');
    assert.equal(active.brains, 1, 'one character affordance node');
    assert.deepEqual(active.breatheAnimations, [ 'kikx-thinking-breathe' ],
      'the character keeps the breathing motion that reads as "alive"');
    assert.equal(active.rackHidden, false);

    // The SVG glyph is gone and a sheet-backed sprite took its place, showing a
    // resolved cell (owner contract: the character replaces the shaking brain).
    assert.equal(active.sprites.length, 1, 'exactly one character sprite');
    let sprite = active.sprites[0];
    assert.equal(sprite.svgDescendants, 0, 'the brain SVG is gone');
    assert.match(sprite.image, /emotion-tiles\.png/, 'the sprite paints the generated character sheet');
    assert.match(sprite.position, /^-?\d/, `the sprite shows a resolved cell, got "${sprite.position}"`);
    assert.ok(sprite.emotion, 'the sprite records which emotion it is showing');

    let beforeAnimation = await animationProbe();
    assert.ok(beforeAnimation.breatheStartTime != null, 'the breathing animation is running');
    let [ originX, originY ] = beforeAnimation.origin.split(/\s+/).map((value) => Number.parseFloat(value));
    assert.ok(originX === originY, `animation origin is centered (${beforeAnimation.origin})`);

    // The tooltip is a real scroll window. Hover it, then add enough lines to
    // overflow the fixed thinking window (8rem since the STOP moved into its
    // own left-hand rail) and verify it stays pinned to the newest line,
    // rather than leaving a frozen lower block.
    await inject('session_1', [
      { id: 'resp_1:thinking', type: 'AgentThinking', phantom: true, responseFrameID: 'resp_1', content: { text: Array.from({ length: 40 }, (_, index) => `reason line ${index + 1}`).join('\n') } },
    ]);
    await delay(150);
    await page.hover('.kikx-thinking-brain');
    await delay(100);

    let tipWindow = await page.evaluate(() => {
      let windowElement = document.querySelector('.kikx-thinking-tip__window');
      return windowElement ? {
        scrollTop: windowElement.scrollTop,
        scrollHeight: windowElement.scrollHeight,
        clientHeight: windowElement.clientHeight,
        lines: document.querySelectorAll('.kikx-thinking-tip__line').length,
      } : null;
    });
    assert.ok(tipWindow, 'the thinking tooltip is visible on hover');
    assert.ok(tipWindow.lines >= 40, 'the tooltip has the full thinking window');
    assert.ok(tipWindow.scrollHeight > tipWindow.clientHeight, 'the tooltip content overflows its fixed window');
    assert.ok(tipWindow.scrollTop + tipWindow.clientHeight >= tipWindow.scrollHeight - 2, 'the tooltip is pinned to its newest line');

    // The brain rack is pinned to the lower edge of the viewport, right above
    // the composer. A popup that prefers to open DOWNWARD therefore lands on
    // the message input and is the exact thing the owner reported as awkward.
    // The preference must be upward: the room below the rack is the composer,
    // and there is a whole conversation above it.
    let flip = await page.evaluate(() => {
      let tip = document.querySelector('.kikx-thinking-tip');
      let brain = document.querySelector('.kikx-thinking-brain');
      if (!tip || !brain)
        return null;
      let t = tip.getBoundingClientRect();
      let b = brain.getBoundingClientRect();
      return {
        tipTop: t.top,
        tipBottom: t.bottom,
        brainTop: b.top,
        brainBottom: b.bottom,
        viewportHeight: window.innerHeight,
      };
    });
    assert.ok(flip, 'the popup and its brain are both measurable');
    assert.ok(
      flip.tipBottom <= flip.brainTop + 1,
      `the thinking popup must open UPWARD from the brain (tip bottom ${flip.tipBottom} must not fall below brain top ${flip.brainTop}); opening downward buries it in the composer`,
    );
    assert.ok(
      flip.tipTop >= 0,
      `the upward popup must stay inside the viewport (tip top ${flip.tipTop})`,
    );

    // Another thinking packet must update the panel without resetting the
    // running CSS animation.
    await inject('session_1', [
      { id: 'resp_1:thinking', type: 'AgentThinking', phantom: true, responseFrameID: 'resp_1', content: { text: 'more reasoning' } },
    ]);
    await delay(250);
    let afterAnimation = await animationProbe();
    assert.equal(afterAnimation.breatheStartTime, beforeAnimation.breatheStartTime, 'the breathing animation start time is preserved');
    assert.equal(afterAnimation.shiverStartTime, beforeAnimation.shiverStartTime, 'the shiver animation start time is preserved');
    assert.ok(afterAnimation.breatheCurrentTime >= beforeAnimation.breatheCurrentTime, 'the breathing animation keeps progressing');
    assert.ok(afterAnimation.shiverCurrentTime >= beforeAnimation.shiverCurrentTime, 'the shiver animation keeps progressing');

    // A frame from another session must not appear in the selected rack.
    await inject('session_2', [
      { id: 'resp_2:typing', type: 'BeginTyping', phantom: true, responseFrameID: 'resp_2', content: { agentID: 'agent_2', agentName: 'Other' } },
      { id: 'resp_2:thinking', type: 'AgentThinking', phantom: true, responseFrameID: 'resp_2', content: { text: 'other session reasoning' } },
    ]);
    await delay(250);
    let scoped = await snapshot();
    assert.equal(scoped.panels, 1, 'another session does not add a brain');
    assert.deepEqual(scoped.ids, [ 'agent_1' ]);

    // Two overlapping responses from the same agent still share one brain.
    await inject('session_1', [
      { id: 'resp_3:typing', type: 'BeginTyping', phantom: true, responseFrameID: 'resp_3', content: { agentID: 'agent_1', agentName: 'Zav' } },
      { id: 'resp_3:thinking', type: 'AgentThinking', phantom: true, responseFrameID: 'resp_3', content: { text: 'first overlap' } },
      { id: 'resp_4:typing', type: 'BeginTyping', phantom: true, responseFrameID: 'resp_4', content: { agentID: 'agent_1', agentName: 'Zav' } },
      { id: 'resp_4:thinking', type: 'AgentThinking', phantom: true, responseFrameID: 'resp_4', content: { text: 'second overlap' } },
    ]);
    await delay(250);
    let overlapping = await snapshot();
    assert.equal(overlapping.panels, 1, 'overlapping responses render one brain');
    assert.equal(overlapping.brains, 1);

    // A silenced turn ends with EndTyping and no final AgentMessage. It must
    // clear the panel instead of leaving the animation running forever.
    await inject('session_1', [
      { id: 'resp_4:typing', type: 'EndTyping', phantom: true, responseFrameID: 'resp_4', content: { agentID: 'agent_1' } },
    ]);
    await delay(250);
    let ended = await snapshot();
    assert.equal(ended.panels, 0, 'EndTyping clears the brain without a final message');
    assert.equal(ended.brains, 0, 'no animation node survives the terminal event');
    assert.equal(ended.rackHidden, true, 'the rack hides when the agent stops');
  } finally {
    await browser.close().catch(() => {});
    await fixture.close().catch(() => {});
  }
});

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
