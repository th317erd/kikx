'use strict';

// P2-A real-browser smoke: the content-prep module worker returns parity markdown
// HTML over the versioned worker-client envelope, the main-side renderer mounts
// the long result with DOM identity, and the disabled-worker path falls back to
// main markdownToHTML.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';

import { findChromeExecutable } from '../stagehand/stagehand-test-utils.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CONTENT_TYPES = new Map([
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
]);

function startStaticServer(root) {
  let server = http.createServer(async (request, response) => {
    let pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);
    if (pathname === '/' || pathname === '/__content-smoke.html') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><meta charset="utf-8"><title>content prep smoke</title>');
      return;
    }
    let target = path.resolve(root, '.' + pathname);
    if (!target.startsWith(path.resolve(root))) {
      response.writeHead(403).end('forbidden');
      return;
    }
    try {
      let body = await fsp.readFile(target);
      response.writeHead(200, {
        'content-type': CONTENT_TYPES.get(path.extname(target)) || 'application/octet-stream',
        'cache-control': 'no-store',
      });
      response.end(body);
    } catch {
      response.writeHead(404).end('not found');
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      let { port } = server.address();
      resolve({
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => {
          server.closeAllConnections?.();
          server.close(() => done());
        }),
      });
    });
  });
}

test('content-prep module worker returns parity markdown and disabled path falls back on main', async (t) => {
  if (!findChromeExecutable()) {
    t.skip('content-prep browser smoke requires Chrome; findChromeExecutable() found none');
    return;
  }
  assert.ok(fs.existsSync(path.join(ROOT, 'src/client/workers/content-prep-worker.mjs')));

  let server = await startStaticServer(ROOT);
  let browser;
  try {
    browser = await chromium.launch({ executablePath: findChromeExecutable(), headless: true });
    let page = await browser.newPage();
    let errors = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    await page.goto(`${server.origin}/__content-smoke.html`, { waitUntil: 'load' });

    let result = await page.evaluate(async () => {
      let { markdownToHTML } = await import('/src/client/lib/markdown-parser.mjs');
      let { renderMarkdownPreparedToElement } = await import('/src/client/lib/markdown-renderer.mjs');
      let {
        requestMarkdownPreparation,
        resetContentPrepClient,
      } = await import('/src/client/lib/content-prep-client.mjs');
      let { createWorkerClient } = await import('/src/client/lib/worker-client.mjs');

      let blocks = [];
      for (let index = 0; index < 80; index += 1)
        blocks.push(`## Section ${index}\n\nParagraph **bold-${index}** with [link](https://example.com/${index}).`);
      let text = blocks.join('\n\n');
      let expected = markdownToHTML(text);

      let started = performance.now();
      let prepared = await requestMarkdownPreparation(text, { key: 'content:smoke', revision: 1 });
      let workerMs = performance.now() - started;
      let host = document.createElement('div');
      let mountStarted = performance.now();
      let first = renderMarkdownPreparedToElement(document, text, prepared.html, {
        className: 'kikx-frame__content kikx-markdown',
      });
      host.appendChild(first);
      let second = renderMarkdownPreparedToElement(document, text, prepared.html, {
        className: 'kikx-frame__content kikx-markdown',
      });
      host.appendChild(second);
      let mountMs = performance.now() - mountStarted;
      let identityPreserved = first !== second;
      let heading = first.querySelector('h2')?.textContent || '';
      resetContentPrepClient();

      let disabledClient = createWorkerClient({ enabled: false });
      let fallback = await requestMarkdownPreparation(text, {
        client: disabledClient,
        key: 'content:fallback',
        revision: 1,
      });
      disabledClient.terminate();

      return {
        expectedMatches: prepared.html === expected,
        fallbackMatches: fallback.html === expected,
        fallbackFlag: prepared.fallback === true || fallback.fallback === true,
        identityPreserved,
        heading,
        bodyNodeCount: first.querySelectorAll('strong, a').length,
        workerMs,
        mountMs,
      };
    });

    assert.deepEqual(errors, []);
    assert.equal(result.expectedMatches, true, 'real content-prep worker HTML equals pure markdownToHTML');
    assert.equal(result.fallbackMatches, true, 'disabled worker falls back to main parser output');
    assert.equal(result.fallbackFlag, true);
    assert.equal(result.identityPreserved, true, 'cached fragments clone into independent DOM nodes');
    assert.equal(result.heading, 'Section 0');
    assert.ok(result.bodyNodeCount >= 160);
    assert.ok(result.workerMs < 4000, `browser worker markdown preparation bounded (${result.workerMs.toFixed(1)}ms)`);
    assert.ok(result.mountMs < 4000, `long-markdown mount bounded (${result.mountMs.toFixed(1)}ms)`);
  } finally {
    await browser?.close();
    await server.close();
  }
});
