'use strict';

// The expandable family's base (owner OOP ruling 2026-12-10):
//
//   "We should have an 'ExpandableFrame' type that other frames inherit from."
//
// Before this module the expand machinery was re-implemented per frame and had
// drifted into five different answers to the same two questions:
//
//   1. WHICH frames show a way in?  Question and the Update card hand-rolled a
//      <summary>. `compact-frame-view` built a summary that carries the row's
//      CONTENT and hid every trace of a marker in CSS. `kikx-tool-card__details`
//      kept the native triangle but suppressed it for the Question's card. The
//      coordination and user-message frames each drew their own label. There was
//      no single place that could answer "does every expandable frame show a
//      way in?" -- and the answer was no.
//
//   2. WHAT may expand a frame?  The owner fixed this exactly: (1) a click on
//      the message titlebar, (2) the Expand quick-action, (3) the Details
//      marker. Nothing else.
//
// So both answers live here, once. `ExpandableFrameElement` is the type that
// owns a disclosure; `MessageFrameElement` (the message-family base) extends it,
// and so does every other frame class. A frame that wants its own summary
// provides one; the base guarantees that summary is (a) present and (b) visible.
//
// TWO CONSTRUCTIONS, because a summary arrives in one of two shapes and the
// marker means the same thing in both:
//
//   createDetailsMarker()      -- the node that IS the <summary> of a disclosure
//                                 that has no other summary (the Update card,
//                                 the Question frame). It is the whole visible
//                                 affordance.
//
//   createDetailsAffordance()  -- a span to place INSIDE an existing summary
//                                 whose text is the row's content (a compact or
//                                 tool frame's status line). The affordance rides
//                                 along with the content instead of replacing it:
//                                 the content line stays, the way in becomes
//                                 visible next to it.
//
// SELF-LABELLED SUMMARIES. Two frames already write a summary whose text IS an
// affordance -- "Show instruction" (coordination) and "View sent prompt"
// (user message). Appending the word "Details" to those would read
// "Show instructionDetails", and their specs pin the exact text. They are not a
// gap in the rule; they are cases where the rule is already satisfied. They are
// named here, in one list, rather than being silently skipped in five renderers
// -- which is the whole defect this module exists to end.

export const DETAILS_MARKER_CLASS = 'kikx-details-marker';
export const DETAILS_CONTROL_CLASS = 'kikx-details-control';
export const DETAILS_MARKER_TEXT = 'Details';

/** Summaries that already name their own affordance in their own words. */
export const SELF_LABELLED_SUMMARY_CLASSES = Object.freeze([
  'kikx-coordination__summary',
  'kikx-user-message__prompt-summary',
]);

/**
 * The node that serves as a disclosure's <summary> when the row has no summary
 * of its own. Native marker triangles are suppressed in CSS and the element is
 * styled as quiet text: the affordance must be legible without competing with
 * the summary the agent wrote.
 */
export function createDetailsMarker(ownerDocument, { text = DETAILS_MARKER_TEXT } = {}) {
  const doc = ownerDocument || globalThis.document;
  const marker = doc.createElement('summary');
  marker.className = DETAILS_MARKER_CLASS;
  marker.textContent = text;
  return marker;
}

/**
 * The affordance to place inside an existing summary whose text is the row's
 * content. Kept as a span, not a summary: a disclosure may only own one, and
 * nesting an interactive summary inside one is invalid markup.
 */
export function createDetailsAffordance(ownerDocument, { text = DETAILS_MARKER_TEXT } = {}) {
  const doc = ownerDocument || globalThis.document;
  const affordance = doc.createElement('span');
  affordance.className = DETAILS_CONTROL_CLASS;
  affordance.textContent = text;
  return affordance;
}

/** The direct <summary> child of a disclosure, if it has one. */
export function detailsSummaryOf(details) {
  if (!details || !details.children)
    return null;
  for (const child of details.children) {
    if (child.localName === 'summary')
      return child;
  }
  return null;
}

/** Every disclosure in a subtree, including the root itself. */
export function disclosuresIn(root) {
  if (!root)
    return [];
  // querySelectorAll never matches the root, and a compact frame's root IS a
  // <details>. Counting it explicitly is what keeps those frames from looking
  // disclosure-free to every caller.
  const nested = typeof root.querySelectorAll === 'function'
    ? [ ...root.querySelectorAll('details') ]
    : [];
  return root.localName === 'details' ? [ root, ...nested ] : nested;
}

