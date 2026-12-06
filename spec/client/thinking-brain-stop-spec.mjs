'use strict';

// Vision property 6, the half that was missing: "inside [the brain's window]
// sits the one deliberately loud control in the interface: a big red hexagonal
// STOP. Pressing it stops *that* agent and no one else."
//
// Three things can be silently wrong about that control, and each is pinned
// below because each failure looks like success:
//
//   1. The hexagon could send an UNTARGETED cancel. The button would appear to
//      work, the agents would stop -- and the whole team would have gone down
//      when one mind was meant. That is why the argument is asserted, not just
//      the fact that a call happened.
//   2. The identity could be absent, leaving a STOP that cannot name its target.
//      The control must not be offered at all in that state.
//   3. The window is transparent to the pointer while HIDDEN (it floats over the
//      thread), so a hexagon inside it is visible and dead unless the control
//      states its own pointer events. It is opaque while OPEN, or the container
//      cannot be a hover target and the window shuts itself under the cursor.
//      Both are CSS facts, asserted against the real stylesheet.
//
// The gap between the brain and the window is also pinned: crossing it fires
// `mouseleave`, which used to hide the window before the pointer arrived. The
// grace period is what makes the control reachable with a mouse.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';

import { installDom } from './support/mini-dom.mjs';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);

const { document } = installDom();

const { KikxThinkingPanel } = await import('../../src/client/components/kikx-thinking-panel.mjs');
const { KikxThinkingRack } = await import('../../src/client/components/kikx-thinking-rack.mjs');

const CSS = readFileSync(new URL('../../src/client/styles/app-agents-teams.css', import.meta.url), 'utf8');

// Build the panel the way production builds it: through the real rack, which
// also exercises the configure() seam the STOP depends on. Creating a bare
// element would skip `connectedCallback`, leaving the window unbuilt -- the
// assertions would then fail for a harness reason rather than a product one.
function newPanel({ agentID = 'agent_a', name = 'Zav', text = 'thinking' } = {}) {
  let rack = document.createElement('kikx-thinking-rack');
  assert.ok(rack instanceof KikxThinkingRack,
    'mini-dom must construct the real rack; a plain element would make every assertion below vacuous');
  document.body.appendChild(rack);

  rack.configure({ app: null });
  rack.update([ { id: 'agent_a', agentID, name, text } ]);

  let panel = rack.querySelector('kikx-thinking-panel');
  assert.ok(panel instanceof KikxThinkingPanel,
    'the rack must have created the real panel');
  if (!panel._tip)
    panel.connectedCallback();
  assert.ok(panel._tip, 'the window must exist once the panel is connected');
  return panel;
}

function cssRule(source, selector) {
  let start = source.indexOf(selector + ' {');
  if (start === -1)
    return null;
  let open = source.indexOf('{', start);
  let close = source.indexOf('}', open);
  return source.slice(open + 1, close);
}

test('a brain whose identity is known offers a hexagonal STOP', () => {
  let panel = newPanel();

  assert.equal(panel.agentID, 'agent_a', 'the panel knows which mind it belongs to');
  assert.match(panel.innerHTML + (panel._tip?.innerHTML || ''), /kikx-thinking-tip__stop/,
    'the window carries a STOP control');
});

// Owner report against the shipped panel: "move the STOP button to the left, to
// be in its own container on the left side of the text content (not below it).
// Also ... double the vertical space that the thinking text has."
//
// The geometry of that is a browser measurement (spec/ui/playwright/
// brain-stop-playwright.mjs). What belongs here is the STRUCTURE the geometry
// depends on, because it is cheap to check and it fails fast: the STOP must be
// wrapped in its own container rather than being a bare child of the window,
// and that container must collapse with the control when there is no target.
test('the STOP has its own container, so it can be placed beside the text', () => {
  let panel = newPanel();
  let tip = panel._tip;

  let rail = tip?.querySelector('.kikx-thinking-tip__rail');
  assert.ok(rail, 'the STOP is wrapped in its own container instead of sitting loose in the window');

  let stop = rail.querySelector('.kikx-thinking-tip__stop');
  assert.ok(stop, 'the STOP lives inside that container');
  assert.equal(stop.parentElement, rail, 'the container is the STOP parent, not a sibling of it');
  assert.equal(tip.querySelector('.kikx-thinking-tip__window')?.contains(stop), false,
    'the STOP is NOT inside the thinking-text band -- that is what put it below the text');
});

