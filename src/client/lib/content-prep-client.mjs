'use strict';

// P2-A thin adapter around WorkerClient for the content-prep worker. Small text
// stays synchronous on main; large markdown is prepared in the worker with
// latest-wins cancellation and a main-thread fallback when the worker is
// unavailable, disabled (`?workers=off`), errors, or times out.

import { createWorkerClient } from './worker-client.mjs';
import { markdownToHTML } from './markdown-parser.mjs';

export const MARKDOWN_WORKER_MIN_CHARS = 400;

let sharedClient = null;
let testClientFactory = null;

function workerURL() {
  return new URL('../workers/content-prep-worker.mjs', import.meta.url).href;
}

function createDefaultClient() {
  return createWorkerClient({
    workerURL: workerURL(),
    search: globalThis.location?.search || '',
    timeoutMs: 2000,
  });
}

export function getContentPrepClient() {
  if (sharedClient)
    return sharedClient;
  sharedClient = testClientFactory ? testClientFactory() : createDefaultClient();
  return sharedClient;
}

export function resetContentPrepClient() {
  try {
    sharedClient?.terminate?.();
  } catch {}
  sharedClient = null;
}

export function setContentPrepClientFactory(factory = null) {
  resetContentPrepClient();
  testClientFactory = typeof factory === 'function' ? factory : null;
}

export function isContentPrepWorkerAvailable() {
  if (!testClientFactory && typeof globalThis.Worker !== 'function')
    return false;
  try {
    return getContentPrepClient().enabled === true;
  } catch {
    return false;
  }
}

export function shouldUseMarkdownWorker(text, options = {}) {
  if (options.forceWorker === true)
    return true;
  if (options.disableWorker === true)
    return false;
  return String(text ?? '').length >= MARKDOWN_WORKER_MIN_CHARS;
}

function markdownFallback(input, error) {
  return {
    html: markdownToHTML(input),
    mode: 'rendered',
    fallback: true,
    errorCode: error?.code || null,
  };
}

export function requestMarkdownPreparation(text, options = {}) {
  let input = String(text ?? '');
  let client = options.client || getContentPrepClient();

  if (!client || client.enabled === false)
    return Promise.resolve(markdownFallback(input, { code: 'worker_disabled' }));

  return Promise.resolve(client.request('content.markdown', {
    text: input,
    mode: options.rawMode ? 'raw' : 'rendered',
  }, {
    key: options.key,
    revision: options.revision,
    priority: Number.isFinite(options.priority) ? options.priority : 0,
    timeoutMs: options.timeoutMs,
    fallback: (error) => markdownFallback(input, error),
  })).then((result) => {
    if (result && typeof result === 'object' && 'html' in result) {
      return {
        html: result.html,
        mode: result.mode || (options.rawMode ? 'raw' : 'rendered'),
        fallback: result.fallback === true,
        errorCode: result.errorCode || null,
      };
    }
    return {
      html: markdownToHTML(input),
      mode: 'rendered',
      fallback: true,
      errorCode: 'invalid_response',
    };
  }).catch((error) => {
    if (error?.code === 'stale' || error?.code === 'closed')
      return { stale: true, code: error.code };
    return markdownFallback(input, error);
  });
}
