'use strict';

// Owner annotation (2026-12-14 screenshot): "Titlebar is too tall. The new
// 'Dismiss' button is pushing it out of whack. Please shrink the 'Dismiss'
// button so that the titlebar continues to match all other message titlebar
// heights."
//
// The titlebar is the frame's .kikx-frame__meta row (padding 12/12/8 from
// frame-colors.css, identical for every message type). The Dismiss control is
// built by the SHARED factory (message-frame-element.mjs) for plain
// AgentMessage and for the Update card alike: `size="1.75rem"` ->
// --apb-size -> a 35px circle at the framework's 20px root, while the row's
// text line box is ~19-22px. .kikx-frame__meta is a flex row, so it grows to
// its TALLEST child: the control, not the text, sets the titlebar height.
//
// The gate is MEASURED, not asserted on class names (the parity spec's
// lesson): render the PRODUCTION kikx-frame-item with the REAL vendored and
// app stylesheets in a real Chrome, measure .kikx-frame__meta WITH the
// control mounted, remove ONLY the control node, measure the same row again.
// The difference is exactly what the Dismiss inflates — same frame type, same
// chip, same text, one node removed, so no frame-kind confound can hide in it.
//
// Before the fix this delta is ~13-16px (RED). After the fix it must be
// <= 0.5px while the control still exists with a visible box, so a control
// shrunk to nothing cannot pass the gate.

import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname, normalize, resolve } from 'node:path';

import { chromium } from 'playwright';

import { findChromeExecutable } from '../stagehand/stagehand-test-utils.mjs';
import { readCssBundleSync } from '../../client/support/css-bundle.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..', '..');
const VENDOR = process.env.KIKX_AEOR_WEB_COMPONENTS_ROOT
  || '/home/wyatt/Projects/aeor-web-components';

// The same vendor stylesheets the shell loads, in order — the Dismiss is a
// custom element whose box comes from aeor-progress-button.css, so skipping
// them would measure a 0x0 node against a 0x0 node and "pass".
const VENDOR_STYLES = [
  'styles/tokens.css',
  'styles/globals.css',
  'styles/components.css',
  'components/aeor-input.css',
  'components/aeor-modal.css',
  'components/aeor-select.css',
  'components/aeor-checkbox.css',
  'components/aeor-confirm-button.css',
  'components/aeor-progress-button.css',
];

// Mirror src/client/index.html's app <link> order: frame-colors.css is a
// SEPARATE sheet after app.css (not part of the app.css @import bundle), and
// it owns the .kikx-frame__meta-status chip rules. Omitting it made the chip
// compute display:block at 76.75px and masked every measurement (first run
// measured a row that does not exist in the real shell).
const APP_STYLES = [
  'client/styles/app.css',
  'client/styles/frame-colors.css',
  'client/styles/questions.css',
  'client/styles/raw-markdown.css',
];

