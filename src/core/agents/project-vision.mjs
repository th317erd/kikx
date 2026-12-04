'use strict';

// The project Vision, in executable form.
//
// `docs/vision.md` is the authority for what this project is working towards.
// The start brief cannot read a markdown file out of an agent's cwd, so until
// now nothing in `src/` carried the project Vision at all: `buildStartBrief`
// only printed an agent's own `vision` field, and omitted the line entirely
// when that field was empty. `docs/vision.md` meanwhile declared "an empty
// Vision is a defect, not a default" and stated a derive/override rule — a
// rule no code implemented, with a spec (vision-mission-spec.mjs) pinning the
// opposite behaviour. That is the gap this module closes.
//
// The rule, now real:
//   - An agent's own `vision` field WINS. That is the override: a sub-session
//     may deliberately replace the project Vision with a narrower one.
//   - When that field is empty, the brief DERIVES the project Vision below, so
//     a fresh agent never has to re-invent the direction, and no brief ever
//     reaches a model with no notion of what the project is for.
//
// Keep this text a faithful compression of docs/vision.md, not a second
// opinion: if the two disagree, the document wins and this copy is the bug.
// spec/core/scripts/project-vision-spec.mjs pins the aim sentence, so a
// silent drift between the two surfaces fails the suite.

export const PROJECT_VISION_SOURCE = 'docs/vision.md';

export const PROJECT_VISION = [
  'Kikx is working towards a system that mimics real human thought: the constant',
  'progression, the constant question asking, the constant projecting.',
  'This Vision is the map: it describes the whole destination, not only what is',
  'built today. The Mission is the quest — the part of that map under active work',
  'right now — so the map changes when the destination changes, and the quest when',
  'the focus does.',
  'The destination is a person thinking with a team of minds rather than operating',
  'a chat box: agents carry the work forward, ask when the direction is genuinely',
  'forked, and spend the person\'s attention on judgement instead of on',
  're-explaining and supervising machinery.',
  'The team is part of the destination, not an implementation detail: work is',
  'decomposed into owned pieces, a coordinator holds the plan and is the only one',
  'that speaks into the Inbox, and specialists work the same problem side by side',
  'with their own context and their own record.',
  'A turn is a step, not a product — keep moving, keep asking, keep projecting,',
  'and leave a legible record of why, because a thought process that cannot be',
  're-read cannot be improved.',
  'A person should be able to work entirely out of their Inbox — questions to',
  'answer and milestone updates to read — carried there by their coordinator, so',
  'the Inbox stays signal instead of becoming a feed.',
  'A milestone reaches the Inbox as the summary alone — the highest-signal line an',
  'agent must already write to close a turn — while the whole turn stays in the',
  'session, because the front page is not the archive.',
  'The surface itself stays quiet: the message input carries no Send button and no',
  'STOP button, and the placeholder says "(Enter sends)" so the only thing beside a',
  'person\'s words is a note, not a control.',
  'Stopping belongs to a mind, not to a conversation — each agent\'s brain shows a',
  'STOP, and stopping the one agent is a scalpel while stopping the coordinator',
  'stops the whole team, because a team whose decider has halted must not keep',
  'spending on work nobody can direct.',
  'The window for that brain opens upward, never downward, so it clears both the',
  'icon and the message input beneath it, on a desktop window and on a phone.',
  // Working memory (property 7). Added after the owner supplied the context-rot
  // research: the brief an agent receives must not teach it to fill its window.
  'A mind works from a small, curated memory rather than a full context: recall',
  'degrades as input grows even on simple tasks, so the system compacts well',
  'before the window is full — roughly a third of it by default — while keeping',
  'the full record, so whatever was shed can be found again.',
  'A mind that forgets at the right moment is the goal; one that forgets at an',
  'arbitrary moment is just lossy.',
].join(' ');

// Two labels, deliberately: a reader of the brief must be able to tell a
// declared Vision from the derived project one. The declared label is the
// historical one, unchanged, so existing briefs and their specs still read the
// same way when an agent has set its own Vision.
export const AGENT_VISION_LABEL = 'Vision (the whole project)';
export const DERIVED_VISION_LABEL = `Vision (derived project vision from ${PROJECT_VISION_SOURCE})`;

/**
 * Resolve the Vision a start brief should show.
 *
 * @param {string} declared  the agent record's own `vision` field
 * @param {{ derive?: boolean }} [options] derive=false restores the old
 *   omit-when-empty behaviour, which is kept for briefs that deliberately
 *   carry no project framing (and for the negative control in the spec).
 * @returns {{ text: string, source: 'agent'|'project'|'none', label: string }}
 */
export function resolveBriefVision(declared, options = {}) {
  let own = typeof declared === 'string' ? declared.trim() : '';
  if (own !== '')
    return { text: own, source: 'agent', label: AGENT_VISION_LABEL };
  if (options.derive === false)
    return { text: '', source: 'none', label: '' };
  return { text: PROJECT_VISION, source: 'project', label: DERIVED_VISION_LABEL };
}
