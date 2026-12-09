'use strict';

// Rule 4, end to end: a settled row can be answered AGAIN from the UI.
//
// Answers are never editable, so re-posting is the only way to change one. That
// is proven at the model level (question-default-answer-revision: the box stays,
// the label flips to Resubmit, the last answer prefills) and at the server level
// (question-repost-spec: the route accepts a re-post and the wake text uses the
// fixed wrapper). What was missing is the middle: a real browser clicking
// Resubmit on an ALREADY ANSWERED row and the POST actually going out with the
// new text.
//
// The existing second-POST proof (inbox-draft-preservation) sends the preserved
// draft to a different, still-open question — so a regression that disabled
// submission on settled rows would pass every browser gate today, and the only
// symptom would be a button that says Resubmit and does nothing.

import assert from 'node:assert/strict';
import test from 'node:test';

import { chromium } from 'playwright';

import {
  findChromeExecutable,
  startStagehandUIServer,
} from '../stagehand/stagehand-test-utils.mjs';

const FIRST_ANSWER = 'Ship it as-is.';
const SECOND_ANSWER = 'Hold it: one more pass first.';

function answeredQuestion() {
  return {
    id: 'q-resubmit',
    groupID: 'g-resubmit',
    index: 1,
    status: 'answered',
    mode: 'wait',
    sessionID: 'session_resubmit',
    agentID: 'Zav',
    text: 'Ship the Inbox as-is, or split the card renderer first?',
    summary: 'Decide: ship as-is or split the renderer.',
    priority: 'normal',
    askedAt: Date.now() - 60_000,
    answeredAt: Date.now() - 30_000,
    answer: FIRST_ANSWER,
    answerSource: 'user',
    contextRefs: [],
  };
}

test('a settled row re-posts through Resubmit, prefilled with the last answer', async (t) => {
  let chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('real-browser coverage requires Chrome');
    return;
  }

  let fixture = await startStagehandUIServer({
    sessions: [ { id: 'session_resubmit', title: 'Resubmit', messageCount: 0 } ],
  });

  let browser = await chromium.launch({
    headless: true,
    executablePath: chromePath,
    chromiumSandbox: false,
    args: [ '--no-sandbox', '--disable-setuid-sandbox' ],
  });

  let answerPosts = [];

  try {
    let page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

    await page.route('**/api/v1/questions**', async (route) => {
      let request = route.request();
      let url = new URL(request.url());
      let match = url.pathname.match(/\/api\/v1\/questions\/([^/]+)\/answer$/);
      if (request.method() === 'POST' && match) {
        answerPosts.push({ questionID: decodeURIComponent(match[1]), body: request.postDataJSON() });
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, delivered: true, question: answeredQuestion() }),
        });
      }
      if (request.method() === 'POST')
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ questions: [ answeredQuestion() ], counts: { open: 0, answered: 1, dismissed: 0 } }),
      });
    });

    await page.goto(`${fixture.baseURL}/?code=resubmit-test`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForSelector('kikx-session-card', { timeout: 15000 });
    await page.getByRole('tab', { name: 'Inbox' }).click();
    await page.waitForSelector('article.kikx-question-card', { timeout: 10000 });

    let card = page.locator('article.kikx-question-card[data-question-id="q-resubmit"]');
    await card.waitFor({ state: 'visible', timeout: 10000 });

    // Rule 4: the box survives the close and is prefilled with the last answer,
    // from whatever source produced it.
    let input = card.locator('.kikx-question-card__input');
    await input.waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await input.inputValue(), FIRST_ANSWER,
      'the last answer prefills the box on a settled row');

    let submit = card.locator('.kikx-question-card__submit');
    assert.equal((await submit.textContent()).trim(), 'Resubmit',
      'once an answer exists the control reads Resubmit');

    // Change it and post again — the only way an answer is ever changed.
    await input.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.type(SECOND_ANSWER);
    await submit.click();

    // The POST is the proof; give the client a moment to issue it.
    let started = Date.now();
    while (answerPosts.length === 0 && Date.now() - started < 10000)
      await page.waitForTimeout(100);

    assert.equal(answerPosts.length, 1, 'Resubmit posts again; a settled row is not a dead button');
    assert.equal(answerPosts[0].questionID, 'q-resubmit');
    assert.equal(answerPosts[0].body?.answer, SECOND_ANSWER,
      'the re-post carries the NEW text, not the prefilled one');
  } finally {
    await browser.close();
    await fixture.close();
  }
});
