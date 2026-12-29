'use strict';

// Real-browser proof that the restored Participants button is a working
// tri-state filter: full shows every frame from that participant, partial shows
// only Questions / Progress / End-Turn frames, none hides everything from that
// participant, and toggling hides/shows the mounted frame items in place.

import assert from 'node:assert/strict';
import test from 'node:test';

import puppeteer from 'puppeteer-core';

import { findChromeExecutable, startStagehandUIServer } from '../stagehand/stagehand-test-utils.mjs';

const SESSION = 'session_participant_filter';
const AGENT_A = 'pf_agent_a';
const AGENT_B = 'pf_agent_b';

function frame(id, type, agentID, order, extra = {}) {
  let timestamp = 1793328600000000 + order * 1000000;
  return {
    id,
    type,
    sessionID: SESSION,
    interactionID: `interaction_${order}`,
    authorType: 'agent',
    authorID: agentID,
    authorDisplayName: agentID === AGENT_A ? 'Alpha' : 'Beta',
    hidden: false,
    deleted: false,
    order,
    timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    content: { text: `${type} from ${agentID}` },
    ...extra,
  };
}

function questionFrame(id, agentID, order) {
  return frame(id, 'Question', agentID, order, {
    content: {
      text: 'Should we deploy?',
      question: {
        id: `q_${id}`,
        status: 'open',
        summary: 'Should we deploy?',
        text: 'Should we deploy?',
        askedAt: 1793328600000000 + order * 1000000,
        origin: { text: agentID === AGENT_A ? 'Alpha' : 'Beta' },
      },
    },
  });
}

function itemState(page) {
  return page.evaluate(() => {
    let rows = [ ...document.querySelectorAll('kikx-frame-item[data-frame-id]') ];
    return Object.fromEntries(rows.map((item) => [
      item.dataset.frameId,
      { hidden: item.hidden, display: getComputedStyle(item).display },
    ]));
  });
}

function rowState(page, key) {
  return page.evaluate((participantKey) => {
    let row = document.querySelector(`[data-participant-key="${participantKey}"]`);
    if (!row)
      return null;
    let input = row.querySelector('input[type="checkbox"]');
    return {
      state: row.dataset.participantState,
      checked: input.checked,
      indeterminate: input.indeterminate,
      label: row.querySelector('.kikx-participants__state')?.textContent || '',
      title: row.getAttribute('title') || '',
    };
  }, key);
}

async function clickParticipant(page, key) {
  await page.evaluate((participantKey) => {
    let row = document.querySelector(`[data-participant-key="${participantKey}"]`);
    row?.querySelector('.kikx-participants__name')?.click();
  }, key);
}

