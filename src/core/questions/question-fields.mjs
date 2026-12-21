'use strict';

/**
 * Shared field normalisation for ask-user question documents.
 *
 * These live in their own module so `questions-store.mjs` — already at its size
 * budget — can use them without growing. Both the store (schema at create time,
 * and `normalizeQuestionDoc`) and the lifecycle maintenance module need the same
 * rules, and duplicating them is how a field silently stops round-tripping.
 */

/**
 * Answer provenance. A default is the agent's own fallback, so the wake text and
 * the stored doc can say plainly that no human answered.
 */
export const DEFAULT_ANSWER_SOURCE = 'default';
export const USER_ANSWER_SOURCE = 'user';
export const AGENT_ANSWER_SOURCE = 'agent';

// --- Revision intent -------------------------------------------------------

/**
 * What a second submission against a fired default MEANS.
 *
 * `change` is the obvious one: the default was wrong, and this text replaces it.
 * The asking agent must be told, because it may already have acted on the
 * default.
 *
 * `confirm` is the acknowledgement: "the default you applied was right". That
 * carries no new information — the agent already has that answer — so it is
 * recorded and shown without waking anybody.
 *
 * The caller DECLARES which one it is, rather than the server inferring it from
 * the text, because text cannot distinguish them: "ok", "that's right" and
 * "declined to say" are all just strings. Guessing wrong is expensive in both
 * directions — read an acknowledgement as a change and the agent is woken to be
 * told nothing, read a change as an acknowledgement and the agent keeps a wrong
 * assumption forever.
 */
export const REVISION_INTENT_CHANGE = 'change';
export const REVISION_INTENT_CONFIRM = 'confirm';
export const REVISION_INTENTS = [ REVISION_INTENT_CHANGE, REVISION_INTENT_CONFIRM ];

/**
 * Coerce a declared intent.
 *
 * Anything missing, empty, or unrecognized means `change` — the branch that
 * wakes. A malformed request must never be able to suppress a real correction
 * by failing to say what it meant.
 */
export function normalizeRevisionIntent(value) {
  let intent = normalizeOptionalString(value).toLowerCase();
  return REVISION_INTENTS.includes(intent) ? intent : REVISION_INTENT_CHANGE;
}

/**
 * Coerce a timeout to whole milliseconds, or null when unset.
 *
 * Rejects negatives rather than clamping: a negative deadline would fire
 * immediately and silently, which is worse than a loud error at ask time.
 */
export function normalizeTimeoutMs(value) {
  if (value == null || value === '')
    return null;

  let ms = Number(value);
  if (!Number.isFinite(ms) || ms < 0)
    throw new TypeError('timeout must be a non-negative number');

  return Math.floor(ms);
}

// --- Question field normalisers --------------------------------------------
//
// Moved verbatim out of `questions-store.mjs` when the P5b delivery fields
// pushed that file past its 800-line hard cap. Pure: no store state, no I/O.

export function normalizeContextRefs(value) {
  if (!Array.isArray(value))
    return [];

  let refs = [];
  for (let ref of value) {
    if (!ref || typeof ref !== 'object')
      continue;

    let type = normalizeOptionalString(ref.type);
    let id = normalizeOptionalString(ref.id);
    if (!type || !id)
      continue;

    refs.push({
      type,
      id,
      label: normalizeOptionalString(ref.label) || null,
      sessionID: normalizeOptionalString(ref.sessionID) || null,
      frameID: normalizeOptionalString(ref.frameID) || null,
      path: normalizeOptionalString(ref.path) || null,
    });
  }

  return refs;
}

export function normalizeQuestionText(value) {
  if (typeof value !== 'string' || value.trim() === '')
    throw new TypeError('question text must be a non-empty string');

  return value.trim();
}

export function normalizeAnswerText(value) {
  if (typeof value !== 'string' || value.trim() === '')
    throw new TypeError('answer must be a non-empty string');

  return value.trim();
}

// --- The bot-provided summary ----------------------------------------------
//
// Owner rule (annotated screenshot, 2026-12-08): "the summary must be
// bot-provided, and is REQUIRED to call the tool... must be SHORT."
//
// This is the ONE authority for that rule. It lives here, not in the tool, for
// the same reason every other field rule does: the tool validated `summary` and
// then `normalizeQuestionList` — an allow-list that did not name it — dropped
// it, so every question stored `summary: null` and the card fell back to
// slicing the question's first line at 159 characters. The rule was enforced on
// the way in and thrown away before it was written down. Both callers run this,
// so there is no second reading of what "short" means.

export const QUESTION_SUMMARY_MAX_LENGTH = 160;

/**
 * Refuse a summary that narrates the ASKING instead of stating the QUESTION.
 *
 * Live defect (2026-12-09): models wrote "I will ask the user whether…", which
 * tells the reader nothing the card does not already say. Refused at the
 * boundary so the agent corrects itself — the same principle as compiling free
 * script text rather than accepting anything that parses.
 */
