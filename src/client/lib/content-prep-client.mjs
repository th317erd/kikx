'use strict';

// P2-A thin adapter around WorkerClient for the content-prep worker. Small text
// stays synchronous on main; large markdown is prepared in the worker with
// latest-wins cancellation and a main-thread fallback when the worker is
// unavailable, disabled (`?workers=off`), errors, or times out.

import { createWorkerClient } from './worker-client.mjs';
import { markdownToHTML } from './markdown-parser.mjs';
import { tokenizeBash } from './bash-tokenizer.mjs';
import {
  CONTENT_PREP_BASH_TYPE,
  CONTENT_PREP_TOOL_OUTPUT_TYPE,
  formatToolOutputText,
} from './content-prep-service.mjs';

export const MARKDOWN_WORKER_MIN_CHARS = 400;
export const BASH_WORKER_MIN_CHARS = 512;
export const TOOL_OUTPUT_WORKER_MIN_CHARS = 4096;
export const CONTENT_PREP_CACHE_MAX_ENTRIES = 64;
export const CONTENT_PREP_CACHE_MAX_CHARS = 256 * 1024;

let sharedClient = null;
let testClientFactory = null;
const resultCache = new Map();
let resultCacheChars = 0;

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

export function shouldUseBashWorker(text, options = {}) {
  if (options.forceWorker === true)
    return true;
  if (options.disableWorker === true)
    return false;
  return String(text ?? '').length >= BASH_WORKER_MIN_CHARS;
}

export function shouldUseToolOutputWorker(content, options = {}) {
  if (options.forceWorker === true)
    return true;
  if (options.disableWorker === true)
    return false;
  return String(content ?? '').length >= TOOL_OUTPUT_WORKER_MIN_CHARS;
}

function cacheKey(type, payload) {
  if (type === CONTENT_PREP_BASH_TYPE)
    return `${type}:${payload.text}`;
  if (type === CONTENT_PREP_TOOL_OUTPUT_TYPE)
    return `${type}:${payload.format}:${payload.content}`;
  return '';
}

function cacheGet(type, payload) {
  let key = cacheKey(type, payload);
  if (!key)
    return null;
  let entry = resultCache.get(key);
  if (!entry)
    return null;
  // Refresh insertion order for LRU eviction.
  resultCache.delete(key);
  resultCache.set(key, entry);
  return entry.result;
}

function cacheSet(type, payload, result) {
  let key = cacheKey(type, payload);
  if (!key)
    return;
  let chars = type === CONTENT_PREP_BASH_TYPE ? payload.text.length : payload.content.length;
  if (chars > CONTENT_PREP_CACHE_MAX_CHARS)
    return;
  let existing = resultCache.get(key);
  if (existing) {
    resultCacheChars -= existing.chars;
    resultCache.delete(key);
  }
  while (
    resultCache.size >= CONTENT_PREP_CACHE_MAX_ENTRIES
    || resultCacheChars + chars > CONTENT_PREP_CACHE_MAX_CHARS
  ) {
    let oldest = resultCache.keys().next().value;
    if (oldest === undefined)
      break;
    let removed = resultCache.get(oldest);
    resultCache.delete(oldest);
    resultCacheChars -= removed.chars;
  }
  resultCache.set(key, { result, chars });
  resultCacheChars += chars;
}

export function clearContentPrepCache() {
  resultCache.clear();
  resultCacheChars = 0;
}

export function contentPrepCacheStats() {
  return { entries: resultCache.size, chars: resultCacheChars };
}

export function getCachedBashTokens(text) {
  let result = cacheGet(CONTENT_PREP_BASH_TYPE, { text: String(text ?? '') });
  return Array.isArray(result?.tokens) ? result.tokens : null;
}

export function getCachedToolOutputText(content, format = 'json') {
  let result = cacheGet(CONTENT_PREP_TOOL_OUTPUT_TYPE, {
    content: String(content ?? ''),
    format: String(format || 'json'),
  });
  return typeof result?.text === 'string' ? result.text : null;
}

function requestContentPrepResult(type, payload, options, fallbackPayload) {
  let cached = cacheGet(type, payload);
  if (cached)
    return Promise.resolve({ ...cached, cached: true, fallback: false });

  let client = options.client || getContentPrepClient();
  let fallback = (error) => ({
    ...fallbackPayload(payload),
    fallback: true,
    errorCode: error?.code || null,
  });

  if (!client || client.enabled === false)
    return Promise.resolve(fallback({ code: 'worker_disabled' }));

  return Promise.resolve(client.request(type, payload, {
    key: options.key,
    revision: options.revision,
    priority: Number.isFinite(options.priority) ? options.priority : 0,
    timeoutMs: options.timeoutMs,
    fallback,
  })).then((result) => {
    if (result && typeof result === 'object' && result.stale === true)
      return result;
    let normalized = {
      ...(result && typeof result === 'object' ? result : {}),
      fallback: result?.fallback === true,
      errorCode: result?.errorCode || null,
    };
    if (!normalized.fallback)
      cacheSet(type, payload, normalized);
    return normalized;
  }).catch((error) => {
    if (error?.code === 'stale' || error?.code === 'closed')
      return { stale: true, code: error.code };
    return fallback(error);
  });
}

export function requestBashPreparation(text, options = {}) {
  let payload = { text: String(text ?? '') };
  return requestContentPrepResult(CONTENT_PREP_BASH_TYPE, payload, options, (input) => ({
    tokens: tokenizeBash(input.text),
  })).then((result) => {
    if (result?.stale)
      return result;
    return {
      ...result,
      tokens: Array.isArray(result?.tokens) ? result.tokens : tokenizeBash(payload.text),
    };
  });
}

export function requestToolOutputPreparation(content, format = 'json', options = {}) {
  let payload = { content: String(content ?? ''), format: String(format || 'json') };
  return requestContentPrepResult(CONTENT_PREP_TOOL_OUTPUT_TYPE, payload, options, (input) => ({
    text: formatToolOutputText(input.content, input.format),
  })).then((result) => {
    if (result?.stale)
      return result;
    return {
      ...result,
      text: typeof result?.text === 'string'
        ? result.text
        : formatToolOutputText(payload.content, payload.format),
    };
  });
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
