'use strict';

// P1-A real-browser smoke/fallback test: a real module Worker constructed with
// the repo's worker-client + noop echo worker round-trips a versioned envelope,
// and the same client falls back to main when the Worker is unavailable or
// disabled by ?workers=off. No live app server needed: a tiny static server
// serves the repo files directly.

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
    if (pathname === '/' || pathname === '/__worker-smoke.html') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><meta charset="utf-8"><title>worker smoke</title>');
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

test('worker-client round-trips a real module Worker and falls back when unavailable', async (t) => {
  if (!findChromeExecutable()) {
    t.skip('worker smoke requires Chrome; findChromeExecutable() found none');
    return;
  }
  assert.ok(fs.existsSync(path.join(ROOT, 'src/client/lib/worker-client.mjs')));
  assert.ok(fs.existsSync(path.join(ROOT, 'src/client/workers/noop-worker.mjs')));

  let server = await startStaticServer(ROOT);
  let browser;
  try {
    browser = await chromium.launch({ executablePath: findChromeExecutable(), headless: true });
    let page = await browser.newPage();
    let pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(String(error)));
    await page.goto(`${server.origin}/__worker-smoke.html`, { waitUntil: 'load' });

    let result = await page.evaluate(async () => {
      let { createWorkerClient, isWorkerSupported, workersEnabledByQuery } =
        await import('/src/client/lib/worker-client.mjs');
      let workerURL = new URL('/src/client/workers/noop-worker.mjs', location.href).href;
      let spawned = 0;
      let client = createWorkerClient({
        workerURL,
        search: '',
        createWorker: () => {
          spawned += 1;
          return new Worker(workerURL, { type: 'module' });
        },
        fallback: (error) => ({ fallback: error.code }),
      });
      let echoed = await client.request('echo', { value: 42 }, { key: 'smoke', revision: 1 });
      let stats = client.stats();
      client.terminate();

      let disabledSpawned = 0;
      let disabled = createWorkerClient({
        createWorker: () => {
          disabledSpawned += 1;
          return new Worker(workerURL, { type: 'module' });
        },
        search: '?workers=off',
        fallback: (error) => ({ fallback: error.code }),
      });
      let disabledResult = await disabled.request('echo', { value: 1 });
      disabled.terminate();

      let unavailable = createWorkerClient({
        scope: { Worker: undefined },
        search: '',
        fallback: (error) => ({ fallback: error.code }),
      });
      let unavailableResult = await unavailable.request('echo', { value: 2 });
      unavailable.terminate();

      return {
        workerSupported: isWorkerSupported(),
        offFlagDisables: workersEnabledByQuery('?workers=off') === false,
        spawned,
        disabledSpawned,
        echoed,
        stats,
        disabledResult,
        unavailableResult,
      };
    });

    assert.deepEqual(pageErrors, []);
    assert.equal(result.workerSupported, true);
    assert.equal(result.offFlagDisables, true);
    assert.deepEqual(result.echoed, { value: 42 }, 'real module Worker echoes the envelope payload');
    assert.equal(result.spawned, 1);
    assert.equal(result.stats.completed, 1);
    assert.deepEqual(result.disabledResult, { fallback: 'worker_disabled' });
    assert.equal(result.disabledSpawned, 0, '?workers=off never constructs a Worker');
    assert.deepEqual(result.unavailableResult, { fallback: 'worker_unavailable' });
  } finally {
    await browser?.close();
    await server.close();
  }
});
