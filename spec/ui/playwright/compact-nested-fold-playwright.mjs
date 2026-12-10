'use strict';

// The owner's rule has two halves, and only one of them had real-browser proof:
//
//   "I ONLY want the frame to expand on: 1. Message Titlebar click 2. The
//    'Expand' Quick-Action button on the side 3. Clicking on the 'Details'..."
//
// The affirmative half -- that a press on the row's status TEXT must not expand
// the frame -- was proven in Chromium, because the mechanism is a browser
// DEFAULT ACTION that no unit test reproduces faithfully.
//
// The same mechanism has a mirror-image failure: a press inside a NESTED
// disclosure (a tool card's Arguments/Output fold, which renders INSIDE a
// compact frame's body because `_ensureCompactContent` sets
// `_contentParent = this._compactView.body`) is ALSO a press inside a
// <summary>. A guard that cancels "any press inside any summary" therefore
// makes every nested tool fold unopenable by mouse -- collateral damage to a
// disclosure the owner never asked to change. The first version of this guard
// did exactly that.
//
// So this spec mounts a REAL `kikx-frame-item`, builds the real compact row
// through its production render path, puts a nested disclosure where a tool
// card would put one, and presses both summaries with a real mouse. The
// production `_onCompactClick` is the handler under test -- nothing here
// re-implements the rule, because a hand-copied rule proves only that the copy
// matches itself (a mistake this lane has already made once).
//
// Both assertions carry their own expectation, so the spec cannot pass by
// cancelling everything or by cancelling nothing:
//   * row status text  -> frame must NOT open   (the fourth way in)
//   * nested Arguments -> nested fold MUST open (collateral damage)

import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';

import { findChromeExecutable } from '../stagehand/stagehand-test-utils.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..', '..');
const VENDOR = process.env.KIKX_AEOR_WEB_COMPONENTS_ROOT
  || '/home/wyatt/Projects/aeor-web-components';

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

// Read the shell's stylesheet list rather than retyping it: the compact row's
// layout (and therefore where a mouse press lands) depends on the real cascade.
function shellStylesheets() {
  const html = readFileSync(join(REPO, 'src', 'client', 'index.html'), 'utf8');
  const hrefs = [ ...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/g) ]
    .map((match) => match[1].split('?')[0]);
  assert.ok(hrefs.length >= 20,
    `expected the shell's stylesheet list, found ${hrefs.length}`);
  return hrefs;
}

function harnessPage() {
  const links = shellStylesheets()
    .map((href) => `<link rel="stylesheet" href="${href}">`)
    .join('\n');

  return `<!doctype html>
<html><head><meta charset="utf-8"><title>compact nested fold</title>
${links}
<style>
  body { margin: 0; background: #0d1117; font-family: system-ui, sans-serif; }
  #stage { width: 620px; padding: 12px; }
</style>
</head><body>
<div id="stage"></div>
<script type="module">
window.__report = { stage: 'start' };

// The tool card is a host-supplied component. Register a stub so the compact
// content builds; the nested disclosure under test is appended explicitly,
// because tool-use-base's renderer is not the thing being measured.
class StubTool extends HTMLElement {
  updateFrame() {}
}
customElements.define('kikx-read-file-use', StubTool);

try {
  await import('/client/components/kikx-frame-item.mjs');

  const stage = document.getElementById('stage');
  const item = document.createElement('kikx-frame-item');
  stage.appendChild(item);

  item.updateFrame({
    id: 'read-nested',
    type: 'ReadFileToolFrame',
    content: {
      toolName: 'read-file',
      phase: 'result',
      status: 'success',
      input: { path: '/tmp/notes.txt' },
    },
  }, {
    clientToolComponentsByName: {
      'read-file': { tagName: 'kikx-read-file-use' },
    },
  });

  const rowDetails = item.querySelector('details.kikx-frame__compact');
  const body = item.querySelector('.kikx-frame__compact-body');
  if (!rowDetails || !body) {
    window.__report = { stage: 'error', error: 'the compact row did not render' };
    throw new Error('no compact row');
  }

  // Force the row open the way a titlebar press would, then let the content
  // build into the body. This is the state in which a nested fold is reachable.
  rowDetails.open = true;
  rowDetails.dispatchEvent(new Event('toggle'));
  await new Promise((done) => setTimeout(done, 50));

  // The markup renderArgumentsDetails() produces, placed exactly where the tool
  // card puts it: inside the compact BODY, which is inside the row's details.
  const nested = document.createElement('details');
  nested.className = 'kikx-tool-card__details';
  const nestedSummary = document.createElement('summary');
  nestedSummary.textContent = 'Arguments';
  nested.appendChild(nestedSummary);
  const nestedBody = document.createElement('pre');
  nestedBody.textContent = '{"path":"/tmp/notes.txt"}';
  nested.appendChild(nestedBody);
  body.appendChild(nested);

  // Tag by identity: re-finding nodes by position does not survive the reflow a
  // press causes.
  nestedSummary.dataset.probe = 'nested-summary';
  const rowSummary = rowDetails.querySelector('summary');
  rowSummary.dataset.probe = 'row-summary';

  window.__report = {
    stage: 'built',
    nestedInsideRow: rowDetails.contains(nested),
    nestedInsideBody: body.contains(nested),
  };
} catch (error) {
  window.__report = { stage: 'error', error: String((error && error.stack) || error) };
}
</script>
</body></html>`;
}

