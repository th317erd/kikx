'use strict';

// Rule 3 in a real browser, on the case the rule exists for.
//
// The rule: no Question may vanish instantly, and the text being typed into it
// must survive the close and die only at retirement. Proven twice at the client
// model level (question-graceful-close-spec, question-close-paths-spec) and
// twice in a browser — but those browser proofs cover the CLICK
// (answer-feedback) and a draft on a DIFFERENT question
// (inbox-draft-preservation). Neither proves the case reported from the field:
// a `question.answered` arriving from elsewhere — another tab, an agent revoking
// it — while the user is typing into that very question.
//
// How the live event is delivered without route interception: the fixture's
// runtime exposes emitEvent(), which reaches connected SSE clients through the
// real RuntimeEventGateway (the same path frame.added already uses). Verified
// against the probe before this spec was written: emitting question.answered
// turns the card from data-question-status="open" to "answered".
//
// What this spec does NOT do: wait out the 60s window and assert retirement.
// That would put a minute on the lane for a behaviour the client-model specs
// already pin by advancing a clock. The browser's job is the seam — that a live
// event leaves the row and the typed text alone.

import assert from 'node:assert/strict';
import test from 'node:test';

import { chromium } from 'playwright';

import {
  findChromeExecutable,
  startStagehandUIServer,
} from '../stagehand/stagehand-test-utils.mjs';

const TYPED = 'half-typed answer that must survive the close';

function openQuestion(overrides = {}) {
  return {
    id: 'q-graceful',
    groupID: 'g-graceful',
    index: 1,
    status: 'open',
    mode: 'wait',
    sessionID: 'session_graceful',
    agentID: 'Zav',
    text: 'Ship it, or hold for one more pass?',
    summary: 'Decide: ship it or hold.',
    priority: 'normal',
    askedAt: Date.now(),
    contextRefs: [],
    ...overrides,
  };
}

test('a question closed by a live event keeps its row and the typed draft', async (t) => {
  let chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('real-browser coverage requires Chrome');
    return;
  }

  let fixture = await startStagehandUIServer({
    sessions: [ { id: 'session_graceful', title: 'Graceful Close', messageCount: 0 } ],
  });

  let browser = await chromium.launch({
    headless: true,
    executablePath: chromePath,
    chromiumSandbox: false,
    args: [ '--no-sandbox', '--disable-setuid-sandbox' ],
  });

  try {
    let page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

    await page.route('**/api/v1/questions**', async (route) => {
      if (route.request().method() === 'POST')
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ questions: [ openQuestion() ], counts: { open: 1, answered: 0, dismissed: 0 } }),
      });
    });

    await page.goto(`${fixture.baseURL}/?code=graceful-close-test`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForSelector('kikx-session-card', { timeout: 15000 });
    await page.getByRole('tab', { name: 'Inbox' }).click();
    await page.waitForSelector('article.kikx-question-card', { timeout: 10000 });

    let card = page.locator('article.kikx-question-card[data-question-id="q-graceful"]');
    await card.waitFor({ state: 'visible', timeout: 10000 });

    // Type into THIS question — the one about to be closed from elsewhere.
    let input = card.locator('.kikx-question-card__input');
    await input.click();
    await page.keyboard.type(TYPED);
    assert.equal(await input.inputValue(), TYPED, 'the draft is in the box before the close');

    // The close, delivered the way the product delivers it: a live runtime event
    // from the server, not a click in this tab.
    fixture.frameRuntime.emitEvent('question.answered', {
      question: openQuestion({ status: 'answered' }),
    });

    // The row must enter its countdown rather than disappear.
    await page.waitForFunction(() => {
      let row = document.querySelector('article.kikx-question-card[data-question-id="q-graceful"]');
      return row?.getAttribute('data-question-settled') === 'true';
    }, { timeout: 10000 });

    let state = await page.evaluate(() => {
      let row = document.querySelector('article.kikx-question-card[data-question-id="q-graceful"]');
      return {
        present: Boolean(row),
        status: row?.getAttribute('data-question-status') ?? null,
        settled: row?.getAttribute('data-question-settled') ?? null,
        value: row?.querySelector('.kikx-question-card__input')?.value ?? null,
        // Read the whole row rather than one class: the settled note is rendered by
        // the frame (buildAnswerReceipt, or the inbox "You replied." note), and
        // pinning a specific class here would make this spec fail on a styling
        // refactor that changed nothing about behaviour.
        rowText: (row?.textContent || '').replace(/\s+/g, ' ').trim(),
      };
    });

    assert.equal(state.present, true, 'the closed question is a receipt, not a disappearance');
    assert.equal(state.status, 'answered');
    assert.equal(state.settled, 'true', 'it is in its countdown state');
    assert.match(state.rowText, /You replied\b/,
      'the settled row says what it now holds');

    // The whole point: the text the user was still typing is still there. Clearing
    // it on the event is the defect this queue existed to fix.
    assert.equal(state.value, TYPED,
      'a close must not eat the draft the user was typing into that same question');
  } finally {
    await browser.close();
    await fixture.close();
  }
});
