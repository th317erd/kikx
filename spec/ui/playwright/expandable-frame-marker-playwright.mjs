'use strict';

// The owner's third clause, measured the way he asked for it:
//
//   "Clicking on the 'Details' that should ALWAYS be present on ANY & ALL
//    expandable frames (please go look, because this was missed on quite a
//    number of them)."
//
// The DOM-level spec (spec/client/expandable-marker-all-frames-spec.mjs) proves a
// marker NODE is produced by every frame type. That is a weaker claim than the
// owner made. He was describing something he could not FIND ON SCREEN, so the
// property that matters is that the affordance is visible and pressable under
// the real cascade. mini-DOM has no cascade and no layout: a marker with
// `display:none`, a marker painted the same colour as the surface behind it, and
// a marker clipped by an ancestor's overflow all pass a DOM-presence test.
//
// So this mounts every frame type through its own production render path -- the
// same construction the client spec uses -- and then asks Chromium for the truth:
//
//   * a non-zero box, so there is something to aim at
//   * the shared rule actually applied (uppercase, no browser triangle)
//   * legible contrast against the COMPOSITED background, opacity folded in
//   * a real `page.mouse` press on it OPENS the disclosure
//
// The press is the clause verbatim. It is also the only check here that layout
// hit-testing can veto: a 0x0 node, or one covered by a sibling, receives no click
// however present it is in the tree.
//
// Two marker rules exist, and the negative controls for this spec are orthogonal
// (measured, not assumed): setting `display:none` on `.kikx-details-marker` fails
// the Update and Question arms only; doing it to `.kikx-details-control` fails the
// Compact arm only. Both were run when this spec was written.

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

// Read the shell's stylesheet list instead of retyping it. A hand-copied list
// drifts from `index.html`, and a hand-copied ORDER would hide a cascade bug --
// which is the exact class of bug a marker-styling spec exists to catch.
function shellStylesheets() {
  const html = readFileSync(join(REPO, 'src', 'client', 'index.html'), 'utf8');
  const hrefs = [ ...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/g) ]
    .map((match) => match[1].split('?')[0]);
  assert.ok(hrefs.length >= 20,
    `expected the shell's stylesheet list, found ${hrefs.length}; the harness would `
    + 'otherwise measure default browser styling and call it a pass');
  return hrefs;
}