const NARRATED_ASK = /^(i['’]?\s*(will|am|would like to|need to|want to|shall)\b|let me\b|going to ask\b)|\bi['’]?m asking\b|\bi am asking\b|\bi will ask\b|\basking the user\b/i;

/**
 * A "summary" that is really a truncated copy of the question body.
 *
 * Owner Vision 2026-12-21 (point 7): bots kept pasting the start of their full
 * text into the summary field, cut mid-sentence. A summary OF THE QUESTION
 * ITSELF never starts with the preamble and stops at an ellipsis. Detect the
 * two copies that can be identified without guessing:
 *   - the summary is a prefix of the question text that ends with an ellipsis
 *     (an explicit slice-and-mark), or
 *   - the summary is a long (>= 100 chars) verbatim prefix of the question text
 *     (a raw slice at the schema cap).
 * A short question whose summary equals its text ("Ship the fix?") is NOT a
 * copy defect: it IS the question itself.
 */
function looksLikeTruncatedCopy(summary, text) {
  let body = normalizeOptionalString(text).replace(/\s+/g, ' ');
  if (!body)
    return false;

  let candidate = summary.replace(/\s+/g, ' ');
  let explicitEllipsis = /(?:\.\.\.|…)$/.test(candidate);
  if (explicitEllipsis) {
    let stripped = candidate.replace(/(?:\.\.\.|…)$/, '').trimEnd();
    if (stripped.length >= 20 && body.startsWith(stripped))
      return true;
  }

  return candidate.length >= 100 && body.startsWith(candidate);
}

/**
 * Coerce and validate a bot-provided question summary.
 *
 * Throws rather than truncating. A silent slice is precisely what the owner
 * objected to: the reader cannot tell a considered one-liner from a sentence
 * that was cut mid-word, and the agent is never told its summary was unusable.
 * An error the agent can act on is the whole point.
 */
export function normalizeQuestionSummary(value, { required = false, text = '' } = {}) {
  let summary = normalizeOptionalString(value);

  // `required` is the tool boundary. Owner wording is exact about the scope:
  // the summary is "REQUIRED to CALL THE TOOL" — it gates asking, it is not a
  // precondition for writing a row. The store keeps accepting a summary-less
  // question because legacy rows predate the field and internal callers
  // (maintenance, migrations, the specs that seed them) legitimately have no
  // ask to summarise. What the store must never again do is DROP a summary it
  // was given — that is the separate bug this same function guards.
  if (summary === '') {
    if (required)
      throw new TypeError(
        'summaryOfQuestionItself is required: provide a SHORT (max 160 chars) one-line summary '
        + 'OF THE QUESTION ITSELF — the actual question and the decision needed, not the context/details '
        + 'and never a truncated copy of the question text',
      );

    return null;
  }

  // Applies to every caller, required or not: a stored summary that is long or
  // narrates the ask is the defect, whether it arrived through the tool or not.
  if (summary.length > QUESTION_SUMMARY_MAX_LENGTH) {
    throw new TypeError(
      `summaryOfQuestionItself must be SHORT (max ${QUESTION_SUMMARY_MAX_LENGTH} chars, got ${summary.length})`,
    );
  }

  if (NARRATED_ASK.test(summary)) {
    throw new TypeError(
      'summaryOfQuestionItself must summarize the QUESTION ITSELF, not narrate the asking '
      + '(no "I will ask…" phrasing) — state the subject and the decision directly, '
      + 'e.g. "Land the five release patches now, or hold for review?"',
    );
  }

  if (looksLikeTruncatedCopy(summary, text)) {
    throw new TypeError(
      'summaryOfQuestionItself must summarize THE QUESTION ITSELF — it must not be a truncated copy of the question text. '
      + 'Write the actual question sentence(s) directly (max 160 chars); put background, context, and details in `text`. '
      + 'Example: "Land the five release patches now, or hold for review?"',
    );
  }

  return summary;
}

export function normalizePriority(value) {
  let priority = normalizeOptionalString(value).toLowerCase();
  if (!priority)
    return 'normal';

  if (!PRIORITIES.includes(priority))
    throw new TypeError(`priority must be one of ${PRIORITIES.join(', ')}`);

  return priority;
}

export function normalizeMode(value) {
  let mode = normalizeOptionalString(value).toLowerCase();
  if (!mode)
    return 'wait';

  if (!MODES.includes(mode))
    throw new TypeError(`mode must be one of ${MODES.join(', ')}`);

  return mode;
}

export function normalizeOptionalString(value) {
  if (value == null)
    return '';

  return String(value).trim();
}

/**
 * Enumerations for the two validated question fields. They live here beside the
 * normalisers that enforce them, so a caller cannot import the validator without
 * the list it validates against. Exported because the store still re-validates
 * `mode` when reading a doc back.
 */
const PRIORITIES = [ 'low', 'normal', 'high' ];
const MODES = [ 'wait', 'continue' ];

export const QUESTION_PRIORITIES = [ ...PRIORITIES ];
export const QUESTION_MODES = [ ...MODES ];

// --- Wake suppression ------------------------------------------------------

/**
 * Marker recorded in place of a real answer when the user dismisses a question
 * instead of answering it.
 *
 * A dismissal is deliberately NOT a `dismissed` status. `dismissed` means the
 * ASKING agent withdrew its own question (`questionsStore.dismissQuestion`);
 * this is the opposite direction: the user declined to answer. Recording it as
 * a normal answered question keeps the whole existing pipeline — history, the
 * answered-question frame, the activity counts — working unchanged, and lets the
 * asking agent look the outcome up later with `ask_user`/the questions API.
 *
 * The literal is served from here rather than written by the client so the
 * stored text can never drift from what the wake-suppression logic expects.
 */
export const NO_RESPONSE_ANSWER_TEXT = '<User chose not to respond>';

/**
 * True when an answer was recorded with wake suppression — stored, but never
 * allowed to start a turn for the asking agent.
 */
export function isWakeSuppressed(question) {
  return question?.wakeSuppressed === true;
}

/**
 * Coerce the `silent` request flag. Only a literal `true` suppresses the wake:
 * a stray string from a hand-written request must not be able to make an answer
 * silently invisible to the agent that is waiting for it.
 */
export function normalizeWakeSuppressed(value) {
  return value === true;
}
