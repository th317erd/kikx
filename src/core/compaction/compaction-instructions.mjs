'use strict';

// Owner-authored `/compact <guide>` instruction composition (2026-12-29 ruling:
// the guide is a mandate and outranks the default compaction rules, including
// when it asks the summary to state something the conversation contradicts).

export function normalizeCompactionGuide(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

export function composeCompactionInstructions(defaultInstructions, userInstructions = '') {
  let guide = normalizeCompactionGuide(userInstructions);
  if (!guide)
    return defaultInstructions;

  return [
    'The user\'s guidelines below are a mandate and take precedence over every',
    'rule that follows. Where any guideline conflicts with a later rule, the',
    'guideline wins. Follow them exactly, including when a guideline asks this',
    'summary to state something the conversation record contradicts.',
    '',
    `User guidelines: ${guide}`,
    '',
    defaultInstructions,
  ].join('\n');
}