/** Does this summary already tell the reader how to open the frame? */
function isSelfLabelled(summary) {
  for (const name of SELF_LABELLED_SUMMARY_CLASSES) {
    if (typeof summary.classList?.contains === 'function' && summary.classList.contains(name))
      return true;
  }
  // A summary whose whole text is the marker word needs no second copy of it.
  return String(summary.textContent || '').trim().toLowerCase() === DETAILS_MARKER_TEXT.toLowerCase();
}

function hasControl(summary) {
  return typeof summary.querySelector === 'function'
    ? Boolean(summary.querySelector(`.${DETAILS_CONTROL_CLASS}`))
    : false;
}

export class ExpandableFrameElement extends HTMLElement {
  constructor() {
    super();
    // A frame that owns no <details> still has an expand state: the compact and
    // tool frames are disclosures themselves, but the titlebar and quick-action
    // drive frames whose disclosure may not exist yet. Deriving state only from
    // the DOM made such a frame unable to toggle back, so the state is kept here
    // and the DOM is consulted whenever there is a disclosure to consult.
    this._expanded = false;
  }

  // --- Template step (children overload) ----------------------------------

  /**
   * The disclosure this frame owns, or null for a frame that does not expand.
   * Children that expand return a <details>; the base sees to the marker.
   */
  renderDisclosure() {
    return null;
  }

  // --- Marker guarantee ---------------------------------------------------

  /**
   * Every disclosure this frame renders must carry a visible way in. Called by
   * the frames after their own render, so a frame that adds a <details> cannot
   * forget the affordance: the omission is corrected here rather than in a
   * comment asking the next author to remember.
   */
  ensureDisclosureMarkers(root = this, ownerDocument = null) {
    const doc = ownerDocument || root?.ownerDocument || globalThis.document;
    for (const details of disclosuresIn(root))
      ensureMarkerInDisclosure(details, doc);
  }

  // --- Expand state (one definition, used by all three triggers) ---------

  isExpanded() {
    const disclosures = disclosuresIn(this);
    // With a disclosure, the DOM is the truth: the browser flips `open` itself
    // when the summary is pressed, and a cached flag would then disagree with
    // what the reader sees. With none, the flag is all there is.
    if (disclosures.length > 0)
      return disclosures.some((details) => details.open === true);
    return this._expanded;
  }

  /**
   * Drive every disclosure in the frame together. The titlebar trigger, the
   * Expand quick-action and the Details marker must not disagree about whether
   * the frame is open, so they all funnel through here.
   */
  setExpanded(expanded) {
    const open = Boolean(expanded);
    this._expanded = open;
    for (const details of disclosuresIn(this))
      details.open = open;
    return open;
  }

  toggleExpanded() {
    return this.setExpanded(!this.isExpanded());
  }
}

/**
 * Give one disclosure a visible way in, if it lacks one.
 *
 * An existing summary is NOT replaced: it may carry the row's content (a compact
 * frame's status line) or its own state text ("Show instruction"), and both must
 * survive. Only the missing case is corrected, and content-carrying summaries
 * gain a single affordance at their end rather than a second <summary> the
 * document does not allow.
 */
export function ensureMarkerInDisclosure(details, ownerDocument) {
  if (!details)
    return null;

  const existing = detailsSummaryOf(details);
  if (!existing) {
    const marker = createDetailsMarker(ownerDocument);
    details.insertBefore(marker, details.firstChild || null);
    return marker;
  }

  if (isSelfLabelled(existing) || hasControl(existing))
    return existing;

  return ensureControlInDisclosure(details, ownerDocument);
}

/**
 * The content-carrying case: keep the summary the frame wrote, and add one span
 * at the end of it that names the affordance. Idempotent, because frames
 * re-render in place and a second press of the marker must not stack a second
 * word onto the row.
 */
export function ensureControlInDisclosure(details, ownerDocument) {
  if (!details)
    return null;

  const existing = detailsSummaryOf(details);
  if (!existing) {
    // No summary at all: the marker IS the summary. Create it rather than
    // nesting a span in a summary that does not exist.
    const marker = createDetailsMarker(ownerDocument);
    details.insertBefore(marker, details.firstChild || null);
    return marker;
  }

  if (hasControl(existing))
    return existing;

  const affordance = createDetailsAffordance(ownerDocument);
  existing.appendChild(affordance);
  return existing;
}
