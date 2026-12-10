'use strict';

// Render-mutate harness (owner order 2026-12-10): for EVERY component, one
// test per mutation. Contract: render → capture identity + user state →
// mutate → re-render/update → persisting nodes keep IDENTITY (===), user
// state survives, live subtrees are never child-replaced.

/** Identity map: key -> element[]. Keys are index-free tag.class chains so
 * structural INSERTS do not shift other nodes' identity (index-keyed maps
 * produce false destroys). Siblings sharing a chain keep insertion order. */
export function snapshot(root) {
  const map = new Map();
  if (!root) return map;
  const walk = (node, path) => {
    if (!node || node.nodeType !== 1) return;
    const cls = String(node.className || '').split(/\s+/).filter(Boolean).slice(0, 3).join('.');
    const key = node.dataset && (node.dataset.frameId || node.dataset.questionId)
      ? `#${node.dataset.frameId || node.dataset.questionId}` : '';
    const p = `${path}>${node.localName}${key}${cls ? '.' + cls : ''}`;
    if (!map.has(p)) map.set(p, []);
    map.get(p).push(node);
    for (const child of node.children) walk(child, p);
  };
  walk(root, '');
  return map;
}

/** Everything a user personally touched. */
export function userState(root) {
  const state = { detailsOpen: [], textareas: [], activePath: null, scrollTops: [] };
  if (!root) return state;
  root.querySelectorAll?.('details').forEach((d, i) => state.detailsOpen[i] = d.open);
  root.querySelectorAll?.('textarea, input').forEach((t, i) => {
    state.textareas[i] = { value: t.value, selStart: t.selectionStart };
  });
  const ae = root.ownerDocument?.activeElement;
  if (ae && root.contains(ae)) state.activePath = ae.localName + '.' + (ae.className || '');
  root.querySelectorAll?.('*').forEach((e) => {
    if (e.scrollTop) state.scrollTops.push([e.localName + '.' + String(e.className).slice(0, 30), e.scrollTop]);
  });
  return state;
}

/**
 * Assert the contract after a mutation.
 * @param before  snapshot() before
 * @param after   snapshot() after
 * @param opts.samePaths   paths that MUST still exist with the SAME node (default: all before-paths)
 * @param opts.allowGone   paths permitted to disappear (structural mutations)
 * @param opts.label       test label for messages
 */
export function assertPersisted(before, after, opts = {}) {
  const label = opts.label || 'mutation';
  const goneFrag = opts.allowGone || [];
  const wanted = opts.sameKeys || [...before.keys()];
  const destroyed = [];
  const swapped = [];
  for (const p of wanted) {
    const bList = before.get(p);
    if (!bList || !bList.length) continue;
    if (goneFrag.some((frag) => p.includes(frag))) continue; // allowed structural removal
    const aList = after.get(p);
    if (!aList || aList.length < bList.length) { destroyed.push(p); continue; }
    for (let i = 0; i < bList.length; i++) {
      if (aList[i] !== bList[i]) { swapped.push(p); break; }
    }
  }
  if (destroyed.length) {
    throw new Error(`[${label}] nodes DESTROYED by mutation (rebuild, not targeted update):\n  ` +
      destroyed.slice(0, 12).map((p) => p.slice(-140)).join('\n  '));
  }
  if (swapped.length) {
    throw new Error(`[${label}] nodes REPLACED (identity lost):\n  ` +
      swapped.slice(0, 12).map((p) => p.slice(-140)).join('\n  '));
  }
}

export function assertUserState(before, after, opts = {}) {
  const label = opts.label || 'mutation';
  const keepDetails = opts.keepDetails !== false;
  const keepText = opts.keepText !== false;
  const keepScroll = opts.keepScroll !== false;
  if (keepDetails) {
    for (let i = 0; i < before.detailsOpen.length; i++) {
      if (after.detailsOpen[i] !== before.detailsOpen[i])
        throw new Error(`[${label}] Details open-state lost: was ${before.detailsOpen[i]} now ${after.detailsOpen[i]}`);
    }
  }
  if (keepText) {
    for (let i = 0; i < before.textareas.length; i++) {
      const b = before.textareas[i], a = after.textareas[i];
      if (!a) throw new Error(`[${label}] textarea #${i} destroyed (typed text was in it)`);
      if (a.value !== b.value)
        throw new Error(`[${label}] textarea value changed: ${JSON.stringify(b.value)} -> ${JSON.stringify(a.value)}`);
    }
  }
  if (keepScroll) {
    for (const [key, top] of before.scrollTops) {
      const now = after.scrollTops.find(([k]) => k === key);
      if (now && Math.abs(now[1] - top) > 2)
        throw new Error(`[${label}] scroll jumped: ${key} ${top} -> ${now[1]}`);
    }
  }
}
