'use strict';

import { upsertFrame, upsertSession } from '../state/kikx-state.mjs';
import { READ_VIEW_DEADLINE_MS } from '../../shared/frame-feed-core.mjs';
import { shouldSubmitComposerKey } from './composer-keyboard.mjs';
import { handleEmojiPickerKeydown, updateEmojiPickerFromComposer } from './composer-emoji.mjs';
import { ensureAutoScrollAfterSend } from './kikx-frame-scroll-lock.mjs';
import {
  cancelComposerDraftSave,
  clearComposerDraftWithServer,
  createDraftID,
  getComposerDraftController,
  markComposerDraftSent,
  replaceComposerText,
  syncComposerDraft,
} from './composer-drafts.mjs';

export function onComposerValueChange(app, event) {
  let detail = event?.detail || {};
  if (app._suppressComposerValueChange === true)
    return;

  let previous = typeof detail.previous === 'string' ? detail.previous : '';
  let value = typeof detail.value === 'string' ? detail.value : '';

  // A programmatic assignment is about to overwrite the field. Preserve the
  // text that existed before that assignment; this is the last line of defense
  // when a render/reset path does not emit a native input event.
  if (detail.source === 'property') {
    if (previous.trim() !== '' && previous !== value && app._state.draft !== previous) {
      app._state.draft = previous;
      syncComposerDraft(app, previous);
    }
    return;
  }

  // Native input normally reaches syncDraft; route through the same controller
  // if another mechanism updated the field first.
  if (detail.source === 'input' && value !== app._state.draft) {
    app._state.draft = value;
    syncComposerDraft(app, value);
  }
}

export function syncDraft(app, event) {
  app._state.draft = event.target.value;
  // Do not run frame-list reconciliation/layout under a keystroke. The SSE
  // queue is flushed after this short idle window instead of mid-character.
  app._composerTypingUntil = Date.now() + 300;
  syncComposerDraft(app, app._state.draft);
  // The `:` typeahead rides this same input event, which already has the
  // caret, so the picker cannot drift from the value the draft recorded.
  updateEmojiPickerFromComposer(app, event);
}

export async function onSubmit(app, event) {
  event.preventDefault();
  let submittedDraft = app._state.draft;
  let draft = submittedDraft.trim();
  if (!draft) {
    app._state.status = 'Write a message before sending';
    app._state.statusKind = 'error';
    return;
  }

  if (!app._state.selectedSessionID) {
    app._state.status = 'Create a session before sending';
    app._state.statusKind = 'error';
    return;
  }

  app._state.status = 'Committing message...';
  app._state.statusKind = 'pending';
  let sessionID = app._state.selectedSessionID;
  let controller = getComposerDraftController(app, sessionID);
  let submittedDraftID = controller?.draftID || null;
  // The client id makes a send idempotent. If the response is lost (proxy HTML
  // timeout, SSE reconnect, non-JSON gateway error) the server may already have
  // committed the message; retrying with the SAME clientMessageID returns the
  // existing frame instead of duplicating it or resurrecting the sent text in
  // the composer (owner bug 2026-12-23: sent drafts reappeared while idle).
  let clientMessageID = controller?.pendingClientMessageID && controller?.pendingClientMessageText === submittedDraft
    ? controller.pendingClientMessageID
    : createDraftID();
  if (controller) {
    controller.pendingClientMessageID = clientMessageID;
    controller.pendingClientMessageText = submittedDraft;
  }
  // The draft is being replaced by a committed message. Cancel its debounce and
  // delete it in the background; waiting for the draft round-trip before the
  // POST made a send feel like it took seconds. `clearComposerDraftWithServer`
  // updates controller state synchronously, so a new draft typed after send is
  // safe from the old delete completing later.
  cancelComposerDraftSave(app, sessionID);
  let draftCleanup = clearComposerDraftWithServer(app, sessionID);
  clearComposerDraft(app);

  let url = `/api/v1/sessions/${encodeURIComponent(sessionID)}/messages`;
  let payload = {
    text: draft,
    authorDisplayName: app._state.account?.name || null,
    ...(submittedDraftID ? { draftID: submittedDraftID } : {}),
    clientMessageID,
  };
  let result;
  try {
    result = await app._postJSON(url, payload);
  } catch (firstError) {
    // Only a transient/ambiguous failure is retried. A definitive 4xx answer
    // was not committed and must go straight to restoration.
    if (!shouldRetryMessageSend(firstError)) {
      restoreFailedSend(app, submittedDraft, firstError);
      return;
    }
    app._state.status = 'Reconnecting to confirm message...';
    app._state.statusKind = 'pending';
    try {
      result = await app._postJSON(url, { ...payload, retry: true });
    } catch (secondError) {
      restoreFailedSend(app, submittedDraft, secondError);
      return;
    }
  }

  try {
    // Delivery is the terminal state for this draft. Record it before rendering
    // so a reload cannot rehydrate the acknowledged text from localStorage or a
    // late/resurrected server draft row.
    if (controller) {
      controller.pendingClientMessageID = null;
      controller.pendingClientMessageText = '';
    }
    markComposerDraftSent(sessionID, { draftID: submittedDraftID, text: submittedDraft });
    upsertSession(result.data.session, app._state);
    // Do not wait for the reload window or the SSE echo to discover our own
    // message. Put it into state now so the render can include it immediately.
    if (result.data.frame?.id)
      upsertFrame(sessionID, result.data.frame, app._state);
    ensureAutoScrollAfterSend(app);
    app._forceScrollToBottomAfterRender = false;
    app._focusComposerAfterRender = false;
    app._state.status = 'Message committed';
    app._state.statusKind = 'ready';

    // The durable frame is already in state. Update the keyed thread in place;
    // a full shell render would detach the composer and remount the scrollview,
    // showing a loading page and losing the just-sent message for a moment.
    if (typeof app._syncFrameThread === 'function')
      app._syncFrameThread(sessionID, { force: true, followLatest: true });
    else
      app._render();
    if (result.data.frame?.id)
      app.querySelector?.('kikx-chat-view')?.appendLiveFrame?.(result.data.frame);
    app._scrollFramesToBottom?.();
    queueMicrotask(() => app.querySelector?.('textarea[name="message"]')?.focus?.());

    // Draft cleanup continues in the background. Do not refetch the frame
    // window after a send: the durable frame is already in state and a second
    // render would replace the list after the immediate tail placement, briefly
    // resetting scrollTop to zero. SSE delivers any later frames.
    Promise.resolve(draftCleanup).catch(() => null);
  } catch (error) {
    // The message is delivered; a UI/update failure after the acknowledged POST
    // must not put the sent text back into the composer.
    app._state.status = error.message;
    app._state.statusKind = 'error';
  }
}