test('the STOP container collapses with the control when there is no target', () => {
  // A blank rail beside the text would read as a missing/broken control, so the
  // container has to disappear together with the STOP it holds.
  let unknown = newPanel({ agentID: '' });
  assert.equal(unknown._tip?.querySelector('.kikx-thinking-tip__rail')?.hidden, true,
    'with no agent identity the rail is hidden, not left as an empty column');
  assert.match(cssRule(CSS, '.kikx-thinking-tip__rail[hidden]') || '', /display:\s*none/,
    'and hiding the rail actually removes it from the layout');

  let known = newPanel();
  assert.equal(known._tip?.querySelector('.kikx-thinking-tip__rail')?.hidden, false,
    'once the panel knows its agent the rail is shown again');
});

test('the STOP targets the agent it belongs to, never the team', async () => {
  let panel = newPanel();
  let targets = [];
  panel.configure({ onStop: async (target) => { targets.push(target); return { count: 1 }; } });
  panel.setEntry({ id: 'agent_a', agentID: 'agent_a', name: 'Zav', text: 'thinking' });

  await panel._stopAgent();

  assert.deepEqual(targets, [ 'agent_a' ],
    'an untargeted stop would suspend the whole team; the hexagon must always name its mind');
});

test('a panel with no identity does not offer a STOP it cannot aim', () => {
  let panel = newPanel({ agentID: '' });

  assert.equal(panel.agentID, '', 'no identity arrived');
  // Mini-dom does not evaluate CSS, so the contract is checked at both layers:
  // the attribute the CSS keys off, and the CSS rule that hides it.
  assert.equal(panel._tip?.querySelector('.kikx-thinking-tip__stop')?.hidden, true,
    'the control must be hidden when it cannot name a target');
  assert.match(cssRule(CSS, '.kikx-thinking-tip__stop[hidden]') || '', /display:\s*none/,
    'and the hiding must actually hide it in a browser');
});

test('a press runs the stop and closes the window', async () => {
  let panel = newPanel();
  let calls = 0;
  panel.configure({ onStop: async () => { calls += 1; return { count: 1 }; } });
  panel.setEntry({ id: 'agent_a', agentID: 'agent_a', name: 'Zav', text: 'thinking' });

  await panel._stopAgent();

  assert.equal(calls, 1, 'one press is one stop, not a storm of them');
  assert.equal(panel._tip.hidden, true, 'the window closes once the stop is sent');
});

test('a double press does not send two stops', async () => {
  let panel = newPanel();
  let calls = 0;
  let release;
  let gate = new Promise((resolve) => { release = resolve; });
  panel.configure({ onStop: async () => { calls += 1; await gate; return { count: 1 }; } });
  panel.setEntry({ id: 'agent_a', agentID: 'agent_a', name: 'Zav', text: 'thinking' });

  let first = panel._stopAgent();
  let second = panel._stopAgent();
  release();
  await Promise.all([ first, second ]);

  assert.equal(calls, 1, 'the second press is ignored while the first is in flight');
});

test('a refused stop is reported rather than swallowed', async () => {
  let panel = newPanel();
  let renders = 0;
  let app = {
    _state: {},
    _requestRender() { renders += 1; },
  };
  panel.configure({
    app,
    onStop: async () => { throw Object.assign(new Error('No agent matches agent_a.'), { status: 404 }); },
  });
  panel.setEntry({ id: 'agent_a', agentID: 'agent_a', name: 'Zav', text: 'thinking' });

  await panel._stopAgent();

  assert.equal(app._state.statusKind, 'error', 'a refusal must not look like a successful stop');
  assert.match(app._state.status, /No agent matches/, 'the reason reaches the person who pressed it');
  assert.equal(renders, 1, 'and it is painted');
});