function harnessPage() {
  const links = shellStylesheets()
    .map((href) => `<link rel="stylesheet" href="${href}">`)
    .join('\n');

  return `<!doctype html>
<html><head><meta charset="utf-8"><title>expandable frame affordances</title>
${links}
<style>
  body { margin: 0; background: #0d1117; font-family: system-ui, sans-serif; }
  #stage { width: 620px; padding: 12px; }
  #stage > * { display: block; margin-bottom: 10px; }
</style>
</head><body>
<div id="stage"></div>
<script type="module">
window.__report = { stage: 'start' };

const MARKER = 'kikx-details-marker';
const CONTROL = 'kikx-details-control';

function parseRgb(text) {
  const numbers = String(text).match(/[\\d.]+/g);
  if (!numbers || numbers.length < 3)
    return null;
  return {
    r: +numbers[0], g: +numbers[1], b: +numbers[2],
    a: numbers[3] === undefined ? 1 : +numbers[3],
  };
}

// Composite the stack of translucent backgrounds down to the colour a reader
// actually sees behind the marker. Comparing text against a RAW
// rgba(255,255,255,0.035) reports a ~1.2 contrast ratio for text that is plainly
// legible on a dark surface -- a measurement bug that reads exactly like a
// product bug, and one this harness had before it was fixed.
function effectiveBackground(node) {
  const stack = [];
  for (let current = node; current; current = current.parentElement) {
    const parsed = parseRgb(getComputedStyle(current).backgroundColor);
    if (parsed && parsed.a > 0)
      stack.push(parsed);
  }
  const composed = { r: 13, g: 17, b: 23, a: 1 };   // the page's own background
  let acc = { ...composed };
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const layer = stack[i];
    acc = {
      r: layer.r * layer.a + acc.r * (1 - layer.a),
      g: layer.g * layer.a + acc.g * (1 - layer.a),
      b: layer.b * layer.a + acc.b * (1 - layer.a),
      a: 1,
    };
  }
  return 'rgb(' + Math.round(acc.r) + ', ' + Math.round(acc.g) + ', ' + Math.round(acc.b) + ')';
}

// An ancestor's opacity fades the text toward its background (the User-Message
// summary ships opacity 0.65), so it belongs in the contrast, not outside it.
function effectiveOpacity(node) {
  let value = 1;
  for (let current = node; current; current = current.parentElement) {
    const own = Number(getComputedStyle(current).opacity);
    if (Number.isFinite(own))
      value *= own;
  }
  return value;
}

function relativeLuminance({ r, g, b }) {
  const channel = (value) => {
    const v = value / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(fore, back) {
  const a = relativeLuminance(fore);
  const b = relativeLuminance(back);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function isClippedByAncestor(node, rect) {
  for (let current = node.parentElement; current; current = current.parentElement) {
    const style = getComputedStyle(current);
    if (!/hidden|clip/.test(style.overflow + style.overflowX + style.overflowY))
      continue;
    const box = current.getBoundingClientRect();
    if (rect.bottom > box.bottom + 1 || rect.right > box.right + 1
      || rect.top < box.top - 1 || rect.left < box.left - 1)
      return true;
  }
  return false;
}

function measure(node, kind) {
  const style = getComputedStyle(node);
  const rect = node.getBoundingClientRect();
  const fore = parseRgb(style.color);
  const back = parseRgb(effectiveBackground(node));
  const faded = effectiveOpacity(node);
  const contrast = fore && back
    ? contrastRatio({
      r: fore.r * faded + back.r * (1 - faded),
      g: fore.g * faded + back.g * (1 - faded),
      b: fore.b * faded + back.b * (1 - faded),
    }, back)
    : null;

  return {
    kind,
    text: String(node.textContent || '').trim(),
    width: rect.width,
    height: rect.height,
    display: style.display,
    visibility: style.visibility,
    opacity: style.opacity,
    color: style.color,
    background: effectiveBackground(node),
    contrast,
    textTransform: style.textTransform,
    listStyleType: style.listStyleType,
    clipped: isClippedByAncestor(node, rect),
    summaryCount: node.closest('details').querySelectorAll('summary').length,
  };
}

try {
  await import('/client/components/kikx-update-frame.mjs');
  const { KikxQuestionFrame } = await import('/client/components/kikx-question-frame.mjs');
  await import('/client/components/kikx-coordination-frame.mjs');
  await import('/client/components/kikx-user-message-frame.mjs');
  const { buildCompactFrameDisclosure } = await import('/client/components/compact-frame-view.mjs');

  const stage = document.getElementById('stage');
  const now = 1_700_000_000_000;
  const built = [];

  // 1. Update card. The frame that rolled its own private marker until 0f319949,
  //    and the only one that had no summary at all before 283882ac.
  const update = document.createElement('kikx-update-frame');
  stage.appendChild(update);
  update.updateFrame({
    id: 'f_up',
    type: 'AgentProgress',
    sessionID: 'ses',
    authorType: 'agent',
    timestamp: now,
    content: { text: 'Update summary line', full: 'The full expanded body of the update.' },
  }, {}, { handlers: {} });
  built.push([ 'Update', update, MARKER ]);

  // 2. Question frame.
  const question = new KikxQuestionFrame();
  stage.appendChild(question);
  question.frame = {
    id: 'f_q',
    type: 'Question',
    sessionID: 'ses',
    content: {
      question: {
        id: 'q1',
        text: 'Which branch should ship?',
        summary: 'Two branches, one decision',
        options: [ 'main', 'release' ],
      },
    },
  };
  built.push([ 'Question', question, MARKER ]);

  // 3. Coordination frame -- self-labelled summary.
  const coordination = document.createElement('kikx-coordination-frame');
  stage.appendChild(coordination);
  coordination.updateFrame({
    id: 'w1',
    type: 'UserMessage',
    authorType: 'system',
    authorID: 'internal:session-invite',
    authorDisplayName: 'Kikx session invite',
    targetAgentID: 'agent-worker',
    hidden: true,
    deleted: false,
    content: {
      text: 'You have been invited to "Bot message visibility" by Zav.',
      status: 'scheduled',
      agentID: 'agent-worker',
      agentName: 'Kikx-Node-Eng',
      invite: true,
    },
  }, {});
  built.push([ 'Coordination', coordination, 'self' ]);

  // 4. User message frame -- self-labelled summary.
  const userMessage = document.createElement('kikx-user-message-frame');
  stage.appendChild(userMessage);
  userMessage.updateFrame({
    id: 'u1',
    type: 'UserMessage',
    content: {
      text: 'Please implement the expandable prompt.',
      modelPrompt: {
        capturedAt: now,
        agentID: 'agent_1',
        agentName: 'Zav',
        userText: 'Please implement the expandable prompt.',
        messages: [ { role: 'user', content: 'Please implement it.' } ],
      },
    },
  }, {});
  built.push([ 'UserMessage', userMessage, 'self' ]);

  // 5. Compact/tool row -- the way in is a span inside a content-bearing summary.
  const compactBody = document.createElement('p');
  compactBody.textContent = 'tool output body';
  const compact = buildCompactFrameDisclosure({
    type: 'ToolCall',
    content: { text: 'Read File: src/client/app.mjs' },
    timestamp: now,
  }, [ compactBody ], document);
  stage.appendChild(compact.element);
  built.push([ 'Compact', compact.element, CONTROL ]);

  const report = {};
  for (const [ label, element, kind ] of built) {
    const details = element.tagName === 'DETAILS' ? element : element.querySelector('details');
    if (!details) {
      report[label] = { error: 'the frame rendered no <details>' };
      continue;
    }
    const node = kind === 'self'
      ? details.querySelector('summary')
      : details.querySelector('summary .' + kind) || details.querySelector('.' + kind);
    if (!node) {
      report[label] = { error: 'no affordance node matching .' + kind };
      continue;
    }
    // Tag by identity. Re-finding nodes by bounding box does not survive the
    // reflow that pressing the first frame causes, and the four "could not find
    // it" failures that produced described the harness, not the product.
    node.dataset.probeMarker = label;
    node.dataset.probeKind = kind;
    report[label] = measure(node, kind);
  }

  window.__report = { stage: 'measured', report };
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
    if (url.pathname === '/__markers')
      return response.writeHead(200, { 'content-type': 'text/html' }).end(harnessHTML);

    // The browser asks for a favicon unprompted. Answering it here keeps the
    // run's "no failed requests" assertion about the harness's own imports
    // instead of about a 404 the page cannot influence. Filtering the console
    // text instead would not work: Chromium's message for a 404 omits the URL.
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

test('every expandable frame renders a Details affordance that is visible and pressable', async (t) => {
  // A layout measurement needs a layout engine. Without one this spec cannot
  // measure anything, so it must SKIP rather than fail -- a red lane for a
  // missing browser would say nothing about the frames.
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('real-browser coverage requires Chrome; findChromeExecutable() found none');
    return;
  }

  const { server, port } = await startStaticServer(harnessPage());
  t.after(() => new Promise((done) => server.close(done)));

  const browser = await chromium.launch({ executablePath: chromePath, args: [ '--no-sandbox' ] });
  t.after(() => browser.close());

  const page = await browser.newPage({ viewport: { width: 900, height: 1400 } });

  // A page error must fail the run. A broken import renders nothing, and nothing
  // measures equal to nothing: that failure mode already produced a green run
  // over an empty page once in this lane's history.
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error')
      pageErrors.push(message.text());
  });

  await page.goto(`http://127.0.0.1:${port}/__markers`, { waitUntil: 'networkidle' });
  await page.waitForFunction(
    () => window.__report && window.__report.stage !== 'start',
    null,
    { timeout: 20000 },
  );
  const report = await page.evaluate(() => window.__report);

  assert.deepEqual(pageErrors, [], 'the harness page loaded cleanly');
  assert.equal(report.stage, 'measured', 'the harness measured the frames: ' + JSON.stringify(report));

  // Every type must have produced an affordance at all, before any nicer claim.
  assert.deepEqual(
    Object.keys(report.report).sort(),
    [ 'Compact', 'Coordination', 'Question', 'Update', 'UserMessage' ],
    'all five expandable frame types were mounted and produced a way in',
  );

  for (const [ label, info ] of Object.entries(report.report)) {
    assert.ok(!info.error, `${label}: ${info.error}`);
    assert.equal(info.summaryCount, 1,
      `${label}: the disclosure owns exactly one summary`);
  }

  // --- Visible -------------------------------------------------------------
  for (const [ label, info ] of Object.entries(report.report)) {
    assert.ok(info.width > 0 && info.height > 0,
      `${label}: the affordance has a ${info.width}x${info.height} box, so there is something to aim at`);
    assert.notEqual(info.display, 'none', `${label}: the affordance is not display:none`);
    assert.notEqual(info.visibility, 'hidden', `${label}: the affordance is not visibility:hidden`);
    assert.notEqual(Number(info.opacity), 0, `${label}: the affordance is not fully transparent`);
    assert.equal(info.clipped, false,
      `${label}: the affordance is not clipped away by an ancestor's overflow`);

    // Contrast is computed against the COMPOSITED background with ancestor
    // opacity folded in. The floor is deliberately low: this is a muted,
    // secondary affordance by design, and the question is "can it be seen",
    // not "does it meet body-text contrast".
    assert.ok(info.contrast !== null && info.contrast >= 1.4,
      `${label}: the affordance is legible (${info.contrast === null ? 'unparsable colour' : info.contrast.toFixed(2)}:1, `
      + `text ${info.color} on ${info.background})`);
  }

  // --- Named the same way every time --------------------------------------
  // The shared marker is what keeps the affordance uniform across types, and
  // resets the browser's own triangle so the app owns the one marker. The two
  // self-labelled summaries are exempt BY DESIGN: they say "Show instruction"
  // and "View sent prompt" in their own words, and appending a Details control
  // would render "Show instructionDetails". Scoping the assertion by kind is
  // the honest form of that exemption -- dropping it would lose the check for
  // the three frames that must carry the marker.
  for (const [ label, info ] of Object.entries(report.report)) {
    if (info.kind === 'self') {
      assert.ok(info.text.length > 0,
        `${label}: a self-labelled summary must name its own affordance, since it carries no shared marker`);
      continue;
    }
    assert.equal(info.textTransform, 'uppercase',
      `${label}: the shared marker rule applied (text-transform), so this is the app's marker and not a stray node`);
    assert.equal(info.listStyleType, 'none',
      `${label}: the browser's own disclosure triangle was reset, so only one marker is drawn`);
    // Exact, not /Details/i. A negative control that renamed the marker to
    // "NOT DETAILS" passed the case-insensitive form -- the mutation that this
    // assertion exists to catch went through, so the loose form proved nothing.
    assert.equal(info.text, 'Details', `${label}: and it is called exactly Details`);
  }

  // --- Pressable: the clause verbatim, "clicking on the Details" -----------
  for (const [ label ] of Object.entries(report.report)) {
    const node = await page.$(`[data-probe-marker="${label}"]`);
    assert.ok(node, `${label}: the affordance node is still there to press`);

    const openedBefore = await page.evaluate(
      (element) => Boolean(element.closest('details').open),
      node,
    );

    const box = await node.boundingBox();
    assert.ok(box, `${label}: the affordance has a layout box, so a reader can land a cursor on it`);

    // A real mouse press: hit-testing, a real `detail` value, and the browser's
    // real default action on a <summary>. This is the only step here that a
    // zero-sized or covered node cannot fake.
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(120);

    const openedAfter = await page.evaluate(
      (element) => Boolean(element.closest('details').open),
      node,
    );

    assert.notEqual(openedAfter, openedBefore,
      `${label}: a real mouse press on the affordance opened the disclosure `
      + `(before=${openedBefore}, after=${openedAfter})`);
  }
});
