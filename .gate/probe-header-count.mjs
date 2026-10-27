#!/usr/bin/env node
'use strict';

// Prong A — browser measurement of the merged topbar.
// Counts live DOM nodes on a REAL server, not from source.
//
// Usage: node .gate/probe-header-count.mjs [baseURL] [code]
//   baseURL defaults to http://127.0.0.1:3001 (the kikx2 clone).
//
// Prints a JSON blob and a final PROBE_RESULT line. Exit 0 only when the
// merged bar is the single header and the moved controls live in the sidebar.

import { chromium } from 'playwright';

const baseURL = (process.argv[2] || 'http://127.0.0.1:3001').replace(/\/+$/, '');
const code = process.argv[3] || '';

const url = code ? `${baseURL}/?code=${encodeURIComponent(code)}` : `${baseURL}/`;

const browser = await chromium.launch({
  args: [ '--no-sandbox', '--disable-setuid-sandbox' ],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

const consoleErrors = [];
page.on('console', (msg) => {
  if (msg.type() === 'error')
    consoleErrors.push(msg.text());
});
page.on('pageerror', (err) => consoleErrors.push(`pageerror: ${err.message}`));

let result;
try {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });

  // Wait for the shell to mount. Either the merged bar or the auth screen.
  await page.waitForFunction(() => {
    return Boolean(
      document.querySelector('kikx-app')?.shadowRoot
      || document.querySelector('.kikx-topbar')
      || document.querySelector('aeor-input, input[type="email"], [data-auth]'),
    );
  }, { timeout: 15000 });

  // Give reactive state a beat to settle after auth.
  await page.waitForTimeout(1500);

  result = await page.evaluate(() => {
    const root = document.querySelector('kikx-app');
    const scope = root?.shadowRoot || document;

    const sel = (s) => Array.from(scope.querySelectorAll(s));
    const text = (el) => (el?.textContent || '').replace(/\s+/g, ' ').trim();

    const headers = sel('div.kikx-window__header');
    const topbars = sel('.kikx-topbar');
    const merged = sel('.kikx-topbar.kikx-window__header');
    const sessionObjects = sel('.kikx-session-objects');
    const objectButtons = sel('.kikx-session-objects button');
    const actionsBar = sel('.kikx-topbar__actions');
    const search = sel('input[type="search"], .kikx-session-search, [data-kikx-search]');

    // Which bar, if any, contains the moved controls?
    const labels = [ 'Account', 'Agents', 'Teams', 'Sign out' ];
    const placement = {};
    for (const label of labels) {
      const inSidebar = objectButtons.some((b) => text(b) === label);
      const inTopbar = topbars.some((bar) => {
        return Array.from(bar.querySelectorAll('button')).some((b) => text(b) === label);
      });
      const anywhere = sel('button').some((b) => text(b) === label);
      placement[label] = { inSidebar, inTopbar, anywhere };
    }

    return {
      href: location.href,
      authed: Boolean(topbars.length || sessionObjects.length),
      counts: {
        kikxWindowHeader: headers.length,
        kikxTopbar: topbars.length,
        mergedHeaderTopbar: merged.length,
        kikxSessionObjects: sessionObjects.length,
        sessionObjectButtons: objectButtons.length,
        topbarActions: actionsBar.length,
        searchInputs: search.length,
      },
      objectButtonLabels: objectButtons.map(text),
      placement,
      // Header nodes that are NOT the merged topbar. Anything here is a second bar.
      strayHeaders: headers.filter((h) => !h.classList.contains('kikx-topbar')).length,
      bodyTextSample: (scope.body?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 220),
      authWall: Boolean(scope.querySelector('input[type="email"], [data-auth], .kikx-auth')),
    };
  });
} finally {
  await browser.close();
}

result.consoleErrors = consoleErrors.slice(0, 10);

const c = result.counts;
const placementOk = [ 'Account', 'Agents', 'Teams', 'Sign out' ].every((label) => {
  const p = result.placement[label];
  return p.inSidebar && !p.inTopbar;
});

const verdict = {
  singleTopbar: c.kikxTopbar === 1,
  noStrayHeader: result.strayHeaders === 0,
  headerIsTheTopbar: c.kikxWindowHeader === c.kikxTopbar,
  controlsInSidebarOnly: placementOk,
  searchInBar: c.searchInputs >= 1,
};

result.verdict = verdict;
result.PROBE_RESULT = Object.values(verdict).every(Boolean) ? 'PASS' : 'FAIL';

console.log(JSON.stringify(result, null, 2));
console.log(`PROBE_RESULT=${result.PROBE_RESULT}`);
process.exit(result.PROBE_RESULT === 'PASS' ? 0 : 1);
