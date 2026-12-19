'use strict';

import { ExpandableFrameElement } from './expandable-frame-element.mjs';

// The message rendering family's base (owner design 2026-12-08): rendering is
// split into overridable steps and children overload them — the template
// method owns the pipeline, the pieces compose by override:
//
//   render()          — fixed orchestration (never overridden)
//   renderTitleBar()  — the dismiss control row the ITEM mounts into the
//                       striped title bar (between author/timestamp and the
//                       caption); default = the shared instant Dismiss
//   renderBody()      — the message content (children override)
//   renderFooter()    — trailing controls (Question's actions row); default none
//
// The shared Dismiss machine lives here ONCE: round aeor-progress-button,
// duration 0 (instant — owner rule 4, no long-press), green check + inert
// once the frame is read (rule 6; read source pluggable, default
// `frame.read_at`), fired-latch, intent dispatched through the EXISTING
// `kikx-update-action` event so the app listener maps it to the read POST.
// Children override `dismissAction(detail)` when their press means something
// else (Question keeps its settle/dismiss-answer semantics).
//
// Dismissable set (owner 2026-12-08): Question, AgentMessage, AgentProgress,
// end-turn — NOT UserMessage (for now).

export const DISMISSABLE_TYPES = Object.freeze(new Set([
  'AgentMessage',
  'AgentProgress',
  'EndTurnToolFrame',
  'Question',
]));

export function isDismissableFrameType(type) {
  return DISMISSABLE_TYPES.has(String(type || ''));
}

export class MessageFrameElement extends ExpandableFrameElement {
  // --- Template steps (children overload) ---------------------------------

  /**
   * Fixed pipeline. Children add markup by overriding the steps.
   * `renderTitleBar()` is deliberately NOT part of this: the host (frame
   * item) mounts that node into the striped title bar between author/time
   * and the caption — the owner's placement rule.
   */
  render() {
    const parts = [ this.renderBody(), this.renderFooter() ];
    this.replaceChildren(...parts.filter((node) => node != null));
    // The base guarantees every disclosure this pipeline produced has a visible
    // way in, so a child that renders a <details> cannot forget the affordance.
    this.ensureDisclosureMarkers();
  }

  /**
   * The dismiss control node for the ITEM's title bar (mounted between the
   * author/timestamp cluster and the caption, right-aligned). Returning null
   * opts a frame out. Default = the shared instant Dismiss bound to this
   * frame's read semantics.
   */
  renderTitleBar() {
    if (!isDismissableFrameType(this._frame?.type))
      return null;
    return MessageFrameElement.createDismissControl(this._frame, (detail) => this.dismissAction(detail));
  }

  /** The message content. */
  renderBody() {
    return null;
  }

  /** Trailing controls (Question's actions row). Default: none. */
  renderFooter() {
    return null;
  }

  // --- Dismiss behavior (overridable) -------------------------------------

  /** Default press (owner rules 3+5): mark read, never remove. */
  dismissAction(detail) {
    this.dispatchEvent(new CustomEvent('kikx-update-action', {
      detail, bubbles: true, composed: true,
    }));
  }

  /** Is this frame already acknowledged? Pluggable for Question's store. */
  isRead(frame) {
    return Boolean(frame?.read_at);
  }

  // --- Shared control factory (used by defaults AND overrides) ------------

  /**
   * The round, instant Dismiss (duration 0 — no fuse, owner rule 4). Shows a
   * green check and becomes inert once isRead(frame); a fired latch makes a
   * double confirm harmless without in-flight machinery.
   */
  static createDismissControl(frame, onAction, { isRead } = {}) {
    const document = frame?.ownerDocument
      || (typeof globalThis !== 'undefined' ? globalThis.document : null);
    const control = document.createElement('aeor-progress-button');
    control.className = 'kikx-update__dismiss';
    control.setAttribute('icon', 'close');
    control.setAttribute('label', 'Dismiss');
    control.setAttribute('title', 'Dismiss');
    // Owner annotation 2026-12-14: the titlebar must match every other message
    // titlebar height. The row is a flex box that grows to its tallest child,
    // and the titlebar's line box is 22.5px (15px * 1.5) — the framework's
    // default 2rem and the old 1.75rem (35px at the 20px root) both outgrew it
    // and pushed the header ~12.5px taller than the same header without a
    // Dismiss. 1.125rem = 22.5px = the line box: control and text share one
    // row height, measured gate spec/ui/playwright/titlebar-dismiss-height-playwright.mjs.
    control.setAttribute('size', '1.125rem');
    control.setAttribute('duration', '0');

    const read = typeof isRead === 'function' ? isRead(frame) : Boolean(frame?.read_at);
    if (read) {
      control.setAttribute('icon', 'check');
      control.setAttribute('label', 'Acknowledged');
      control.setAttribute('title', 'Acknowledged');
      control.classList.add('kikx-update__dismiss--read');
    }

    let fired = false;
    control.addEventListener('confirm', () => {
      if (fired || (typeof isRead === 'function' ? isRead(frame) : frame?.read_at))
        return;
      fired = true;
      const detail = {
        frameID: frame?.id || '',
        sessionID: frame?.sessionID || '',
        intent: 'read',
      };
      onAction?.(detail);
    });
    return control;
  }
}