function shouldRetryMessageSend(error) {
  if (!error)
    return true;
  if (error.nonJSON === true)
    return true;
  let status = Number(error.status);
  if (!Number.isFinite(status) || status === 0)
    return true;
  return status >= 500 || status === 408 || status === 429;
}

function restoreFailedSend(app, submittedDraft, error) {
  restoreComposerDraftOnFailure(app, submittedDraft);
  app._state.status = error?.message || String(error || 'Send failed');
  app._state.statusKind = 'error';
  app._render();
}

export function onComposerKeydown(app, event) {
  // While the emoji picker is open it owns Enter/Arrow/Escape: otherwise
  // typing `:sm` and pressing Enter would send the literal text `:sm`.
  if (handleEmojiPickerKeydown(app, event))
    return;

  if (!shouldSubmitComposerKey(event))
    return;

  event.preventDefault();
  event.target?.form?.requestSubmit();
}

export function clearComposerDraft(app) {
  app._state.draft = '';
  let composer = app.querySelector('textarea[name="message"]');
  if (!composer)
    return;

  app._suppressComposerValueChange = true;
  try {
    composer.value = '';
    composer.setSelectionRange?.(0, 0);
  } catch (_error) {} finally {
    app._suppressComposerValueChange = false;
  }
}

export function restoreComposerDraftOnFailure(app, submittedDraft) {
  if (app._state.draft)
    return;

  app._state.draft = submittedDraft;
  syncComposerDraft(app, submittedDraft);
  let composer = app.querySelector('textarea[name="message"]');
  if (composer && composer.value === '')
    composer.value = submittedDraft;
}

export function quoteFrameIntoComposer(app, detail = {}) {
  let frameID = typeof detail.frameID === 'string' ? detail.frameID.trim() : '';
  if (!frameID)
    return Promise.resolve(false);

  // Serialize quote operations. A second click can arrive while the first
  // draft edit is in flight; each queued task re-reads the caret so every
  // quote lands at the cursor of the text as it exists at that moment.
  let previous = app._quoteFrameQueue || Promise.resolve(true);
  app._quoteFrameQueue = previous
    .catch(() => false)
    .then(() => insertQuoteBlock(app, frameID, detail.text, detail.sessionID));
  return app._quoteFrameQueue;
}

