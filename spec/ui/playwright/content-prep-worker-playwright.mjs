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
      let { tokenizeBash } = await import('/src/client/lib/bash-tokenizer.mjs');
      let { renderMarkdownPreparedToElement } = await import('/src/client/lib/markdown-renderer.mjs');
      let {
        clearContentPrepCache,
        requestBashPreparation,
        requestMarkdownPreparation,
        requestToolOutputPreparation,
        resetContentPrepClient,
      } = await import('/src/client/lib/content-prep-client.mjs');
      let { formatToolOutputText } = await import('/src/client/lib/content-prep-service.mjs');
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

      let longBash = 'if true; then echo "$HOME" 42 # note\nfi\n'.repeat(120);
      let bashStarted = performance.now();
      let preparedBash = await requestBashPreparation(longBash, { key: 'content:bash-smoke', revision: 1 });
      let bashMs = performance.now() - bashStarted;
      let expectedTokens = tokenizeBash(longBash);
      clearContentPrepCache();
      let disabledBash = await requestBashPreparation(longBash, { client: disabledClient });

      let longJSON = JSON.stringify({ items: Array.from({ length: 400 }, (_, index) => ({ index, label: `value-${index}` })) });
      let jsonStarted = performance.now();
      let preparedJSON = await requestToolOutputPreparation(longJSON, 'json', { key: 'content:json-smoke', revision: 1 });
      let jsonMs = performance.now() - jsonStarted;
      clearContentPrepCache();
      let disabledJSON = await requestToolOutputPreparation(longJSON, 'json', { client: disabledClient });
      disabledClient.terminate();
      resetContentPrepClient();

      return {
        expectedMatches: prepared.html === expected,
        fallbackMatches: fallback.html === expected,
        fallbackFlag: prepared.fallback === true || fallback.fallback === true,
        bashMatches: preparedBash.tokens.length === expectedTokens.length
          && preparedBash.tokens.every((token, index) => token.text === expectedTokens[index].text && token.className === expectedTokens[index].className),
        bashFallbackMatches: disabledBash.fallback === true
          && disabledBash.tokens.map((token) => token.text).join('') === longBash,
        jsonMatches: preparedJSON.text === formatToolOutputText(longJSON, 'json'),
        jsonFallbackMatches: disabledJSON.fallback === true
          && disabledJSON.text === formatToolOutputText(longJSON, 'json'),
        identityPreserved,
        heading,
        bodyNodeCount: first.querySelectorAll('strong, a').length,
        workerMs,
        mountMs,
        bashMs,
        jsonMs,
      };
    });

    assert.deepEqual(errors, []);
    assert.equal(result.expectedMatches, true, 'real content-prep worker HTML equals pure markdownToHTML');
    assert.equal(result.fallbackMatches, true, 'disabled worker falls back to main parser output');
    assert.equal(result.fallbackFlag, true);
    assert.equal(result.bashMatches, true, 'real content-prep worker bash tokens match main tokenizer');
    assert.equal(result.bashFallbackMatches, true, 'disabled worker bash path falls back to main tokenizer');
    assert.equal(result.jsonMatches, true, 'real content-prep worker JSON formatting matches main formatter');
    assert.equal(result.jsonFallbackMatches, true, 'disabled worker JSON path falls back to main formatter');
    assert.equal(result.identityPreserved, true, 'cached fragments clone into independent DOM nodes');
    assert.equal(result.heading, 'Section 0');
    assert.ok(result.bodyNodeCount >= 160);
    assert.ok(result.workerMs < 4000, `browser worker markdown preparation bounded (${result.workerMs.toFixed(1)}ms)`);
    assert.ok(result.mountMs < 4000, `long-markdown mount bounded (${result.mountMs.toFixed(1)}ms)`);
    assert.ok(result.bashMs < 4000, `browser bash tokenization bounded (${result.bashMs.toFixed(1)}ms)`);
    assert.ok(result.jsonMs < 4000, `browser JSON formatting bounded (${result.jsonMs.toFixed(1)}ms)`);
  } finally {
    await browser?.close();
    await server.close();
  }
});