test('Puppeteer tri-state participant filter hides/shows frames by important kind', async (t) => {
  let chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('Puppeteer participant-filter coverage requires Chrome');
    return;
  }

  let fixture = await startStagehandUIServer({
    sessions: [ {
      id: SESSION,
      title: 'Participant Filter',
      messageCount: 5,
      participantAgentIDs: [ AGENT_A, AGENT_B ],
    } ],
    agents: [
      { id: AGENT_A, name: 'Alpha', pluginID: 'test-agent', enabled: true },
      { id: AGENT_B, name: 'Beta', pluginID: 'test-agent', enabled: true },
    ],
  });
  fixture.frameRuntime.framesBySessionID.set(SESSION, [
    frame('a_message', 'AgentMessage', AGENT_A, 1),
    frame('a_progress', 'AgentProgress', AGENT_A, 2, { content: { text: 'Working on it', status: 'progress' } }),
    questionFrame('a_question', AGENT_A, 3),
    frame('a_end', 'EndTurnToolFrame', AGENT_A, 4, {
      content: { text: 'Done', summary: 'Done', turnReport: true },
    }),
    frame('b_message', 'AgentMessage', AGENT_B, 5),
  ]);

  let browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: 'new',
    args: [ '--no-sandbox', '--disable-setuid-sandbox' ],
  });

  try {
    let page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 900 });
    await page.evaluateOnNewDocument(() => {
      sessionStorage.setItem('kikx.auth.session', JSON.stringify({
        token: 'participant-filter-token',
        refresh_token: 'participant-filter-refresh',
      }));
    });
    await page.goto(`${fixture.baseURL}/?session=${SESSION}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForSelector('.kikx-participants__button', { timeout: 15000 });
    await page.waitForFunction(
      () => document.querySelectorAll('kikx-frame-item[data-frame-id]').length === 5,
      { timeout: 15000 },
    );

    assert.equal(await page.$eval('.kikx-participants__button', (node) => node.getAttribute('aria-label')),
      'Filter frames by participant (3)',
      'button announces the roster count (2 agents + the current user)');

    await page.evaluate(() => { document.querySelector('.kikx-participants__button')?.click(); });
    await page.waitForSelector(`[data-participant-key="agent:${AGENT_A}"]`, { timeout: 10000 });
    let initial = await rowState(page, `agent:${AGENT_A}`);
    assert.equal(initial.state, 'full');
    assert.equal(initial.checked, true);
    assert.equal(initial.indeterminate, false);
    assert.match(initial.title, /Full/);

    let before = await itemState(page);
    assert.deepEqual(Object.keys(before).sort(), [ 'a_end', 'a_message', 'a_progress', 'a_question', 'b_message' ]);
    for (let entry of Object.values(before)) {
      assert.equal(entry.hidden, false);
      assert.notEqual(entry.display, 'none');
    }

    await clickParticipant(page, `agent:${AGENT_A}`);
    await page.waitForFunction(
      (key) => document.querySelector(`[data-participant-key="${key}"]`)?.dataset.participantState === 'partial',
      { timeout: 5000 },
      `agent:${AGENT_A}`,
    );
    let partialRow = await rowState(page, `agent:${AGENT_A}`);
    assert.equal(partialRow.checked, false);
    assert.equal(partialRow.indeterminate, true, 'partial is painted as the readable indeterminate checkbox');
    assert.equal(partialRow.label, 'Partial');
    assert.match(partialRow.title, /Partial/);

    let partial = await itemState(page);
    assert.equal(partial.a_message.hidden, true, 'ordinary AgentMessage hides at partial');
    assert.equal(partial.a_message.display, 'none');
    assert.equal(partial.a_progress.hidden, false, 'AgentProgress stays visible at partial');
    assert.equal(partial.a_question.hidden, false, 'Question stays visible at partial');
    assert.equal(partial.a_end.hidden, false, 'EndTurnToolFrame stays visible at partial');
    assert.equal(partial.b_message.hidden, false, 'another participant is unaffected');

    await clickParticipant(page, `agent:${AGENT_A}`);
    await page.waitForFunction(
      (key) => document.querySelector(`[data-participant-key="${key}"]`)?.dataset.participantState === 'none',
      { timeout: 5000 },
      `agent:${AGENT_A}`,
    );
    let noneRow = await rowState(page, `agent:${AGENT_A}`);
    assert.equal(noneRow.checked, false);
    assert.equal(noneRow.indeterminate, false);
    assert.equal(noneRow.label, 'None');
    assert.match(noneRow.title, /None/);

    let none = await itemState(page);
    for (let id of [ 'a_message', 'a_progress', 'a_question', 'a_end' ])
      assert.equal(none[id].hidden, true, `${id} hides completely at none`);
    assert.equal(none.b_message.hidden, false, 'other participant stays visible');

    await clickParticipant(page, `agent:${AGENT_A}`);
    await page.waitForFunction(
      (key) => document.querySelector(`[data-participant-key="${key}"]`)?.dataset.participantState === 'full',
      { timeout: 5000 },
      `agent:${AGENT_A}`,
    );
    let full = await itemState(page);
    for (let [ id, entry ] of Object.entries(full)) {
      assert.equal(entry.hidden, false, `${id} returns at full`);
      assert.notEqual(entry.display, 'none');
    }
    assert.equal(await page.$eval('.kikx-session-search__clear', (node) => node.hidden), true,
      'clear-all control hides again once the participant is back to full');
  } finally {
    await browser.close().catch(() => {});
    await fixture.close().catch(() => {});
  }
});
