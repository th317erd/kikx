'use strict';

// Real-browser proof of the SECOND half of Vision property 6:
//
//   "Stopping the **coordinator** stops every other agent automatically,
//    because the coordinator is where the team's next step is decided: a team
//    whose decider has been halted must not keep spending on work nobody can
//    now direct."
//
// WHY THIS SPEC EXISTS AT ALL
//
// The sibling spec (brain-stop-playwright.mjs) proves the hexagon is painted,
// hittable, and that a press ISSUES a cancel request naming the right agent. It
// could not prove the server ACTED, and on 2026-12-05 it was measured passing
// against a fixture whose cancel route answered 500 for every shape — the
// assertions were satisfied by an error response, because `_hideTip()` runs in a
// `finally` block. A request being sent is not an agent being stopped.
//
// So every assertion here reads what the SERVER says and what the TRANSCRIPT
// records, through the real HTTP route and the real `suspendSessionAgents`:
//
//   1. COORDINATOR PRESS. Clicking the brain STOP of the session's coordinator
//      must come back 200 with `cascaded: true`, `suspendedAgentIDs` = every
//      participant, and a transcript notice that says the coordinator was
//      stopped and the team with it.
//   2. NEGATIVE CONTROL, in the same browser and the same fixture. Pressing a
//      SPECIALIST's hexagon must NOT cascade: `cascaded: false` and exactly one
//      suspended id. Without this, a route that always suspended everybody would
//      pass test 1 and look like a correct cascade.
//   3. UNRESOLVABLE TARGET fails closed (404) and suspends nobody. This is the
//      blast-radius bug that was measured on an older tree: a mistyped name fell
//      through to the whole participant list and stopped all three agents.
//
// The three together mean the test can distinguish a scalpel from a scythe.

import assert from 'node:assert/strict';
import test from 'node:test';

import { chromium } from 'playwright';

import {
  findChromeExecutable,
  startStagehandUIServer,
} from '../stagehand/stagehand-test-utils.mjs';

const TEAM = [
  { id: 'agent_1', name: 'Zav', pluginID: 'claude' },
  { id: 'agent_2', name: 'Miri', pluginID: 'claude' },
  { id: 'agent_3', name: 'Auri', pluginID: 'claude' },
];
const COORDINATOR_ID = 'agent_1';

// Each brain owns its own tip node, appended to document.body and toggled with
// `hidden`. With more than one brain on screen the bare `.kikx-thinking-tip`
// selector resolves to a DIFFERENT panel's (hidden) window — measured: the
// coordinator press hung on "element is not visible" while the specialist's tip
// was still open. Every tip selector is therefore scoped to the visible one.
const VISIBLE_TIP = '.kikx-thinking-tip:not([hidden])';

function makeFixture() {
  return startStagehandUIServer({
    sessions: [ {
      id: 'session_1',
      title: 'Coordinator stop',
      messageCount: 0,
      participantAgentIDs: TEAM.map((agent) => agent.id),
      coordinatorAgentID: COORDINATOR_ID,
    } ],
    // Owner Vision 2026-12-21 (§3.1.2): coordinator is agent-level — the
    // coordinator character carries the isCoordinator flag.
    agents: TEAM.map((agent) => ({ ...agent, isCoordinator: agent.id === COORDINATOR_ID })),
  });
}