const MIME = {
  '.mjs': 'text/javascript',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.html': 'text/html',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

// The annotated card: a completed end-turn report, plain markdown content,
// Dismiss mounted by the item's fallback (shared factory).
const FRAME = {
  id: 'f-titlebar',
  type: 'AgentMessage',
  sessionID: 'session_1',
  authorID: 'agent_marie',
  authorDisplayName: 'Marie',
  order: 1,
  content: {
    text: 'Runtime seam verified, committed, queue closed - pausing on the one direction call the completion opens up.',
    turnReport: true,
    summary: 'Runtime seam verified, committed, queue closed.',
    details: 'Details: raw gate output in tool output 0FFC7728786C45C7.',
    status: 'success',
  },
  hidden: false,
  deleted: false,
};

function readIfPresent(absolutePath) {
  try {
    return readFileSync(absolutePath, 'utf8');
  } catch {
    return null;
  }
}

function styleTags() {
  let missingVendor = [];
  let blocks = [];

  for (let rel of VENDOR_STYLES) {
    let text = readIfPresent(join(VENDOR, rel));
    if (text === null) {
      missingVendor.push(rel);
      continue;
    }
    blocks.push(`<style data-vendor="${rel}">${text}</style>`);
  }

  for (let rel of APP_STYLES) {
    let stylePath = join(REPO, 'src', rel);
    blocks.push(`<style data-app="${rel}">${readCssBundleSync(stylePath)}</style>`);
  }

  return { html: blocks.join('\n'), missingVendor };
}

function harnessPage() {
  let { html, missingVendor } = styleTags();

  return {
    missingVendor,
    page: `<!doctype html>
<html><head><meta charset="utf-8"><title>titlebar</title>
<style>
  body { margin: 0; background: #0d1117; font-family: system-ui, sans-serif; }
  #thread { width: 860px; }
</style>
${html}
</head><body>
  <div id="thread"></div>
  <script type="module">
    window.__result = { stage: 'start' };
    try {
      const { kikxState } = await import('/src/client/state/kikx-state.mjs');
      await import('/src/client/components/kikx-frame-item.mjs');

      const FRAME = ${JSON.stringify(FRAME)};

      const item = document.createElement('kikx-frame-item');
      document.getElementById('thread').appendChild(item);
      item.updateFrame(FRAME, kikxState);

      window.__result = { stage: 'rendered' };
    } catch (error) {
      window.__result = { stage: 'error', error: String((error && error.stack) || error) };
    }
  </script>
</body></html>`,
  };
}

function startStaticServer(harnessHTML) {
  // fonts/ because the inlined vendor stylesheets resolve their relative
  // ../fonts/*.woff2 against the document URL — real text metrics, not a
  // fallback face.
  let roots = [
    ['/vendor/aeor-web-components/', VENDOR],
    ['/fonts/', join(VENDOR, 'fonts')],
    ['/src/', join(REPO, 'src')],
  ];

  let server = createServer((request, response) => {
    let url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/__titlebar')
      return response.writeHead(200, { 'content-type': 'text/html' }).end(harnessHTML);

    for (let [prefix, root] of roots) {
      if (!url.pathname.startsWith(prefix))
        continue;

      let target = normalize(join(root, url.pathname.slice(prefix.length)));
      if (!target.startsWith(normalize(root)))
        return response.writeHead(403).end('forbidden');

      let body;
      try {
        body = readFileSync(target);
      } catch {
        return response.writeHead(404).end('not found');
      }

      return response.writeHead(200, {
        'content-type': MIME[extname(target)] || 'application/octet-stream',
      }).end(body);
    }

    return response.writeHead(404).end('not found');
  });

  return new Promise((resolvePromise) => {
    server.listen(0, '127.0.0.1', () => resolvePromise({ server, port: server.address().port }));
  });
}

test('the Dismiss control does not inflate the message titlebar row', async (t) => {
  let chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('real-browser coverage requires Chrome; findChromeExecutable() found none');
    return;
  }

  let { page: harnessHTML, missingVendor } = harnessPage();
  assert.deepEqual(missingVendor, [],
    'the vendored aeor-web-components stylesheets must be present, or the Dismiss '
    + 'has no box to measure. Set KIKX_AEOR_WEB_COMPONENTS_ROOT if the checkout moved.');

  let { server, port } = await startStaticServer(harnessHTML);
  t.after(() => new Promise((done) => server.close(done)));

  let browser = await chromium.launch({ executablePath: chromePath, args: [ '--no-sandbox' ] });
  t.after(() => browser.close());

  let page = await browser.newPage({ viewport: { width: 900, height: 800 } });

  let pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  let failedResponses = [];
  page.on('response', (response) => {
    if (response.status() >= 400)
      failedResponses.push(response.status() + ' ' + response.url());
  });
  page.on('console', (message) => {
    if (message.type() === 'error')
      pageErrors.push(message.text() + ' @ ' + JSON.stringify(message.location()));
  });
  page.on('requestfailed', (request) => {
    failedResponses.push('FAILED ' + request.url() + ' ' + (request.failure()?.errorText || ''));
  });

  await page.goto(`http://127.0.0.1:${port}/__titlebar`, { waitUntil: 'networkidle' });
  await page.waitForFunction(
    () => window.__result && window.__result.stage !== 'start',
    null,
    { timeout: 20000 },
  );
  let result = await page.evaluate(() => window.__result);

  t.diagnostic('render report: ' + JSON.stringify(result));
  if (pageErrors.length > 0)
    t.diagnostic('page errors: ' + pageErrors.join(' | '));
  if (failedResponses.length > 0)
    t.diagnostic('failed requests: ' + failedResponses.join(' | '));

  // Network noise (favicon, fonts the shell itself 404s) is not a page error;
  // parity spec treats it the same way. Script errors are.
  assert.deepEqual(pageErrors.filter((text) => !text.includes('Failed to load resource')), [],
    'the harness page threw script errors');
  assert.deepEqual(failedResponses, [], 'every asset the harness asked for must exist');
  assert.equal(result.stage, 'rendered', 'the harness failed: ' + (result.error || ''));

  // Custom elements upgrade asynchronously; measure only after they have.
  await page.waitForTimeout(150);

  let measured = await page.evaluate(() => {
    const round = (value) => Math.round(value * 100) / 100;
    const row = document.querySelector('#thread .kikx-frame__meta');
    const control = document.querySelector('#thread .kikx-update__dismiss');
    if (!row)
      return { stage: 'no-row' };
    const kids = [...row.children].map((n) => ({
      tag: n.tagName.toLowerCase(),
      cls: String(n.className).slice(0, 60),
      h: round(n.getBoundingClientRect().height),
      w: round(n.getBoundingClientRect().width),
    }));
    const rowStyle = getComputedStyle(row);
    const chip = row.querySelector('.kikx-frame__meta-status');
    const chipInfo = chip
      ? (() => {
        const r = chip.getBoundingClientRect();
        return { h: round(r.height), disp: getComputedStyle(chip).display, txt: (chip.textContent || '').slice(0, 40) };
      })()
      : null;

    const withHeight = round(row.getBoundingClientRect().height);
    const controlBox = control ? control.getBoundingClientRect() : null;
    const controlInfo = control
      ? {
        present: true,
        width: round(controlBox.width),
        height: round(controlBox.height),
        label: control.getAttribute('label'),
        sizeAttr: control.getAttribute('size'),
        innerSize: getComputedStyle(control).getPropertyValue('--apb-size').trim(),
      }
      : { present: false };

    // Same row, same frame, one node removed: the delta isolates the control.
    if (control)
      control.remove();
    void row.offsetHeight; // force layout before the second read
    const withoutHeight = round(row.getBoundingClientRect().height);

    return {
      stage: 'measured',
      withHeight,
      withoutHeight,
      delta: round(withHeight - withoutHeight),
      control: controlInfo,
      kids,
      chipInfo,
      rowFlexWrap: rowStyle.flexWrap,
      rowPad: rowStyle.paddingTop + '/' + rowStyle.paddingBottom,
      rowHeightComputed: rowStyle.height,
      rowAlign: rowStyle.alignItems + '/' + rowStyle.alignContent + '/' + rowStyle.flexWrap,
      rowFont: rowStyle.fontSize + '/' + rowStyle.lineHeight,
      itemClass: document.querySelector('#thread .kikx-frame')?.className || 'none',
    };
  });

  t.diagnostic('titlebar measurement: ' + JSON.stringify(measured));

  assert.equal(measured.stage, 'measured',
    'the titlebar row or its measurement path was missing: ' + JSON.stringify(measured));

  // The control must still be RENDERED and clickable-sized: a control shrunk
  // to nothing would make the delta pass vacuously. 14px is the liveness floor
  // (a circle with a 3px ring and an icon glyph), not an owner spec.
  assert.equal(measured.control.present, true, 'the Dismiss control did not render');
  assert.equal(measured.control.label, 'Dismiss',
    'the factory no longer mounts a Dismiss-labelled control: ' + JSON.stringify(measured.control));
  assert.ok(measured.control.height >= 14,
    'the Dismiss box collapsed below a visible target: ' + JSON.stringify(measured.control));

  // THE GATE: mounting the Dismiss may not make the titlebar taller than the
  // same titlebar without it (the height every other message titlebar has).
  assert.ok(measured.delta <= 0.5,
    'the Dismiss inflates the titlebar by ' + measured.delta + 'px '
    + '(with=' + measured.withHeight + 'px, without=' + measured.withoutHeight + 'px, '
    + 'control=' + JSON.stringify(measured.control) + ')');
});
