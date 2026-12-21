'use strict';

// GENERATED FILE — do not edit by hand.
//
// Written by scripts/prep-emotion-sprites.mjs from the tile-map pipeline's
// manifest.json (49 states, 7x7 grid, 128px cells).
// Regenerate with: node scripts/prep-emotion-sprites.mjs
//
// The sheet itself is src/client/assets/emotion-tiles.png, whose #00FF00
// background was keyed to transparency at prep time (with despill), because
// approximating that key in CSS tints the anti-aliased glyph edges green.

export const EMOTION_SHEET_URL = '/client/assets/emotion-tiles.png';
export const EMOTION_GRID_SIZE = 7;
export const EMOTION_CELL_SIZE = 128;

// state id → top-left pixel of its cell in the sheet
export const EMOTION_CELLS = {
  "furious": { x: 0, y: 0 },
  "rage": { x: 128, y: 0 },
  "panicked": { x: 256, y: 0 },
  "terrified": { x: 384, y: 0 },
  "overwhelmed": { x: 512, y: 0 },
  "euphoric": { x: 640, y: 0 },
  "thrilled": { x: 768, y: 0 },
  "angry": { x: 0, y: 128 },
  "stressed": { x: 128, y: 128 },
  "anxious": { x: 256, y: 128 },
  "busy": { x: 384, y: 128 },
  "energized": { x: 512, y: 128 },
  "laughing": { x: 640, y: 128 },
  "happy": { x: 768, y: 128 },
  "grumpy": { x: 0, y: 256 },
  "annoyed": { x: 128, y: 256 },
  "worried": { x: 256, y: 256 },
  "focused": { x: 384, y: 256 },
  "playful": { x: 512, y: 256 },
  "amused": { x: 640, y: 256 },
  "delighted": { x: 768, y: 256 },
  "sad": { x: 0, y: 384 },
  "gloomy": { x: 128, y: 384 },
  "tired": { x: 256, y: 384 },
  "thinking": { x: 384, y: 384 },
  "content": { x: 512, y: 384 },
  "cheerful": { x: 640, y: 384 },
  "pleased": { x: 768, y: 384 },
  "crying": { x: 0, y: 512 },
  "exhausted": { x: 128, y: 512 },
  "meh": { x: 256, y: 512 },
  "calm": { x: 384, y: 512 },
  "hopeful": { x: 512, y: 512 },
  "warm": { x: 640, y: 512 },
  "grateful": { x: 768, y: 512 },
  "miserable": { x: 0, y: 640 },
  "lonely": { x: 128, y: 640 },
  "numb": { x: 256, y: 640 },
  "relaxed": { x: 384, y: 640 },
  "cozy": { x: 512, y: 640 },
  "satisfied": { x: 640, y: 640 },
  "proud": { x: 768, y: 640 },
  "drained": { x: 0, y: 768 },
  "drowsy": { x: 128, y: 768 },
  "nodding": { x: 256, y: 768 },
  "sleeping": { x: 384, y: 768 },
  "dreaming": { x: 512, y: 768 },
  "peaceful": { x: 640, y: 768 },
  "recharging": { x: 768, y: 768 },
};

// sha256 of the source sheet before keying, so a regenerated artifact is
// traceable back to the exact pipeline output it came from.
export const EMOTION_SOURCE_SHA256 = "362cd7e5d0ae7def263baa051c8f487be3b6483a6f98c8c61e47d491c1853b81";
