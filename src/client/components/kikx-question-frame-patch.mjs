'use strict';

import {
  isAcknowledgedDefaultAnswer,
  isRevisableDefaultAnswer,
  questionAge,
} from '../state/questions-state.mjs';
import { describeQuestionOrigin } from '../state/question-attribution.mjs';
import { bindDismissControl, buildDismissControl } from './kikx-question-card.mjs';
import { FRAME_ROOT_CLASS, INBOX_MODIFIER_CLASS } from './kikx-question-surface.mjs';

// Open <details> per question, kept OUTSIDE the DOM (owner bug #5 at
// FULL-PAINT level, batch6 red → green 2026-12-10): §9.3.13 rebuilds the
// component host every paint, so a DOM-only open flag snapped shut on the
// next repaint. Keyed by question id; module state dies on reload = exactly
// the "closed on arrival, forgotten on reload" contract Zav's browser proof
// fecc21a6 pins. Lives here (not in the component) for the 800-line cap.
const openDetailsByQuestionID = new Map();

export function applyOpenDetails(detailsNode, questionID) {
  if (openDetailsByQuestionID.get(questionID) === true)
    detailsNode.open = true;
  detailsNode.addEventListener('toggle', () => {
    openDetailsByQuestionID.set(questionID, detailsNode.open === true);
  });
}

// Targeted-update patcher for kikx-question-frame (render-mutate campaign,
// owner order 2026-12-10). The component builds its card ONCE; every
// subsequent mutation comes through patchQuestionFrame, which changes only
// what differs — node identity, an open <details>, typed text and focus all
// survive. Extracted to its own module to keep the component under the
// 800-line hard cap.

/** The component's patch gate: derive everything from module imports and the
 * component's local constants, then run the DOM patch. Keeps the component
 * under the 800-line hard cap (render-mutate campaign, 2026-12-10). */
export function renderQuestionPatch(comp, question, consts) {
  const closed = question.status !== 'open';
  const answered = closed;
  const revisable = isRevisableDefaultAnswer(question);
  const ownerDocument = comp.ownerDocument || (typeof document === 'undefined' ? null : document);
  const origin = describeQuestionOrigin(comp._appState?.app?._state || comp._appState, question);
  patchQuestionFrame(comp, question, {
    frameRootClass: FRAME_ROOT_CLASS,
    inboxModifierClass: INBOX_MODIFIER_CLASS,
    originText: origin?.text ?? '',
    age: questionAge(question.askedAt, comp._now === null ? undefined : comp._now),
    summaryText: questionSummaryText(question),
    qtext: typeof question.text === 'string' ? question.text : '',
    closed,
    answered,
    settledFor: closed && question.closedAt > 0 && question.settleAfter > 0,
    highPriority: question.priority === 'high',
    submitLabel: answered ? 'Resubmit' : (revisable ? consts.DEFAULT_ANSWER_SUBMIT : 'Answer'),
    placeholder: revisable
      ? (isAcknowledgedDefaultAnswer(question) ? consts.ACKNOWLEDGED_BY_USER_PLACEHOLDER : consts.DEFAULT_ANSWER_PLACEHOLDER)
      : 'Your answer…',
    showDismiss: !answered && Boolean(ownerDocument),
    makeTextDismiss: () => {
      if (!ownerDocument) return null;
      const n = buildDismissControl(ownerDocument, 'text').node;
      bindDismissControl(n, () => comp._dismiss(question.id));
      return n;
    },
  });
}

/**
 * The collapsed summary line: the bot-provided summary, verbatim.
 *
 * NO CLIENT-SIDE CAP (owner correction, annotated screenshot 2026-12-08;
 * reconciled into this module during the 2026-12-10 merge). This function used
 * to `slice(0, 159)` and append an ellipsis, which is the exact "just TRUNCATE
 * the Summary" behaviour the owner rejected: it cut mid-word and made a
 * considered one-liner indistinguishable from a sentence that ran out of room.
 *
 * The length rule lives on the server now: `normalizeQuestionSummary` REFUSES a
 * summary over the schema cap instead of quietly shortening it, so by the time
 * a question reaches the client there is nothing legitimate to truncate.
 *
 * Legacy rows predating the field still have no summary. Their first line is
 * shown WHOLE rather than cut, because a cut line is a lie about the text.
 */