async function openSession(page, fixture) {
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

// Start ONE agent thinking, the way production does: identity rides BeginTyping
// and the rack must carry it into the panel so the STOP knows which mind it
// targets. `agent_1` is the session's coordinator.
async function startThinking(page, sessionID, { agentID, agentName }) {
  await page.evaluate(({ sessionID, agentID, agentName }) => {
    let app = document.querySelector('kikx-app');
    let send = (frame) => app._onRuntimeEvent({ data: JSON.stringify({ type: 'frame.phantom', sessionID, frame: { sessionID, ...frame } }) });
    let responseFrameID = `resp_${agentID}`;
    send({ id: `${responseFrameID}:typing`, type: 'BeginTyping', phantom: true, responseFrameID, content: { agentID, agentName } });
    send({ id: `${responseFrameID}:thinking`, type: 'AgentThinking', phantom: true, responseFrameID, content: { text: 'deciding the next step' } });
  }, { sessionID, agentID, agentName });
  await page.waitForTimeout(300);
  let brain = page.locator(`kikx-thinking-panel[data-thinking-id="${agentID}"] .kikx-thinking-brain`);
  assert.equal(await brain.count(), 1, `a brain is rendered for ${agentID} alone`);
  return brain;
}

// Open one brain's window and press its hexagon, returning the server's answer.
// The hover has to cross into the gap rather than teleport: playwright's
// `hover()` batches mouseleave/mouseenter so the grace timer never fires (that
// trap cost a false pass once already).
async function pressStop(page, agentID) {
  let brain = page.locator(`kikx-thinking-panel[data-thinking-id="${agentID}"] .kikx-thinking-brain`);
  await brain.hover({ timeout: 5000 });
  await page.waitForTimeout(120);

  let gapPoint = await page.evaluate((id) => {
    let brainBox = document.querySelector(`kikx-thinking-panel[data-thinking-id="${id}"] .kikx-thinking-brain`)?.getBoundingClientRect();
    let tip = document.querySelector('.kikx-thinking-tip:not([hidden])')?.getBoundingClientRect();
    if (!brainBox || !tip)
      return null;
    let y = tip.bottom < brainBox.top ? (tip.bottom + brainBox.top) / 2 : tip.bottom - 2;
    return { x: brainBox.x + brainBox.width / 2, y };
  }, agentID);
  assert.ok(gapPoint, 'the brain and its window both have geometry to bridge');

  await page.mouse.move(gapPoint.x, gapPoint.y);
  await page.waitForTimeout(120);
  await page.locator(`${VISIBLE_TIP} .kikx-thinking-tip__stop`).first().hover({ timeout: 3000 });

  let answered = page.waitForResponse(
    (response) => response.url().includes('/cancel') && response.request().method() === 'POST',
    { timeout: 8000 },
  );
  await page.locator(`${VISIBLE_TIP} .kikx-thinking-tip__stop`).first().click({ timeout: 5000 });
  let response = await answered;
  let body = await response.json().catch(() => null);
  return { status: response.status(), body };
}

// The transcript, read from the same session's window endpoint the client uses.
async function transcriptNotices(fixture) {
  let response = await fetch(`${fixture.baseURL}/api/v1/sessions/session_1/frames?limit=200`, {
    headers: { Authorization: 'Bearer playwright-test-token' },
  });
  assert.equal(response.status, 200, 'the frame window is readable');
  let payload = await response.json();
  let frames = payload?.data?.frames || [];
  return frames
    .filter((frame) => frame?.content?.kind === 'session-suspend')
    .map((frame) => ({
      text: String(frame.content?.text || ''),
      cascaded: frame.content?.cascaded === true,
      targetAgentID: frame.content?.targetAgentID || null,
      suspendedAgentIDs: frame.content?.suspendedAgentIDs || [],
    }));
}

test('stopping the coordinator halts the whole team; stopping a specialist halts only that mind', async (t) => {
  let chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('real-browser coverage requires Chrome');
    return;
  }

  let fixture = await makeFixture();
  let browser = await chromium.launch({
    headless: true,
    executablePath: chromePath,
    chromiumSandbox: false,
    args: [ '--no-sandbox', '--disable-setuid-sandbox' ],
  });

  try {
    let page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    let sessionID = await openSession(page, fixture);

    // All three minds are mid-turn. Without a live run there is nothing to
    // cancel and "cancelledAgentIDs: []" would be true for the wrong reason.
    for (let agent of TEAM)
      fixture.frameRuntime.startAgentRun(sessionID, agent.id);

    // ---- PART 1: the specialist (negative control) -------------------------
    // A scalpel first. If this cascades, every later "the coordinator cascaded"
    // result is worthless, because the route would simply stop everybody always.
    await startThinking(page, sessionID, { agentID: 'agent_2', agentName: 'Miri' });
    let specialist = await pressStop(page, 'agent_2');

    assert.equal(specialist.status, 200, 'the specialist stop is accepted');
    assert.equal(specialist.body?.data?.cascaded, false,
        'stopping a specialist must NOT cascade to the team');
    assert.deepEqual(specialist.body?.data?.suspendedAgentIDs, [ 'agent_2' ],
        'exactly the pressed agent is suspended');
    assert.deepEqual(specialist.body?.data?.cancelledAgentIDs, [ 'agent_2' ],
        'exactly the pressed agent had its run cancelled');
    assert.equal(fixture.frameRuntime.isSessionSuspended(sessionID), true, 'the session recorded the suspension');
    assert.equal(fixture.frameRuntime.isAgentSuspended(sessionID, 'agent_3'), false,
        'a bystander specialist is untouched by a targeted stop');

    let afterSpecialist = await transcriptNotices(fixture);
    assert.equal(afterSpecialist.length, 1, 'the stop is recorded in the transcript');
    assert.equal(afterSpecialist[0].cascaded, false, 'the recorded notice does not claim a cascade');
    // The notice quotes the REFERENCE the client sent, which is the agent id —
    // deliberately, because the panel targets an id ("an id cannot be ambiguous
    // the way two agents sharing a display name can"). Asserting the display
    // name here would have been asserting a display choice the product never
    // made; the first run of this spec failed on exactly that mistake.
    assert.match(afterSpecialist[0].text, /agent_2/,
        'the notice names the specific agent that was stopped');
    assert.doesNotMatch(afterSpecialist[0].text, /stopped the Coordinator/i,
        'a specialist stop must not be described as stopping the coordinator');

    // ---- PART 2: the coordinator (the property under test) -----------------
    await startThinking(page, sessionID, { agentID: COORDINATOR_ID, agentName: 'Zav' });
    let coordinator = await pressStop(page, COORDINATOR_ID);

    assert.equal(coordinator.status, 200, 'the coordinator stop is accepted');
    assert.equal(coordinator.body?.data?.cascaded, true,
        'stopping the coordinator cascades to the whole team');
    assert.deepEqual(
      [ ...coordinator.body.data.suspendedAgentIDs ].sort(),
      [ 'agent_1', 'agent_2', 'agent_3' ],
      'every participant is suspended, not just the coordinator',
    );
    assert.equal(coordinator.body?.data?.targetAgentID, COORDINATOR_ID,
        'the request names the coordinator, so the UI can say who was pressed');

    // The cascade is only real if the OTHER minds stopped too.
    for (let agentID of [ 'agent_1', 'agent_2', 'agent_3' ])
      assert.equal(fixture.frameRuntime.isAgentSuspended(sessionID, agentID), true,
          `${agentID} is suspended after the coordinator was stopped`);
    // What stops a run is the CANCELLATION FLAG, not the removal of its entry:
    // production's cancelAgentRuns (frame-runtime-sessions.mjs) adds to
    // `cancelledAgents` and leaves `activeAgentRuns` alone, so the run retires
    // itself at its next checkpoint. Asserting an empty activeAgentRuns was
    // asserting a behaviour the product does not have — this spec failed on it.
    for (let agentID of [ 'agent_1', 'agent_2', 'agent_3' ])
      assert.equal(fixture.frameRuntime.hasAgentCancellation(sessionID, agentID), true,
          `${agentID} carries the cancellation flag that stops it at its next step`);

    let notices = await transcriptNotices(fixture);
    assert.equal(notices.length, 2, 'the coordinator stop adds its own transcript notice');
    let cascadeNotice = notices[notices.length - 1];
    assert.equal(cascadeNotice.cascaded, true, 'the transcript records that it cascaded');
    assert.match(cascadeNotice.text, /Suspended the Coordinator/i,
        'the notice says the coordinator was the one stopped');
    assert.match(cascadeNotice.text, /every other agent/i,
        'the notice explains that the team was suspended with it');
  } finally {
    await browser.close().catch(() => {});
    await fixture.close();
  }
});

