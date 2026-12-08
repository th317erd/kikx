'use strict';

// The Update message card (filter-system §1, redesigned by owner ruling
// 2026-12-06): the coordinator's progress and end-turn calls ("IMPORTANT"
// messages = AgentProgress + EndTurnToolFrame) render as a collapsed
// agent-supplied summary, an expandable body, and ONE control:
//
//   * a round-progress Dismiss exactly like the Question cards' — but
//     INSTANT (duration 0, no fuse, no long-press: owner rule 4). A press
//     marks the frame READ (rule 5): the message is NEVER removed — it only
//     leaves the Inbox view after its viewing deadline (rule 8, the feed's
//     business, not this card's);
//   * once frame.read_at is set the control becomes a GREEN CHECK and is
//     inert (rule 6) — visual proof the user already acknowledged it.
//
// The former Reply textarea and Acknowledged/Respond buttons are GONE
// (owner: "noisy, and will be rarely used" — the Reply Quick-Action remains
// the reply path). Expansion happens only via header click / Expand
// quick-action: the body is a <details> with no <summary>, so message clicks
// cannot open it.
//
// The intent reaches the app through handlers.onAction(detail) and always
// through the bubbling `kikx-update-action` event: { frameID, sessionID,
// intent: 'read' } — the app maps it to POST .../read (spec 21).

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
    this._dismiss = null;
    this._fired = false;
  }

  updateFrame(frame, appState = {}, options = {}) {
    this._frame = frame || null;
    this._appState = appState;
    this._handlers = options.handlers || null;
    this._fired = false;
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
    // message-body clicks must never expand the row (owner rule).
    this._details = document.createElement('details');
    this._details.className = 'kikx-update__details';

    this._body = document.createElement('p');
    this._body.className = 'kikx-update__body';
    this._details.append(this._body);

    // The SAME round control the Question cards wear (owner rule 4), minus
    // every hold/fuse attribute: duration 0 = the press fires immediately.
    this._dismiss = document.createElement('aeor-progress-button');
    this._dismiss.className = 'kikx-update__dismiss';
    this._dismiss.setAttribute('icon', 'close');
    this._dismiss.setAttribute('label', 'Dismiss');
    this._dismiss.setAttribute('title', 'Dismiss');
    this._dismiss.setAttribute('size', '1.75rem');
    this._dismiss.setAttribute('duration', '0');
    this._dismiss.addEventListener('confirm', () => this._onDismiss());

    header.append(this._dismiss);
    root.append(header, this._details);
    this.appendChild(root);
  }

  _onDismiss() {
    // Rule 6: already read = inert (the green check is display-only).
    // Rule 5: one press = mark read; never removes the message. The fired
    // latch makes a double event harmless without any in-flight machinery.
    if (this._fired || this._frame?.read_at)
      return;

    this._fired = true;
    let detail = {
      frameID: this._frame?.id || '',
      // Spec 12: acts on the frame's ORIGIN session — at scope=all there may
      // be no selected session at all.
      sessionID: this._frame?.sessionID || '',
      intent: 'read',
    };
    this._handlers?.onAction?.(detail);
    this.dispatchEvent(new CustomEvent('kikx-update-action', {
      detail, bubbles: true, composed: true,
    }));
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

    let full = typeof content.full === 'string' && content.full.trim() !== ''
      ? content.full
      : text;
    setText(this._body, full);

    // Rule 6: read swaps the control to the green check, label included.
    let read = Boolean(this._frame?.read_at);
    if (read) {
      this._dismiss.setAttribute('icon', 'check');
      this._dismiss.setAttribute('label', 'Acknowledged');
      this._dismiss.setAttribute('title', 'Acknowledged');
      this._dismiss.classList.add('kikx-update__dismiss--read');
    } else {
      this._dismiss.setAttribute('icon', 'close');
      this._dismiss.setAttribute('label', 'Dismiss');
      this._dismiss.setAttribute('title', 'Dismiss');
      this._dismiss.classList.remove('kikx-update__dismiss--read');
    }
  }
}

function setText(node, value) {
  if (node && node.textContent !== value)
    node.textContent = value;
}

if (typeof customElements !== 'undefined' && !customElements.get('kikx-update-frame'))
  customElements.define('kikx-update-frame', KikxUpdateFrame);