export function questionSummaryText(question) {
  const qtext = typeof question?.text === 'string' ? question.text : '';
  const source = typeof question?.summary === 'string' && question.summary.trim() !== ''
    ? question.summary.trim()
    : ((qtext.split('\n').find((line) => line.trim() !== '') ?? '').trim());
  return source || 'Question';
}

/**
 * @param comp  the KikxQuestionFrame instance (owns _node, _vocab, _inputNode,
 *              _submitNode, _closeControl, _inboxChrome and all file-scope helpers)
 * @param question  normalized question from _question()
 * @param d  derived values computed in the component (origin text, age, labels,
 *           flags) so this module never needs the component's imports.
 */
export function patchQuestionFrame(comp, question, d) {
  const node = comp._node;
  if (!node || !question) return;
  const vocab = comp._vocab;
  const doc = comp.ownerDocument || (typeof document === 'undefined' ? null : document);
  if (!doc) return;

  // --- root: classes + data attributes (attributes are not identity) ------
  const rootClass = comp._inboxChrome
    ? `${d.frameRootClass} ${d.inboxModifierClass}`
    : d.frameRootClass;
  if (comp.className !== rootClass) comp.className = rootClass;
  comp.dataset.questionID = question.id;
  comp.setAttribute('data-answer-state', d.closed ? 'closed' : 'idle');

  // --- meta row ------------------------------------------------------------
  const agent = node.querySelector(`.${vocab.agent}`);
  if (agent && agent.textContent !== d.originText) agent.textContent = d.originText;
  const ageEl = node.querySelector(`.${vocab.age}`);
  if (ageEl && ageEl.textContent !== d.age) ageEl.textContent = d.age;

  const meta = node.querySelector(`.${vocab.meta}`);
  if (meta) {
    let priority = meta.querySelector(`.${vocab.priority}`);
    if (d.highPriority && !priority) {
      priority = doc.createElement('span');
      priority.className = vocab.priority;
      priority.textContent = 'high';
      const close = meta.lastElementChild && meta !== priority && isControl(meta.lastElementChild, vocab)
        ? meta.lastElementChild : null;
      if (close) meta.insertBefore(priority, close);
      else meta.appendChild(priority);
    } else if (!d.highPriority && priority) {
      priority.remove();
    } else if (priority && priority.textContent !== 'high') {
      priority.textContent = 'high';
    }
  }

  // --- summary + details body ---------------------------------------------
  const summary = node.querySelector('.kikx-update__summary');
  if (summary && summary.textContent !== d.summaryText) summary.textContent = d.summaryText;
  const bodyP = node.querySelector('details.kikx-update__details > p');
  if (bodyP && bodyP.textContent !== d.qtext) bodyP.textContent = d.qtext;

  // --- answered / status block (add or remove; replaced on content change) --
  let answeredBlock = findAnsweredRoot(comp, vocab);
  if (d.answered && !answeredBlock) {
    let fresh = realizeNode(comp._answeredBlock(question), doc);
    finalizeBuilders(fresh, doc);
    answeredBlock = fresh;
    if (answeredBlock && comp._inputNode && comp._inputNode.parentNode)
      comp._inputNode.parentNode.insertBefore(answeredBlock, comp._inputNode);
    else if (answeredBlock) node.appendChild(answeredBlock);
  } else if (!d.answered && answeredBlock) {
    answeredBlock.remove();
    answeredBlock = null;
  }
  // Content of an existing block: rebuilt on purpose (its text is derived from
  // status/answer provenance; only this small block is replaced, never the card).
  if (d.answered && answeredBlock) {
    const fresh = realizeNode(comp._answeredBlock(question), doc);
    finalizeBuilders(fresh, doc);
    if (fresh && fresh.textContent !== answeredBlock.textContent) {
      // Array-like safe: mini-dom childNodes is not a spreadable iterable.
      const kids = fresh.childNodes;
      while (kids && kids.length) answeredBlock.appendChild(kids[0]);
    }
  }

  // --- textarea: NEVER rebuilt (typed text is sacred) ----------------------
  const input = comp._inputNode;
  if (input && typeof d.placeholder === 'string' && input.placeholder !== d.placeholder)
    input.placeholder = d.placeholder;

  // --- submit label ---------------------------------------------------------
  const submit = comp._submitNode;
  if (submit && submit.textContent !== d.submitLabel) submit.textContent = d.submitLabel;

  // --- text Dismiss presence (legit structural terminal transition) --------
  const actions = node.querySelector(`.${vocab.actions}`);
  if (actions) {
    let dismiss = actions.querySelector('.kikx-question-card__dismiss');
    if (!d.showDismiss && dismiss) dismiss.remove();
    else if (d.showDismiss && !dismiss && d.makeTextDismiss) {
      const n = d.makeTextDismiss();
      const hint = actions.querySelector(`.${vocab.hint}`);
      if (hint) actions.insertBefore(n, hint);
      else actions.appendChild(n);
    }
  }

  // --- close control variant (thread titlebar hand-off / inbox slot) -------
  if (comp._inboxChrome && meta) {
    const mounted = comp._mountedCloseControl;
    const wanted = comp._closeControl || null;
    if (mounted !== wanted) {
      if (mounted && mounted.parentNode === meta) mounted.remove();
      if (wanted) meta.appendChild(wanted);
      comp._mountedCloseControl = wanted;
    }
  }
}

