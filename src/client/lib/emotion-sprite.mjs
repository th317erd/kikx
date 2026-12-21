'use strict';

// state id → CSS that paints exactly that cell of the character sheet.
//
// The sheet is one PNG of all 49 states in a 7x7 grid, so the browser downloads
// one image instead of forty-nine. Showing a cell therefore means scaling the
// whole sheet by the grid size and shifting it by the cell's offset — the
// percentages below are that arithmetic, written in the units CSS wants.
//
// Every number comes from emotion-sprite-data.mjs, which is generated from the
// pipeline manifest. Nothing here may hardcode 128 or 7: a mismatch between this
// arithmetic and the asset's real geometry puts a fragment of a neighbouring
// mood in the character's box, and it looks like an art bug rather than a bug.

import {
  EMOTION_CELLS,
  EMOTION_CELL_SIZE,
  EMOTION_GRID_SIZE,
  EMOTION_SHEET_URL,
} from './emotion-sprite-data.mjs';
import { DEFAULT_EMOTION_ID } from '../../shared/emotion-states.mjs';

// A state id that is not in the sheet would paint an empty box (the sprite would
// sit outside the image), so unknown ids resolve to the default face instead.
export function resolveEmotionID(stateID) {
  let id = typeof stateID === 'string' ? stateID.trim() : '';
  if (id && Object.hasOwn(EMOTION_CELLS, id))
    return id;
  return DEFAULT_EMOTION_ID;
}

export function emotionCell(stateID) {
  return EMOTION_CELLS[resolveEmotionID(stateID)];
}

export function emotionSpriteStyle(stateID) {
  let cell = emotionCell(stateID);
  if (!cell)
    return null;

  // background-size scales the sheet so that ONE cell fills the element box.
  // With G cells across, the sheet renders G*100% wide.
  let backgroundSize = `${EMOTION_GRID_SIZE * 100}% ${EMOTION_GRID_SIZE * 100}%`;

  // background-position places that cell. The element shows a window one cell
  // wide, so the offset range is (G-1)*100% of the element width; the cell's
  // index within the grid maps linearly onto it.
  let maxOffset = EMOTION_GRID_SIZE - 1;
  let xPercent = maxOffset === 0 ? 0 : -(cell.x / EMOTION_CELL_SIZE) * (100 / maxOffset);
  let yPercent = maxOffset === 0 ? 0 : -(cell.y / EMOTION_CELL_SIZE) * (100 / maxOffset);

  return {
    backgroundImage: `url("${EMOTION_SHEET_URL}")`,
    backgroundSize,
    backgroundPosition: `${formatPercent(xPercent)} ${formatPercent(yPercent)}`,
    backgroundRepeat: 'no-repeat',
  };
}

function formatPercent(value) {
  let rounded = Math.round(value * 10000) / 10000;
  // Avoid "-0%" in generated CSS.
  if (Object.is(rounded, -0) || rounded === 0)
    return '0%';
  return `${rounded}%`;
}

// Applies the sprite for `stateID` to an element, and records which state it is
// showing so the DOM is inspectable (the spec reads this, and so can a person
// debugging a stuck character).
export function applyEmotionSprite(element, stateID) {
  if (!element)
    return '';

  let resolved = resolveEmotionID(stateID);
  let style = emotionSpriteStyle(resolved);
  if (!style)
    return '';

  element.style.backgroundImage = style.backgroundImage;
  element.style.backgroundSize = style.backgroundSize;
  element.style.backgroundPosition = style.backgroundPosition;
  element.style.backgroundRepeat = style.backgroundRepeat;
  element.dataset.emotion = resolved;
  return resolved;
}
