'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { Stagehand } from '@browserbasehq/stagehand';

import {
  findChromeExecutable,
  loadStagehandOpenAIAPIKey,
  startStagehandUIServer,
} from './stagehand-test-utils.mjs';

// The tokens this turn spends, attributed to the session the thread view opens.
//
// These assertions were REWRITTEN on 2026-12-21 (defect: "Timed out waiting for
// status bar token text: 5,678"). The old fixture attributed nothing to a
// session, while the bar's token cell has been SCOPED since the owner's
// 2026-12-19 change: with a session on top of the navigation stack it renders
// `statusbarTokensUsed({ scopeSessionID, sessionTokenUsage })`
// (src/client/components/kikx-statusbar.mjs, src/client/state/statusbar-stats.mjs),
// which sums the per-session map and therefore rendered `0` — the workspace
// aggregate was never what this cell shows. Production always publishes that map
// (`TokenUsageTracker.bySessionSnapshot()`, src/core/tokens/token-usage-tracker.mjs:66,
// riding every `updated` event at :130 and `GET /api/v1/tokens`), so the harness
// was the thing that lied, not the product. The assertion VALUE is unchanged
// (`1,234` then `5,678`); what changed is that the fixture now attributes those
// tokens to `session_1`, which is the session the fixture serves and the thread
// view pushes. Measured before the fix: cell text `0` while client state already
// held `totalTokensUsed: 5678` and `sessionTokenUsage: {}`.
const TOKEN_SERVICE_KEY = 'openai/chatgpt/codex-agent';
const THREAD_SESSION_ID = 'session_1';

function usageSnapshot(tokensUsed, updatedAt) {
  return {
    [TOKEN_SERVICE_KEY]: { tokensUsed, createdAt: 'first', updatedAt },
  };
}

function attributedToThread(tokensUsed, updatedAt) {
  return {
    [THREAD_SESSION_ID]: usageSnapshot(tokensUsed, updatedAt),
  };
}

test('Stagehand renders token totals in the bottom status bar', async (t) => {
  let chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('Stagehand local mode requires Chrome');
    return;
  }

  let openAIAPIKey = await loadStagehandOpenAIAPIKey();
  if (!openAIAPIKey) {
    t.skip('Set OPENAI_API_KEY or create a Test 1 Kikx agent with an apiKey secret');
    return;
  }

  let previousOpenAIAPIKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = openAIAPIKey;

  let fixture = await startStagehandUIServer({
    tokenUsageSnapshot: usageSnapshot(1234, 'now'),
    // Attribution is what the scoped cell reads; without it the cell shows the
    // labelled zero row and this spec can only ever time out (see the note above).
    tokenUsageBySessionSnapshot: attributedToThread(1234, 'now'),
  });
  let stagehand = new Stagehand({
    env: 'LOCAL',
    model: process.env.KIKX_STAGEHAND_MODEL || 'openai/gpt-4.1-mini',
    verbose: 0,
    domSettleTimeout: 750,
    localBrowserLaunchOptions: {
      headless: process.env.KIKX_STAGEHAND_HEADLESS === '0' ? false : true,
      executablePath: chromePath,
      chromiumSandbox: false,
      viewport: { width: 1280, height: 900 },
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
      ],
      connectTimeoutMs: 30000,
    },
  });

  try {
    await stagehand.init();
    let page = stagehand.context.pages()[0];
    await page.goto(`${fixture.baseURL}/?code=stagehand-test&view=thread`, {
      waitUntil: 'domcontentloaded',
      timeout: 10000,
    });
    await page.waitForSelector('.kikx-statusbar__tokens', { timeout: 10000 });
    await waitForTokenText(page, '1,234');

    fixture.tokenUsage.setSnapshot(
      usageSnapshot(5678, 'later'),
      attributedToThread(5678, 'later'),
    );
    await waitForTokenText(page, '5,678');

    let text = await page.locator('.kikx-statusbar__tokens').first().textContent();
    assert.equal(text, '5,678');
  } finally {
    await stagehand.close().catch(() => {});
    await fixture.close().catch(() => {});
    if (previousOpenAIAPIKey == null)
      delete process.env.OPENAI_API_KEY;
    else
      process.env.OPENAI_API_KEY = previousOpenAIAPIKey;
  }
});

async function waitForTokenText(page, expectedText, timeoutMS = 10000) {
  let startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMS) {
    let text = await page.locator('.kikx-statusbar__tokens').first().textContent().catch(() => '');
    if (text === expectedText)
      return;

    await delay(100);
  }

  throw new Error(`Timed out waiting for status bar token text: ${expectedText}`);
}

async function delay(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
