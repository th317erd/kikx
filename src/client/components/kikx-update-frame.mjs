'use strict';

import { entireMessageTextForFrame } from './kikx-frame-quick-actions.mjs';

// The Update message card (filter-system §1): what a big update — the
// coordinator's progress and end-turn calls — looks like in the thread and
// the Inbox feed.
//
// Owner rulings (2026-12-06), all signed into this shape:
//   * the collapsed line is the agent's OWN compressed `summary`, verbatim —
//     a mid-sentence cut-off with an ellipsis is a defect, not a summary.
//     Frames without one show their whole text;
//   * NO inline expand button — expansion happens only through the frame
//     header click or the Expand quick-action, both of which drive native
//     <details> disclosures generically (this body is one of them, closed by
//     default and with no <summary>, so a message click cannot open it);
//   * one button: `Acknowled` (the owner's spelling), flipping to `Respond`
//     the moment non-empty text is typed;
//   * styling belongs to the stylesheet (questions-answers.css), following
//     the same tokens as the other buttons.
//
// Either intent reaches the app through `handlers.onAction(detail)` when one
// was injected, and always through the bubbling `kikx-update-action` event —
// the app layer maps BOTH intents to the acknowledge route (spec 21: both
// actions qualify) and Respond additionally runs the quoted-message feature.
// Rendering itself never acknowledges anything.

export class KikxUpdateFrame extends HTMLElement {
  constructor() {
    super();
    this._frame = null;
    this._appState = null;
    this._handlers = null;
    this._structureReady = false;
    this._summary = null;
    this._details = null;
    this._body = null;
    this._input = null;
    this._button = null;
  }

  updateFrame(frame, appState = {}, options = {}) {
    this._frame = frame || null;
    this._appState = appState;
    this._handlers = options.handlers || null;
    this._ensureStructure();
    this._render();
  }

  _ensureStructure() {
    if (this._structureReady)
      return;
    this._structureReady = true;

    let root = document.createElement('div');
    root.className = 'kikx-update';

    let header = document.createElement('div');
    header.className = 'kikx-update__header';

    this._summary = document.createElement('span');
    this._summary.className = 'kikx-update__summary';
    header.append(this._summary);

    // No <summary> inside: a native details would flip on its own click, and
    // the owner forbids message-body clicks expanding the row. Only the frame
    // header and the Expand quick-action open this.
    this._details = document.createElement('details');
    this._details.className = 'kikx-update__details';

    this._body = document.createElement('p');
    this._body.className = 'kikx-update__body';
    this._details.append(this._body);

    this._input = document.createElement('textarea');
    // Shared control recipe (questions-answers.css): the SAME classes the
    // Question card's input/button wear — owner 2026-12-06: the Update card's
    // controls must not look strange next to the message above them, so they
    // are built from the identical rules, not a parallel recipe.
    this._input.className = 'kikx-update__input kikx-question-card__input';
    this._input.placeholder = 'Reply (optional)…';
    this._input.addEventListener('input', () => this._renderCaption());

    this._button = document.createElement('button');
    this._button.type = 'button';
    this._button.className = 'kikx-update__button kikx-question-card__submit';
    this._button.textContent = 'Acknowledged';
    this._button.addEventListener('click', () => {
      let text = normalizeTyped(this._input.value);
      let detail = {
        frameID: this._frame?.id || '',
        // Spec 12: actions act on the frame's ORIGIN session — at scope=all
        // there may be no selected session at all.
        sessionID: this._frame?.sessionID || '',
        // Owner ruling 2026-12-06: Respond's quote carries the ENTIRE original
        // message (the bot fetches it via frame + session ids).
        quoteBody: entireMessageTextForFrame(this._frame),
        intent: text === '' ? 'acknowledge' : 'respond',
        text,
      };
      // Both intents acknowledge (spec 21) — the app maps them; Respond then
      // also runs the quoted-message feature. This press is an ACTION, never
      // a render side effect.
      this._handlers?.onAction?.(detail);
      this.dispatchEvent(new CustomEvent('kikx-update-action', {
        detail, bubbles: true, composed: true,
      }));
    });

    root.append(header, this._details, this._input, this._button);
    this.appendChild(root);
  }

  _render() {
    let content = this._frame?.content && typeof this._frame.content === 'object'
      ? this._frame.content
      : {};
    let text = String(content.text ?? '');

    // Verbatim agent summary (trimmed of padding only) — never fabricated,
    // never cut mid-sentence. No summary ⇒ the whole text, whole.
    let agentSummary = typeof content.summary === 'string' && content.summary.trim() !== ''
      ? content.summary.trim()
      : text;
    setText(this._summary, agentSummary);

    // The full body: an explicit `full` wins when present (end-turn carries
    // summary + details-in-text), otherwise the text itself.
    let full = typeof content.full === 'string' && content.full.trim() !== ''
      ? content.full
      : text;
    setText(this._body, full);

    this._renderCaption();
  }

  _renderCaption() {
    let text = normalizeTyped(this._input.value);
    let caption = text === '' ? 'Acknowledged' : 'Respond';
    if (this._button.textContent !== caption)
      this._button.textContent = caption;
  }
}

function normalizeTyped(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function setText(node, value) {
  if (node && node.textContent !== value)
    node.textContent = value;
}

if (typeof customElements !== 'undefined' && !customElements.get('kikx-update-frame'))
  customElements.define('kikx-update-frame', KikxUpdateFrame);
