'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// Owner bug (2026-12-01 screenshot, red annotation): "Filter menu is BEHIND
// messages." The frame-filter panel is `position:absolute; z-index:30`, but it
// lives inside `.kikx-topbar__search-group`, which on desktop is positioned
// with `transform: translate(-50%,-50%)` and NO z-index — a stacking context
// ranked at auto(0). Hovered message cards take `z-index: 2` in a higher
// layer, so the whole group (panel included) paints UNDER the cards. Same
// defect family as the documented "thinking indicator buried under the
// composer" dock bug: the fix is to rank the CONTEXT, not the panel.

const TOPBAR_CSS = fs.readFileSync(
  fileURLToPath(new URL('../../src/client/styles/topbar-unified.css', import.meta.url)),
  'utf8',
);

function searchGroupZIndexes(css) {
  let values = [];
  let ruleRe = /\.kikx-topbar__search-group[^{}]*\{([^}]*)\}/g;
  let match;
  while ((match = ruleRe.exec(css)) !== null) {
    let z = /z-index:\s*(\d+)/.exec(match[1]);
    if (z)
      values.push(Number(z[1]));
  }
  return values;
}

function frameHoverZIndex(css) {
  let match = /\.kikx-frame:hover[^{}]*\{([^}]*)\}/.exec(css);
  if (!match)
    return null;
  let z = /z-index:\s*(\d+)/.exec(match[1]);
  return z ? Number(z[1]) : null;
}

test('the search-group context ranks above message cards so its panels paint over them', () => {
  let zValues = searchGroupZIndexes(TOPBAR_CSS);
  assert.ok(zValues.length >= 1, 'a z-index rule for .kikx-topbar__search-group must exist in topbar-unified.css');
  assert.ok(Math.max(...zValues) >= 40, `search-group z-index must clear the card layers (hover cards use z-index 2); got ${JSON.stringify(zValues)}`);
});

test('the ranking is genuinely above the card hover layer (cross-file contract)', () => {
  let dir = new URL('../../src/client/styles/', import.meta.url);
  let cardCss = '';
  for (const file of fs.readdirSync(fileURLToPath(dir))) {
    if (file.endsWith('.css'))
      cardCss += fs.readFileSync(fileURLToPath(new URL(file, dir)), 'utf8') + '\n';
  }
  let hover = frameHoverZIndex(cardCss);
  let group = Math.max(...searchGroupZIndexes(TOPBAR_CSS));
  if (hover !== null)
    assert.ok(group > hover, `search-group (${group}) must beat .kikx-frame:hover (${hover})`);
});