// S8b-4: the app-layer mapping of the Update card's `kikx-update-action`
// (filter-system §1 + spec 12). BOTH intents acknowledge the frame's ORIGIN
// session as READ (owner redesign 2026-12-06: the Update card's single
// instant Dismiss marks the frame read — rule 5, never removes the message).
// The quote/respond path is gone with the buttons; the Reply Quick-Action
// owns replying. A failed stamp is best-effort: there is nothing else to eat.
export async function applyUpdateAction(app, detail = {}, options = {}) {
  let frameID = typeof detail.frameID === 'string' ? detail.frameID.trim() : '';
  let originSessionID = typeof detail.sessionID === 'string' ? detail.sessionID.trim() : '';
  let sessionID = originSessionID || app?._state?.selectedSessionID || '';
  if (!frameID || !sessionID)
    return false;

  let url = `/api/v1/sessions/${encodeURIComponent(sessionID)}/frames/${encodeURIComponent(frameID)}/read`;
  let stamped = false;
  try {
    await app._postJSON?.(url, {});
    stamped = true;
  } catch (_error) {
    // Best-effort: a failed stamp must not eat the person's reply.
  }

  // Owner rule 7 (Slice C): the filtered view refreshes ONLY when the viewing
  // deadline runs out — never a synchronous refetch at click time — and each
  // frame owns exactly one armed timer (re-armed, never piled up). A failed
  // stamp schedules nothing.
  if (stamped)
    scheduleReadDeadlineRefresh(app, frameID, options);

  return true;
}

/**
 * Arm (or re-arm) the single viewing-deadline refresh for a frame.
 * `readDeadlineMs` is injectable for specs; production uses the shared
 * READ_VIEW_DEADLINE_MS. The deadline action = `app._refreshInboxFeed(frameID)`
 * (optional seam) plus a bubbling `kikx-read-deadline` event for surfaces that
 * bind their own refresh.
 */
export function scheduleReadDeadlineRefresh(app, frameID, options = {}) {
  if (!app || typeof frameID !== 'string' || frameID === '')
    return null;

  const deadlineMs = Number.isFinite(options.readDeadlineMs) && options.readDeadlineMs >= 0
    ? options.readDeadlineMs
    : READ_VIEW_DEADLINE_MS;

  const timers = app._readDeadlineTimers instanceof Map
    ? app._readDeadlineTimers
    : (app._readDeadlineTimers = new Map());

  const prior = timers.get(frameID);
  if (prior != null)
    clearTimeout(prior);

  const timer = setTimeout(() => {
    timers.delete(frameID);
    try {
      app._refreshInboxFeed?.(frameID);
    } catch { /* the deadline refresh is best-effort, like the stamp itself */ }
    try {
      app.dispatchEvent?.(new CustomEvent('kikx-read-deadline', {
        detail: { frameID }, bubbles: true, composed: true,
      }));
    } catch { /* some app stubs dispatch no events */ }
  }, deadlineMs);

  timers.set(frameID, timer);
  return timer;
}

async function insertQuoteBlock(app, frameID, frameText, sessionID) {
  // Spec 12 origin routing: the frame's own session wins over the
  // selected one (which may not exist at scope=all).
  let target = sessionID || app?._state?.selectedSessionID;
  if (!target)
    return false;

  // Owner ruling 2026-12-06: when the ORIGIN session is known it rides the
  // marker — the bot can fetch and review the quoted frame in its own
  // session. Legacy callers without a session keep the old marker.
  let marker = sessionID
    ? `User is asking about and referring to frame id[${frameID}] in session id[${sessionID}]:`
    : `User is asking about and referring to frame id[${frameID}]:`;
  let composer = app.querySelector?.('textarea[name="message"]');
  let current = typeof app._state.draft === 'string' ? app._state.draft : '';
  if (composer && typeof composer.value === 'string')
    current = composer.value;

  let insertAt = current.length;
  if (composer && Number.isInteger(composer.selectionStart))
    insertAt = Math.min(Math.max(composer.selectionStart, 0), current.length);

  let quotedText = typeof frameText === 'string' ? frameText.trim() : '';
  let block = quotedText ? `${marker}\n${quotedText}` : marker;
  let prefix = insertAt > 0 && !current.slice(0, insertAt).endsWith('\n') ? '\n' : '';
  let insertion = `${prefix}${block}\n\n`;
  let next = current.slice(0, insertAt) + insertion + current.slice(insertAt);
  // A quote is an immediate user edit, not a server transaction. Do not wait
  // for a previous draft save to settle (or fail); the local controller already
  // holds the current text, and the new draft is queued after the edit.
  let replaced = await replaceComposerText(app, next, { flush: false, sessionID: target });
  if (replaced) {
    composer = app.querySelector?.('textarea[name="message"]');
    composer?.focus?.();
    let caret = insertAt + insertion.length;
    try {
      composer?.setSelectionRange?.(caret, caret);
    } catch (_error) {}
  }
  return replaced;
}