// The blast-radius bug, measured on an older tree: an unresolvable target fell
// through to `participantAgentIDs` and suspended EVERY agent. A STOP aimed at
// one mind must fail closed instead of widening to a team-wide halt.
test('an unresolvable target fails closed and halts nobody', async (t) => {
  let chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('real-browser coverage requires Chrome');
    return;
  }

  let fixture = await makeFixture();
  let browser = await chromium.launch({
    headless: true,
    executablePath: chromePath,
    chromiumSandbox: false,
    args: [ '--no-sandbox', '--disable-setuid-sandbox' ],
  });

  try {
    let page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    let sessionID = await openSession(page, fixture);
    for (let agent of TEAM)
      fixture.frameRuntime.startAgentRun(sessionID, agent.id);
    await startThinking(page, sessionID, { agentID: COORDINATOR_ID, agentName: 'Zav' });

    let answered = page.waitForResponse(
      (response) => response.url().includes('/cancel') && response.request().method() === 'POST',
      { timeout: 8000 },
    );
    // Press the real control, then re-aim the app's cancel path at a name that
    // does not resolve — the shape a stale or mistyped identity produces.
    await page.locator('.kikx-thinking-brain').first().hover({ timeout: 5000 });
    await page.waitForTimeout(120);
    // The client rejects on a non-2xx (readResponse throws), which is what
    // _stopAgent catches and reports in the status bar. Capture BOTH the refusal
    // text the person would see and the HTTP answer.
    let clientRefusal = await page.evaluate(async () => {
      try {
        await document.querySelector('kikx-app')._cancelAgents('nobody_at_all');
        return null;
      } catch (error) {
        return String(error?.message || error);
      }
    });
    let response = await answered;
    assert.match(String(clientRefusal || ''), /nobody_at_all/,
        'the person is told which name failed to resolve');

    assert.equal(response.status(), 404, 'an unknown agent is a 404, not a team-wide stop');
    let body = await response.json().catch(() => null);
    assert.match(String(body?.error?.message || ''), /nobody_at_all/,
        'the refusal names what failed to resolve');

    for (let agentID of [ 'agent_1', 'agent_2', 'agent_3' ])
      assert.equal(fixture.frameRuntime.isAgentSuspended(sessionID, agentID), false,
          `${agentID} is still running: the narrow request was not widened`);
    assert.deepEqual(
      [ ...fixture.frameRuntime.listActiveAgentRuns(sessionID) ].sort(),
      [ 'agent_1', 'agent_2', 'agent_3' ],
      'all three runs survive the failed stop',
    );
    assert.deepEqual(await transcriptNotices(fixture), [],
        'a failed stop writes no suspension notice');
  } finally {
    await browser.close().catch(() => {});
    await fixture.close();
  }
});
