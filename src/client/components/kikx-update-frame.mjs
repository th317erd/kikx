'use strict';

import { MessageFrameElement } from './message-frame-element.mjs';
import { createDetailsMarker } from './expandable-frame-element.mjs';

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

export class KikxUpdateFrame extends MessageFrameElement {
  constructor() {
    super();
    this._frame = null;
    this._appState = null;
    this._handlers = null;
    this._structureReady = false;
    this._summary = null;
    this._details = null;
    this._detailsMarker = null;
    this._body = null;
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

    this._details = document.createElement('details');
    this._details.className = 'kikx-update__details';

    // Owner ruling 2026-12-10: ANY expandable frame must always carry a visible
    // Details marker, and that marker must be one of exactly three ways to
    // expand a frame (titlebar click, the Expand quick-action, and this marker).
    // This card used to have NO summary at all, and the stylesheet hid the
    // native marker, so an Update frame showed no sign it could be opened unless
    // you already knew about the side rail. That is the "missed on quite a
    // number of them" the owner found.
    //
    // The comment that used to stand here claimed a summary would let body
    // clicks expand the row. That conflated two different presses: a press on
    // the SUMMARY is a deliberate press on the marker, while a press on the BODY
    // still does nothing -- the frame item's click guard returns early for body
    // targets, and the browser only toggles a disclosure from its own summary.
    // The marker comes from the base type, not from a private copy of it
    // (owner OOP ruling: 'We should have an ExpandableFrame type that other
    // frames inherit from'). This card was the last frame still hand-rolling
    // its own summary: it carried only `kikx-update__details-marker`, a class
    // no other frame uses, so a change to the shared marker could silently
    // skip it. The frame-scoped class is kept IN ADDITION for this card's
    // open-state colour rule, which is a styling concern, not the way in.
    this._detailsMarker = createDetailsMarker(document);
    this._detailsMarker.classList.add('kikx-update__details-marker');

    this._body = document.createElement('p');
    this._body.className = 'kikx-update__body';
    this._details.append(this._detailsMarker, this._body);

    // The dismiss control lives in the HOST title bar via renderTitleBar
    // (base class) — never inside the body (owner placement rule).
    root.append(header, this._details);
    this.appendChild(root);
  }

  /**
   * Owner rules 3+5: press = mark read (never removes). The component's
   * injected handler rides along (unit specs pin onAction), then the base
   * dispatches the bubbling event the app listener maps to the read POST.
   */
  dismissAction(detail) {
    this._handlers?.onAction?.(detail);
    super.dismissAction(detail);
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

    // Owner rule: the way in is always visible. The summary above is the
    // card's own Details marker; the base asserts it and would create one if
    // a future edit dropped it.
    this.ensureDisclosureMarkers();
  }
}

function setText(node, value) {
  if (node && node.textContent !== value)
    node.textContent = value;
}

if (typeof customElements !== 'undefined' && !customElements.get('kikx-update-frame'))
  customElements.define('kikx-update-frame', KikxUpdateFrame);