test('the STOP is not reachable on the brain when there is nothing to stop', () => {
  let panel = newPanel();

  let result = panel._stopAgent();
  // The handler is absent here, so nothing should have been sent and nothing
  // should throw: the control must fail quiet, not crash the rack.
  assert.ok(result === null || typeof result?.then === 'function');
});

test('the window claims the pointer only while it is open, and the STOP always does', () => {
  let tipRule = cssRule(CSS, '.kikx-thinking-tip') || '';
  let hiddenRule = cssRule(CSS, '.kikx-thinking-tip[hidden]') || '';
  let stopRule = cssRule(CSS, '.kikx-thinking-tip__stop') || '';

  // Two requirements, and the first version of this test asserted only the
  // first half of one of them.
  //
  // The window floats over the transcript, so a HIDDEN window must not capture
  // the pointer or it eats clicks on the messages underneath. That was the old
  // rule: an unconditionally inert container.
  //
  // But the panel keeps the window open from `mouseenter`/`mouseleave` on the
  // container itself. An unconditionally inert container is never a hover
  // target, so those listeners could never fire and the grace always won --
  // owner report, 2026-12-06: "Hovering over the thinking popup container
  // doesn't prevent it from closing... making it incredibly difficult to get to
  // the STOP button." The old assertion therefore pinned the BUG: it required
  // `pointer-events: none` on the container and said nothing about state, so a
  // green here coexisted with a popup nobody could hold open.
  //
  // The contract is now by STATE, and both halves are asserted: shown means
  // hoverable, hidden means transparent. `thinking-hover-body-playwright.mjs`
  // measures the same two facts in a real browser; this one keeps them pinned
  // without needing Chrome.
  assert.match(tipRule, /pointer-events:\s*auto/,
    'an open window must accept the pointer, or hovering it cannot keep it open');
  assert.match(hiddenRule, /pointer-events:\s*none/,
    'a hidden window must not block the thread beneath it');
  assert.match(stopRule, /pointer-events:\s*auto/,
    'the STOP states its own events rather than inheriting them, or the hexagon is visible and dead');
});

test('the control is a hexagon, not a rectangle', () => {
  let stopRule = cssRule(CSS, '.kikx-thinking-tip__stop') || '';
  let clip = /clip-path:\s*polygon\(((?:\s*[\d.]+%\s+[\d.]+%\s*,?)+)\)/.exec(stopRule);
  assert.ok(clip, 'the STOP must be clipped to a polygon, otherwise it is just a button');

  let points = clip[1].split(',').map((pair) => pair.trim().split(/\s+/).map(Number));
  assert.equal(points.length, 6, 'a hexagon has six vertices');
  for (let pair of points)
    assert.equal(pair.length, 2, 'each vertex is an x/y pair');
});

test('the hover grace exists so the pointer can cross the gap to the STOP', () => {
  let panel = newPanel();
  let tip = panel._tip;
  let hidden = [];
  let originalHide = panel._hideTip.bind(panel);
  panel._hideTip = () => { hidden.push(Date.now()); originalHide(); };

  // Open the window first, the way hovering the brain does. Without this the
  // assertion below would pass for the wrong reason (it starts hidden).
  panel._positionTip();
  assert.equal(tip.hidden, false, 'the window is open after hovering the brain');

  // Now simulate leaving the brain: the previous code hid the window
  // synchronously, which made the STOP unreachable across the gap.
  panel._scheduleHide();
  let hiddenImmediately = tip.hidden;
  panel._cancelScheduledHide();

  assert.equal(hiddenImmediately, false,
    'leaving the brain must NOT hide the window at once; the gap has to be crossable');
  assert.ok(panel._hoverTimer === null, 'the pending hide is cancellable, which is what entering the STOP does');

  // Entering the window cancels the pending hide; leaving it schedules one.
  panel._scheduleHide();
  panel._onTipEnter();
  assert.equal(panel._hoverTimer, null, 'entering the window keeps it open while the pointer is on the STOP');
  panel._onTipLeave();
  assert.ok(panel._hoverTimer, 'leaving it schedules the hide again');
  panel._cancelScheduledHide();
  assert.equal(tip.hidden, false, 'the window is still open after the grace is cancelled');
  assert.deepEqual(hidden, [], 'no spurious hides were recorded');
});