function isControl(el, vocab) {
  const cls = String(el.className || '');
  return cls.includes('dismiss') || cls.includes('settle') || el.localName === 'aeor-progress-button' || el.localName === 'aeor-confirm-button';
}

/** The DSL leaves nested builders unfinalized when a fragment is built
 * outside a parent tag() call; finalize them so real DOM insertion works.
 * (Framework rule: a builder must be .build(document)'d before it becomes a
 * node — patch fragments are built exactly that way.) */
/** Presence = the RECEIPT ROOT (answer-given / receipt / answered), never an
 * inner line: matching an inner span would splice fresh children into it and
 * double-count the answer text. */
function findAnsweredRoot(comp, vocab) {
  const rootSel = `.${vocab.answered}, .kikx-question-frame__answer-given, .kikx-question-card__receipt`;
  const root = comp.querySelector(rootSel);
  if (root) return root;
  // climb from any inner line to its block
  let inner = comp.querySelector('.kikx-question-frame__answer-text, .kikx-question-frame__answer-note');
  while (inner && inner !== comp) {
    const cls = String(inner.className || '');
    if (cls.includes('answer-given') || cls.includes('receipt') || cls.includes(vocab.answered)) return inner;
    inner = inner.parentNode;
  }
  return null;
}

/** Chained DSL builders arrive from _answeredBlock; the framework rule: a
 * builder becomes a node only via .build(document). */
function realizeNode(x, doc) {
  if (!x) return x;
  if (x.nodeType === 1 || x.nodeType === 3) return x;
  try {
    const n = x.build(doc);
    return n && (n.nodeType === 1 || n.nodeType === 3) ? n : x;
  } catch { return x; }
}

function finalizeBuilders(root, doc) {
  if (!root || root.nodeType !== 1) return root;
  const n = root.childNodes.length;
  for (let i = 0; i < n; i++) {
    const kid = root.childNodes[i];
    if (!kid) continue;
    if (kid.nodeType === 1) { finalizeBuilders(kid, doc); continue; }
    if (kid.nodeType === 3 || typeof kid === 'string') continue;
    // Everything else is a chained DSL proxy (even nodeType proxies through):
    // the framework rule applies — .build(document) makes it a real node.
    try {
      const real = kid.build(doc);
      if (real && real.nodeType === 1) root.replaceChild(real, kid);
    } catch { /* leave: insertion will surface it */ }
  }
  return root;
}
