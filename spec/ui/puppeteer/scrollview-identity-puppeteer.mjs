'use strict';

// Spec 18 (filter-system §11 rule 4 / §13): "Proper Scrollview Identity".
// A filter-signature change routes through aeor-scrollview.setSource, which
// (per the S4-entry spike verdict, read from vendor source) currently does
// windowEl.replaceChildren() + clears _segmentEls/_segments/page-load state
// — every keyed row node is destroyed and re-created, replaying entry
// animations and re-running consumer bindings. The owner's rule: a frame in
// BOTH the old and new filter sets REMAINS PRESENT — same node, never a
// remount. This asserts the contract the adapter will request via
// setSource(source, { preserveItems: true }); until the vendor extension
// lands it fails (the option is ignored and the wipe happens) — the RED
// proof of the gap, then the GREEN of the fix.
//
// Runs against the live dev server origin (which serves /vendor from the
// live checkout), driving the component directly for determinism — the app
// fixture would add unrelated surfaces to a component contract.

import assert from 'node:assert/strict';
import test from 'node:test';

import puppeteer from 'puppeteer-core';

import { findChromeExecutable } from '../stagehand/stagehand-test-utils.mjs';

const BASE = process.env.KIKX_BASE_URL || 'http://127.0.0.1:3002';

test('18. setSource with preserveItems keeps surviving keyed nodes identical (rule 4)', async (t) => {
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('scrollview identity browser coverage requires Chrome');
    return;
  }

  const browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: process.env.KIKX_PUPPETEER_HEADLESS === '0' ? false : 'new',
    args: [ '--no-sandbox', '--disable-setuid-sandbox' ],
  });
  t.after(() => browser.close());

  const page = await browser.newPage();
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });

  const result = await page.evaluate(async () => {
    await import('/vendor/aeor-web-components/components/aeor-scrollview.js');

    const host = document.createElement('div');
    host.style.cssText = 'width:400px;height:300px;position:relative';
    document.body.append(host);
    const view = document.createElement('aeor-scrollview');
    view.style.cssText = 'display:block;width:400px;height:300px';
    view.setAttribute('page-load-debounce', '0');
    host.append(view);

    const makeSource = (keys) => {
      const items = keys.map((key) => ({ key }));
      return {
        total: items.length,
        pageSize: 12,  // >= items.length: the initial load fetches ONLY
                       // totalPages-1, so every item must share that one page.
        async loadPage({ start, end }) {
          // Contract (vendor _loadPageNow): the result must be { items } — a
          // bare array is silently discarded and the page never loads.
          return { items: items.slice(start, end) };
        },
        renderItem(item) {
          const el = document.createElement('div');
          el.dataset.svKey = item.key;
          el.textContent = item.key;
          return el;
        },
      };
    };

    // A fixed 150ms after setSource is a guess, not a condition: under lane load
    // the render has not finished, `before` comes back short and the identity
    // assertions fail on a correct implementation. This spec flaked at
    // concurrency 4 AND 2 while passing 3/3 solo. Poll for the state we actually
    // need instead of sleeping at it.
    const waitFor = async (predicate, what, timeout = 10000) => {
      const started = Date.now();
      for (;;) {
        if (predicate())
          return;
        if (Date.now() - started > timeout)
          throw new Error(`timed out after ${timeout}ms waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };

    view.setSource(makeSource([ 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8' ]));
    await waitFor(
      () => host.querySelectorAll('[data-sv-key]').length >= 5,
      'the first source to render its items',
    );

    const before = {};
    for (const el of host.querySelectorAll('[data-sv-key]'))
      before[el.dataset.svKey] = el;

    // The filter change: a5..a8 leave the set; a1..a4 survive — exactly the
    // contract rule 4 speaks about.
    view.setSource(makeSource([ 'a1', 'a2', 'a3', 'a4' ]), { preserveItems: true });
    await waitFor(
      () => host.querySelectorAll('[data-sv-key]').length === 4,
      'the filtered source to swap the window down to four survivors',
    );

    const survivors = {};
    for (const el of host.querySelectorAll('[data-sv-key]'))
      survivors[el.dataset.svKey] = el;

    return {
      beforeCount: Object.keys(before).length,
      afterCount: Object.keys(survivors).length,
      sameRefs: [ 'a1', 'a2', 'a3', 'a4' ].every((k) => survivors[k] && survivors[k] === before[k]),
      connected: [ 'a1', 'a2', 'a3', 'a4' ].every((k) => survivors[k]?.isConnected === true),
      removed: !survivors.a5 && host.querySelector('[data-sv-key="a5"]') == null,
    };
  });

  assert.ok(result.beforeCount >= 5, `first source must render its items (got ${result.beforeCount})`);
  assert.equal(result.removed, true, 'leaving keys are gone after the reset — identity never preserves exits');
  assert.ok(result.sameRefs,
    `surviving keyed nodes must be the SAME elements across setSource preserveItems (rule 4): before=${result.beforeCount} after=${result.afterCount}`);
  assert.ok(result.connected, 'survivors stay connected — a detach/reattach would restart animations and rebind listeners');
});
