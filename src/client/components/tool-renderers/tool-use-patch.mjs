'use strict';

// DOM patch helpers for ToolUse (render-mutate campaign 2026-12-10).
// Extracted to keep tool-use-base.mjs under the 800-line hard cap.

/** A DSL builder becomes a node only via .build(document) (framework rule). */
export function realizeNode(x) {
  if (!x) return null;
  if (x.nodeType === 1 || x.nodeType === 3) return x;
  try {
    const n = x.build(document);
    return n && n.nodeType === 1 ? n : null;
  } catch {
    return null;
  }
}

export function replaceInto(slot, node) {
  if (!slot) return;
  if (!node) {
    if (slot.firstChild) slot.replaceChildren();
    return;
  }
  slot.replaceChildren(node);
}

/** Replace slot content only when it actually differs — identity survives
 * identical repaints (the no-op contract). */
export function placeIfChanged(slot, node) {
  if (!slot) return;
  if (!node) {
    if (slot.firstChild) slot.replaceChildren();
    return;
  }
  const prev = slot.firstElementChild;
  if (prev && sameShape(prev, node)) return;
  slot.replaceChildren(node);
}

export function sameShape(a, b) {
  return !!a && !!b
    && a.localName === b.localName
    && a.textContent === b.textContent
    && a.childNodes.length === b.childNodes.length
    && String(a.className) === String(b.className);
}

/** In-place text (and optionally class) sync for a header sub-element. */
export function swapText(curRoot, builtRoot, selector, classToo = false) {
  const c = curRoot.querySelector?.(selector);
  const b = builtRoot?.querySelector?.(selector);
  if (!c || !b) return;
  if (c.textContent !== b.textContent) c.textContent = b.textContent;
  if (classToo && String(c.className) !== String(b.className)) c.className = b.className;
}
