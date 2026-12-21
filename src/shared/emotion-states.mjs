'use strict';

// Emotion registry for the animated status character (replaces the shaking brain).
// 49 states on a 7x7 tile map; the renderer indexes by {row,col}.
// Contract: thinking is the centered default; sleeping is the turn-end state.
// Valence roughly runs left (negative) -> right (positive), arousal top -> bottom.

export const EMOTION_GRID_SIZE = 7;
export const DEFAULT_EMOTION_ID = 'thinking';

// [id, label, emoji, row, col] — row-major; every cell used exactly once.
const RAW_STATES = [
  ['furious',   'Furious',   '😡', 0, 0], ['rage',      'Rage',      '🤬', 0, 1],
  ['panicked',  'Panicked',  '😨', 0, 2], ['terrified', 'Terrified', '😱', 0, 3],
  ['overwhelmed', 'Overwhelmed', '🥵', 0, 4], ['euphoric', 'Euphoric', '🥳', 0, 5],
  ['thrilled',  'Thrilled',  '🤩', 0, 6],

  ['angry',     'Angry',     '😠', 1, 0], ['stressed',  'Stressed',  '😫', 1, 1],
  ['anxious',   'Anxious',   '😰', 1, 2], ['busy',      'Busy',      '🏃', 1, 3],
  ['energized', 'Energized', '⚡', 1, 4], ['laughing',  'Laughing',  '😂', 1, 5],
  ['happy',     'Happy',     '😄', 1, 6],

  ['grumpy',    'Grumpy',    '🙄', 2, 0], ['annoyed',   'Annoyed',   '😤', 2, 1],
  ['worried',   'Worried',   '🥺', 2, 2], ['focused',   'Focused',   '🧐', 2, 3],
  ['playful',   'Playful',   '😜', 2, 4], ['amused',    'Amused',    '😆', 2, 5],
  ['delighted', 'Delighted', '😊', 2, 6],

  ['sad',       'Sad',       '😞', 3, 0], ['gloomy',    'Gloomy',    '😔', 3, 1],
  ['tired',     'Tired',     '😩', 3, 2], ['thinking',  'Thinking',  '🤔', 3, 3],
  ['content',   'Content',   '🙂', 3, 4], ['cheerful',  'Cheerful',  '😁', 3, 5],
  ['pleased',   'Pleased',   '🥰', 3, 6],

  ['crying',    'Crying',    '😭', 4, 0], ['exhausted', 'Exhausted', '😵‍💫', 4, 1],
  ['meh',       'Meh',       '😐', 4, 2], ['calm',      'Calm',      '😌', 4, 3],
  ['hopeful',   'Hopeful',   '🌤️', 4, 4], ['warm',      'Warm',      '🤗', 4, 5],
  ['grateful',  'Grateful',  '🙏', 4, 6],

  ['miserable', 'Miserable', '😖', 5, 0], ['lonely',    'Lonely',    '🫥', 5, 1],
  ['numb',      'Numb',      '😶', 5, 2], ['relaxed',   'Relaxed',   '😎', 5, 3],
  ['cozy',      'Cozy',      '🧣', 5, 4], ['satisfied', 'Satisfied', '✌️', 5, 5],
  ['proud',     'Proud',     '🥇', 5, 6],

  ['drained',   'Drained',   '🪫', 6, 0], ['drowsy',    'Drowsy',    '🌙', 6, 1],
  ['nodding',   'Nodding',   '💤', 6, 2], ['sleeping',  'Sleeping',  '😴', 6, 3],
  ['dreaming',  'Dreaming',  '💭', 6, 4], ['peaceful',  'Peaceful',  '🕊️', 6, 5],
  ['recharging', 'Recharging', '🔌', 6, 6],
];

export const EMOTION_STATES = RAW_STATES.map(([id, label, emoji, row, col]) => ({ id, label, emoji, row, col }));

const BY_ID = new Map(EMOTION_STATES.map((state) => [state.id, state]));

export function emotionById(id) {
  return BY_ID.get(id);
}

// Known single-word moodWords from progress frames map to a state id directly.
// Unknown words fall through to the mood band, then to the default.
const WORD_ALIASES = {
  cranky: 'grumpy', elated: 'euphoric', joyful: 'happy', curious: 'playful',
  confident: 'proud', 'burnt-out': 'drained',
};

/**
 * Map a progress frame's emotion inputs to a state id.
 * - phase 'end' pins the turn-end state: sleeping.
 * - moodWord (exact id or alias) wins when it names a known state.
 * - otherwise the numeric mood band picks a state.
 * - otherwise the centered default: thinking.
 */
export function mapEmotionForMood({ mood, moodWord, phase } = {}) {
  if (phase === 'end')
    return 'sleeping';

  if (typeof moodWord === 'string' && moodWord.trim() !== '') {
    const word = moodWord.trim().toLowerCase();
    const id = WORD_ALIASES[word] ?? word;
    if (BY_ID.has(id))
      return id;
  }

  if (mood != null && mood !== '' && Number.isFinite(Number(mood))) {
    const score = Number(mood);
    if (score <= -2) return 'sad';
    if (score < -1) return 'gloomy';
    if (score >= 2) return 'happy';
    if (score > 1) return 'content';
    return 'meh';
  }

  return DEFAULT_EMOTION_ID;
}
