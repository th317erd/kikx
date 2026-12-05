'use strict';

// The Update message card (filter-system §1): what a big update — the
// coordinator's progress and end-turn calls — looks like in the thread and
// the Inbox feed. Collapsed summary, expandable full body, a Question-style
// optional reply input, and ONE button: caption `Acknowled` (the owner's
// spelling), flipping to `Respond` the moment text is typed.
//
// Either intent reaches the app through `handlers.onAction(detail)` when one
// was injected, and always through the bubbling `kikx-update-action` event —
// the app layer maps BOTH intents to the acknowledge route (spec 21: both
// actions qualify) and Respond additionally runs the quoted-message feature.
// Rendering itself never acknowledges anything.

const SUMMARY_LIMIT = 240;

export class KikxUpdateFrame extends HTMLElement {
  constructor() {
    super();
    this._frame = null;
    this._appState = null;
    this._handlers = null;
    this._structureReady = false;
    this._expanded = false;
    this._summary = null;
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

    let toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'kikx-update__toggle';
    toggle.setAttribute('aria-expanded', 'false');
    toggle.textContent = 'Expand';
    toggle.addEventListener('click', () => {
      this._expanded = !this._expanded;
      this.setAttribute('data-expanded', this._expanded ? 'true' : 'false');
      toggle.setAttribute('aria-expanded', this._expanded ? 'true' : 'false');
      toggle.textContent = this._expanded ? 'Collapse' : 'Expand';
      this._render();
    });

    header.append(this._summary, toggle);

    this._body = document.createElement('p');
    this._body.className = 'kikx-update__body';

    this._input = document.createElement('textarea');
    this._input.className = 'kikx-update__input';
    this._input.placeholder = 'Reply (optional)…';
    this._input.addEventListener('input', () => this._renderCaption());

    this._button = document.createElement('button');
    this._button.type = 'button';
    this._button.className = 'kikx-update__button';
    this._button.textContent = 'Acknowled';
    this._button.addEventListener('click', () => {
      let text = normalizeTyped(this._input.value);
      let detail = {
        frameID: this._frame?.id || '',
        // Spec 12: actions act on the frame's ORIGIN session — at scope=all
        // there may be no selected session at all.
        sessionID: this._frame?.sessionID || '',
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

    root.append(header, this._body, this._input, this._button);
    this.appendChild(root);
    this.setAttribute('data-expanded', 'false');
  }

  _render() {
    let content = this._frame?.content && typeof this._frame.content === 'object'
      ? this._frame.content
      : {};
    let full = typeof content.full === 'string' && content.full.trim() !== ''
      ? content.full
      : String(content.text ?? '');

    let summary = String(content.text ?? full);
    if (summary.length > SUMMARY_LIMIT)
      summary = `${summary.slice(0, SUMMARY_LIMIT)}…`;
    setText(this._summary, summary);

    // Collapsed shows the summary only; expanding reveals the full body in
    // its own node (hidden until then).
    setText(this._body, this._expanded ? full : '');
    this._body.hidden = !this._expanded;
    this._renderCaption();
  }

  _renderCaption() {
    let text = normalizeTyped(this._input.value);
    let caption = text === '' ? 'Acknowled' : 'Respond';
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
