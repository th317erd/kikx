'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { Stagehand } from '@browserbasehq/stagehand';

import {
  findChromeExecutable,
  loadStagehandOpenAIAPIKey,
  startStagehandUIServer,
} from './stagehand-test-utils.mjs';

test('Stagehand updates account profile and uses the display name on user messages', async (t) => {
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
    sessions: [
      { id: 'session_1', title: 'Account Smoke', messageCount: 0 },
    ],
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
      viewport: { width: 1280, height: 800 },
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

    // UPDATED 2026-11-17 (owner screenshot session-2026-11-17-17-05-39.574).
    // This used to click `.kikx-session-objects button` .first(), which relied on
    // the sidebar's Account row being the first button in the cluster. That row
    // has been REMOVED -- the account editor is now reached from Settings ->
    // General -> 'Edit account'. Clicking .first() would silently open Agents
    // instead, so the navigation was rewritten against the real entry point
    // rather than re-pointed at a different index that would rot the same way.
    // FIXED 2026-11-18: this line was a leftover and was the reason the spec
    // failed 4/4 in isolation. `53ea52fe` rewrote the navigation below onto the
    // `.kikx-brand__mark` seam but left this precondition in place. The sidebar
    // view cluster is now rendered as tab-rail entries, so the ONLY surviving
    // `.kikx-session-objects` cluster is the footer, whose row is Sign out as an
    // <a> -- it contains zero buttons. Measured on this fixture in real Chrome:
    // clusterCount=1 (`kikx-session-objects--footer`), buttonsInCluster=0,
    // anchors=['Sign out']. The wait therefore expired at 10s before the seam
    // was ever reached. Waiting on the brand mark is the precondition the
    // rewritten path actually depends on.
    await page.waitForSelector('.kikx-brand__mark', { timeout: 10000 });
    await page.evaluate(() => {
      // Drive the app's own seam: the topbar gear opens Settings, General is the
      // default section, and the edit control lives in the Account card.
      // .kikx-brand__mark is the gear inside the brand lockup
      // (kikx-topbar.mjs:611-615 -> navigateSystemSettings). Pinned exactly; the
      // wrapper `.kikx-brand` is NOT the clickable node.
      document.querySelector('.kikx-brand__mark').click();
    });
    await page.waitForSelector('.kikx-settings-general__edit-account', { timeout: 10000 });
    // FIXED 2026-11-30: was `page.click('.kikx-settings-general__edit-account')`.
    // Stagehand v3's Page.click is COORDINATE-based -- `click(x, y, options)`
    // (page.js:1172, v3.5.0) -- not Playwright's `click(selector)`. Passing a
    // selector put the string in the `x` slot and CDP rejected the call with
    // `-32602 Invalid parameters` from Input.dispatchMouseEvent:
    //   params={"type":"mouseMoved","x":".kikx-settings-general__edit-account","button":"none"}
    // That is why this spec died 0.6-1.2s in, before the account form ever
    // opened, while its 23 siblings passed: this was the ONLY `page.click(`
    // call in spec/ui/stagehand. Use the locator form the others use.
    await page.locator('.kikx-settings-general__edit-account').click();
    await page.waitForSelector('.kikx-account-form', { timeout: 10000 });
    await waitForTwoAnimationFrames(page);
    await page.evaluate(() => {
      setAeorInputValue('.kikx-account-form aeor-input[name="name"] input', 'Stagehand User');
      setAeorInputValue('.kikx-account-form aeor-input[name="email"] input', 'stagehand@example.com');

      function setAeorInputValue(selector, value) {
        let input = document.querySelector(selector);
        if (!input)
          throw new Error(`Missing account input: ${selector}`);

        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
    // Click the actual Save button. The modal lifts .modal-footer-actions out of
    // the form, so this must be wired via onClick (not type=submit); clicking it
    // is the behavior a user relies on and the case that regressed.
    await page.evaluate(() => {
      let save = Array.from(document.querySelectorAll('aeor-modal[title="Account"] button'))
        .find((candidate) => candidate.textContent.trim() === 'Save');
      if (!save)
        throw new Error('Missing account Save button');

      save.click();
    });
    // FIXED 2026-11-30: this used to wait for `.kikx-account-chip` to read
    // 'Stagehand User' HERE, which can never happen. Measured in real Chrome:
    // the gear navigates the URL to `view=settings`, and Settings replaces the
    // session surface -- at this point `chip: null`, `composer: 0`,
    // `thread: 0`. The chip is only rebuilt once the app is back on a view that
    // renders the rail foot (kikx-view-containers.mjs buildProjectsContainer ->
    // buildSidebarSessionObjects(app, { group: 'footer' })).
    //
    // So the persistence proof has to name an element that exists in THIS view.
    // The Settings General card renders the account facts as a <dl>
    // (kikx-system-settings-view.mjs: 'Name'/'Email' + account.name/email);
    // waiting on it proves the PATCH result reached app state, which is the
    // behaviour this test is about. Measured: the PATCH returns 200 with
    // name:"Stagehand User" and the facts list flips within one frame.
    await waitForPagePredicate(page, () => {
      if (document.querySelector('aeor-modal[title="Account"]'))
        return false;
      let facts = [ ...document.querySelectorAll('.kikx-settings-general__facts dt') ]
        .map((term) => `${term.textContent.trim()}=${(term.nextElementSibling?.textContent || '').trim()}`);
      return facts.includes('Name=Stagehand User');
    });

    // Return to the thread the way boot does, by URL, which also makes the next
    // assertion STRONGER than before: the name has to survive a page load that
    // re-reads the account from the server, not just an in-memory render.
    // (`_minimizeCurrent`, the '< Exit Settings' crumb, pops to the projects
    // grid -- measured -- so it does not land on the thread and cannot be used
    // here.)
    await page.goto(`${fixture.baseURL}/?code=stagehand-test&session=session_1&view=thread`, {
      waitUntil: 'domcontentloaded',
      timeout: 10000,
    });
    await page.waitForSelector('.kikx-composer textarea', { timeout: 10000 });
    await waitForPagePredicate(page, () => document.querySelector('.kikx-account-chip')?.textContent?.includes('Stagehand User'));

    // The account Save lands a paint (state.account changes -> the shell
    // rebuilds its leaves, composer included — the standing rebuild doctrine),
    // and stagehand's locator resolves non-atomically against it: measured
    // `notconnected` on every run (2026-11-14). Retry the detached-node race
    // instead of failing the run on scheduler timing.
    let filled = false;
    for (let attempt = 0; attempt < 6 && !filled; attempt++) {
      try {
        await page.locator('.kikx-composer textarea').fill('This should render with my account name.');
        filled = true;
      } catch (error) {
        if (!/notconnected|detached from document/.test(String(error?.message || error)))
          throw error;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
    assert.ok(filled, 'the composer accepted the fill after retrying the detached-node race');

    // Vision property 6 (the quiet surface): the desktop composer has no Send
    // button, so the only way to commit a message is Enter. Pressing the real
    // key exercises the shipped path -- textarea keydown -> onComposerKeydown
    // -> form.requestSubmit() -- instead of a control the map removes.
    //
    // This used to click `.kikx-send-button`. That control no longer exists on
    // any viewport -- not hidden, unrendered -- and clicking an absent node is
    // what the old retry loop was hiding as a "detached-node race".
    let sent = false;
    for (let attempt = 0; attempt < 6 && !sent; attempt++) {
      try {
        // Stagehand drift fix (owner queue #2): the understudy locator has no
        // .press(). Focus box-model-free with sendClickEvent (a DOM click, no
        // hit-testing), then Enter through the SDK's own CDP keyPress — the
        // documented keyboard path.
        await page.locator('.kikx-composer textarea[name="message"]').sendClickEvent();
        await page.keyPress('Enter');
        sent = true;
      } catch (error) {
        if (!/notconnected|detached from document/.test(String(error?.message || error)))
          throw error;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
    assert.ok(sent, 'the Enter press landed after retrying the detached-node race');
    await page.waitForSelector('.kikx-frame--UserMessage', { timeout: 10000 });

    let result = await page.evaluate(() => {
      let frame = document.querySelector('.kikx-frame--UserMessage');
      return {
        label: frame?.querySelector('.kikx-frame__meta-main strong')?.textContent || '',
        text: frame?.textContent || '',
      };
    });

    assert.equal(result.label, 'Stagehand User');
    assert.match(result.text, /This should render with my account name\./);
  } finally {
    await stagehand.close().catch(() => {});
    await fixture.close();
    if (previousOpenAIAPIKey == null)
      delete process.env.OPENAI_API_KEY;
    else
      process.env.OPENAI_API_KEY = previousOpenAIAPIKey;
  }
});

async function waitForTwoAnimationFrames(page) {
  await page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
}

async function waitForPagePredicate(page, predicate, timeoutMS = 10000) {
  let start = Date.now();
  while (Date.now() - start < timeoutMS) {
    if (await page.evaluate(predicate))
      return;

    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  throw new Error('Timed out waiting for page predicate');
}
