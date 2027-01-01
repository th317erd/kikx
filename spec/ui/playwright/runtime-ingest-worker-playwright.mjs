'use strict';

// P1-B real-browser smoke: the runtime-ingest module worker owns the EventSource
// connection (main window EventSource count stays 0), coalesces a burst of frame
// updates into the latest payload, and updates main state via the facade; the
// main fallback path still connects through window.EventSource when workers are
// disabled/forced off.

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
const AEOR_DIR = process.env.AEOR_WEB_COMPONENTS_DIR
  || path.resolve(process.env.HOME || '/home/wyatt', 'Projects/aeor-web-components');
const CONTENT_TYPES = new Map([
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
]);

function startStaticServer(root) {
  let sseConnections = new Set();
  let server = http.createServer(async (request, response) => {
    let pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);

    if (pathname === '/api/v1/events') {
      sseConnections.add(response);
      response.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      response.write('event: connected\ndata: {"type":"connected"}\n\n');
      response.write('event: tokens.updated\ndata: {"type":"tokens.updated","tokenUsage":{},"totalTokensUsed":77}\n\n');
      for (let index = 0; index < 40; index += 1) {
        response.write(`event: frame.updated\ndata: ${JSON.stringify({
          type: 'frame.updated',
          sessionID: 's1',
          frame: { id: 'f1', type: 'UserMessage', content: { text: `latest ${index}` } },
        })}\n\n`);
      }
      request.on('close', () => sseConnections.delete(response));
      return;
    }

    if (pathname === '/' || pathname === '/__runtime-smoke.html') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<!doctype html><meta charset="utf-8"><title>runtime worker smoke</title>');
      return;
    }

    let target = path.resolve(root, '.' + pathname);
    if (pathname.startsWith('/vendor/aeor-web-components/')) {
      let rel = pathname.slice('/vendor/aeor-web-components/'.length);
      target = path.resolve(AEOR_DIR, rel);
      if (!target.startsWith(path.resolve(AEOR_DIR))) {
        response.writeHead(403).end('forbidden');
        return;
      }
    } else if (!target.startsWith(path.resolve(root))) {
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
          for (let connection of sseConnections)
            connection.end?.();
          server.closeAllConnections?.();
          server.close(() => done());
        }),
      });
    });
  });
}

test('runtime-ingest worker owns EventSource, coalesces frames, and main fallback connects locally', async (t) => {
  if (!findChromeExecutable()) {
    t.skip('runtime-ingest browser smoke requires Chrome; findChromeExecutable() found none');
    return;
  }
  assert.ok(fs.existsSync(path.join(ROOT, 'src/client/workers/runtime-ingest-worker.mjs')));

  let server = await startStaticServer(ROOT);
  let browser;
  try {
    browser = await chromium.launch({ executablePath: findChromeExecutable(), headless: true });
    let page = await browser.newPage();
    let errors = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    await page.goto(`${server.origin}/__runtime-smoke.html`, { waitUntil: 'load' });

    let result = await page.evaluate(async () => {
      let { connectRuntimeEventsViaWorker, disconnectRuntimeIngestWorker } =
        await import('/src/client/components/runtime-ingest-client.mjs');
      let { connectRuntimeEvents, disconnectRuntimeEvents, onRuntimeEventsOpen } =
        await import('/src/client/components/runtime-events-connection.mjs');
      let { createSessionStateSnapshot } =
        await import('/src/client/state/session-state-utils.mjs');
      let { defaultFrameWindowFilters } =
        await import('/src/shared/frame-window-filters.mjs');

      function makeApp() {
        let state = createSessionStateSnapshot({
          sessionIDs: [ 's1' ],
          sessionDetailsByID: { s1: { id: 's1', title: 'One' } },
          framesBySessionID: { s1: [] },
          sessionPagingByID: {},
        });
        state.selectedSessionID = 's1';
        state.frameFilters = defaultFrameWindowFilters();
        state.sessionSearch = '';
        state.navigationStack = [ { sessionID: 's1', collapsed: false } ];
        let app = {
          isConnected: true,
          _state: state,
          _eventSource: null,
          _runtimeEventsDispatch: () => {},
          _onRuntimeEventsOpen: () => {},
          _onRuntimeEventsError: () => {},
          _onRuntimeEventsReconnect: () => {},
          _requestRender() {},
          _schedulePreviewRefresh() {},
          _syncFrameThread() {},
          _syncSessionShell() { return true; },
          _syncQuestionShell() { return true; },
          _loadQuestions: () => Promise.resolve(),
          _loadSessions: () => Promise.resolve(),
          _loadFrames: () => Promise.resolve(),
        };
        return app;
      }

      let NativeEventSource = window.EventSource;
      let mainConnections = 0;
      window.EventSource = function CountingEventSource(...args) {
        mainConnections += 1;
        return new NativeEventSource(...args);
      };
      window.EventSource.CONNECTING = 0;
      window.EventSource.OPEN = 1;
      window.EventSource.CLOSED = 2;

      let app = makeApp();
      let workerConnected = connectRuntimeEventsViaWorker(app);
      let deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        let frames = app._state.framesBySessionID?.s1 || [];
        if (app._state.connectionStatus === 'Connected'
          && app._state.totalTokensUsed === 77
          && frames.length > 0
          && frames[0]?.content?.text === 'latest 39')
          break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      let frames = app._state.framesBySessionID?.s1 || [];
      let workerResult = {
        connected: workerConnected,
        mainConnections,
        status: app._state.connectionStatus,
        tokens: app._state.totalTokensUsed,
        frameCount: frames.length,
        frameText: frames[0]?.content?.text || '',
        frameList: app._state.framesBySessionID?.s1?.length || 0,
        hasMainEventSource: Boolean(app._eventSource),
      };
      disconnectRuntimeIngestWorker(app);

      let fallbackApp = makeApp();
      fallbackApp._runtimeEventsForceMain = true;
      fallbackApp._onRuntimeEventsOpen = () => onRuntimeEventsOpen(fallbackApp);
      let workerRefused = !connectRuntimeEventsViaWorker(fallbackApp);
      connectRuntimeEvents(fallbackApp);
      let fallbackDeadline = Date.now() + 5000;
      while (Date.now() < fallbackDeadline) {
        if (fallbackApp._state.connectionStatus === 'Connected')
          break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      let fallbackResult = {
        workerRefused,
        mainConnections,
        status: fallbackApp._state.connectionStatus,
        hasMainEventSource: Boolean(fallbackApp._eventSource),
      };
      disconnectRuntimeEvents(fallbackApp);
      window.EventSource = NativeEventSource;

      return { workerResult, fallbackResult };
    });

    assert.deepEqual(errors, []);
    assert.equal(result.workerResult.connected, true);
    assert.equal(result.workerResult.mainConnections, 0, 'main window never constructed an EventSource');
    assert.equal(result.workerResult.status, 'Connected');
    assert.equal(result.workerResult.tokens, 77);
    assert.equal(result.workerResult.frameCount, 1, '40 frame updates coalesced to one frame');
    assert.equal(result.workerResult.frameText, 'latest 39');
    assert.equal(result.workerResult.hasMainEventSource, false);

    assert.equal(result.fallbackResult.workerRefused, true);
    assert.equal(result.fallbackResult.mainConnections, 1, 'forced-main fallback uses window EventSource');
    assert.equal(result.fallbackResult.status, 'Connected');
    assert.equal(result.fallbackResult.hasMainEventSource, true);
  } finally {
    await browser?.close();
    await server.close();
  }
});