function startStaticServer(harnessHTML) {
  const roots = [
    [ '/vendor/aeor-web-components/', VENDOR ],
    [ '/fonts/', join(VENDOR, 'fonts') ],
    [ '/client/', join(REPO, 'src', 'client') ],
    [ '/shared/', join(REPO, 'src', 'shared') ],
  ];

  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    if (url.pathname === '/__nested')
      return response.writeHead(200, { 'content-type': 'text/html' }).end(harnessHTML);
    if (url.pathname === '/favicon.ico')
      return response.writeHead(204).end();

    for (const [ prefix, root ] of roots) {
      if (!url.pathname.startsWith(prefix))
        continue;
      const target = normalize(join(root, url.pathname.slice(prefix.length)));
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

  return new Promise((done) => {
    server.listen(0, '127.0.0.1', () => done({ server, port: server.address().port }));
  });
}

test('a nested tool fold inside a compact row still opens, and the row text still does not', async (t) => {
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('real-browser coverage requires Chrome; findChromeExecutable() found none');
    return;
  }

  const { server, port } = await startStaticServer(harnessPage());
  t.after(() => new Promise((done) => server.close(done)));

  const browser = await chromium.launch({ executablePath: chromePath, args: [ '--no-sandbox' ] });
  t.after(() => browser.close());

  const page = await browser.newPage({ viewport: { width: 900, height: 1200 } });

  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error')
      pageErrors.push(message.text());
  });

  await page.goto(`http://127.0.0.1:${port}/__nested`, { waitUntil: 'networkidle' });
  await page.waitForFunction(
    () => window.__report && window.__report.stage !== 'start',
    null,
    { timeout: 20000 },
  );

  const report = await page.evaluate(() => window.__report);
  assert.deepEqual(pageErrors, [], 'the harness page loaded cleanly');
  assert.equal(report.stage, 'built', 'the compact row rendered: ' + JSON.stringify(report));

  // The nesting is the premise of the whole spec. If the tool card did not land
  // inside the row's details, the press below measures something else.
  assert.equal(report.nestedInsideRow, true,
    'the nested disclosure really is inside the row <details>, which is what makes the press ambiguous');
  assert.equal(report.nestedInsideBody, true,
    'and inside the compact body, where _ensureCompactContent puts tool cards');

  const nestedSummary = await page.$('[data-probe="nested-summary"]');
  const rowSummary = await page.$('[data-probe="row-summary"]');
  assert.ok(nestedSummary, 'the nested Arguments summary is there to press');
  assert.ok(rowSummary, 'the row summary is there to press');

  const state = () => page.evaluate(() => ({
    nested: Boolean(document.querySelector('details.kikx-tool-card__details')?.open),
    row: Boolean(document.querySelector('details.kikx-frame__compact')?.open),
  }));

  // --- 1. The nested fold: pressing its summary must open THAT fold ----------
  const beforeNested = await state();
  assert.equal(beforeNested.nested, false, 'the nested fold starts closed');

  const nestedBox = await nestedSummary.boundingBox();
  assert.ok(nestedBox, 'the nested summary has a layout box');
  await page.mouse.click(nestedBox.x + nestedBox.width / 2, nestedBox.y + nestedBox.height / 2);
  await page.waitForTimeout(150);

  const afterNested = await state();
  assert.equal(afterNested.nested, true,
    'a real mouse press on a nested Arguments summary opens that fold '
    + `(before=${beforeNested.nested}, after=${afterNested.nested})`);

  // --- 2. The row's status text: the fourth way in the owner ruled out -------
  // Press the row summary's own description text, not the Details marker inside
  // it. This must NOT expand the compact row.
  await page.evaluate(() => {
    const details = document.querySelector('details.kikx-frame__compact');
    details.open = false;
    details.dispatchEvent(new Event('toggle'));
  });
  await page.waitForTimeout(80);

  const description = await page.$('.kikx-frame__compact-description');
  assert.ok(description, 'the compact row renders its status text');
  const descriptionBox = await description.boundingBox();
  assert.ok(descriptionBox, 'the status text has a layout box');

  const beforeText = await state();
  assert.equal(beforeText.row, false, 'the row is closed before the text press');

  await page.mouse.click(
    descriptionBox.x + descriptionBox.width / 2,
    descriptionBox.y + descriptionBox.height / 2,
  );
  await page.waitForTimeout(150);

  const afterText = await state();
  assert.equal(afterText.row, false,
    'a real mouse press on the row STATUS TEXT must not expand the frame '
    + `(before=${beforeText.row}, after=${afterText.row})`);
});
