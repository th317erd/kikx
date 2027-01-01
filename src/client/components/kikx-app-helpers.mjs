'use strict';

export { parseRuntimeEvent, parseRuntimeEventResult } from '../lib/runtime-event-pipeline.mjs';

export async function readResponse(response) {
  let text = '';
  try {
    text = await response.text();
  } catch (_error) {
    text = '';
  }

  let body = null;
  if (text.trim() !== '') {
    try {
      body = JSON.parse(text);
    } catch (_error) {
      let preview = text.trim().slice(0, 160).replace(/\s+/g, ' ');
      let parseError = new Error(`HTTP ${response.status}: unexpected non-JSON response${preview ? ` (${preview})` : ''}`);
      parseError.status = response.status;
      parseError.nonJSON = true;
      throw parseError;
    }
  }

  if (!response.ok) {
    let error = new Error(body?.error?.message || `HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }

  return body;
}

// Escape a value for use inside an attribute selector (agent IDs are UUIDs, but
// stay safe if that ever changes).
export function cssEscape(value) {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
    return CSS.escape(String(value));

  return String(value).replace(/["\\]/g, '\\$&');
}

export function hasSessionDeepLink(search = globalThis.location?.search || '') {
  let params = new URLSearchParams(search);
  return Boolean(params.get('session')) || params.get('view') === 'thread';
}

export function formatTokenUsageTotal(value) {
  let total = Number(value);
  if (!Number.isFinite(total) || total < 0)
    total = 0;

  // The word "Tokens" is gone (owner change, 2026-11-05): the status bar
  // shows the tokens SVG icon beside this number on both desktop and mobile.
  return Math.trunc(total).toLocaleString('en-US');
}

// Deterministic-scheduler seam for specs. When installed, `scheduleAnimationFrame`
// routes to the supplied function instead of rAF/setTimeout, so a spec can drive
// deferred paint/reconcile work explicitly at a chosen point rather than racing
// real timers. Passing anything that is not a function restores production
// behavior; production never installs one.
let animationFrameScheduler = null;

export function setAnimationFrameScheduler(scheduler) {
  animationFrameScheduler = typeof scheduler === 'function' ? scheduler : null;
}

// W8: requestAnimationFrame is paused while the tab is hidden, so scheduling a
// drain exclusively on a rAF is exactly how the client's pending-event queue grew
// without bound in a background tab. When the document is hidden we use the timer
// path instead (still throttled by the browser, but it runs); a visible document
// keeps the cheaper rAF. Environments with no `visibilityState` (plain Node) are
// unchanged.
export function scheduleAnimationFrame(callback) {
  if (animationFrameScheduler)
    return animationFrameScheduler(callback);

  let visibilityState = globalThis.document?.visibilityState;
  if (visibilityState && visibilityState !== 'visible')
    return setTimeout(callback, 0);

  if (typeof requestAnimationFrame === 'function')
    return requestAnimationFrame(callback);

  return setTimeout(callback, 0);
}
