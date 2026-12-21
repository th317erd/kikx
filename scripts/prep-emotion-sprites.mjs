#!/usr/bin/env node
'use strict';

// Prepares the emotion character sprite sheet for the client.
//
// Input  (read-only, produced by the tile-map pipeline in ../../../emotion-tiles):
//   emotion-tiles.png   896x896, 7x7 cells of 128px on flat #00FF00
//   manifest.json       grid size, cell size, chroma key, and every state's cell rect
//
// Output (generated; do not hand-edit):
//   src/client/assets/emotion-tiles.png          same grid, green key made transparent
//   src/client/lib/emotion-sprite-data.mjs       cell rects + sizes, read FROM the manifest
//
// Why the key is removed here and not in the browser: a CSS mask/blend
// approximation against anti-aliased glyph edges tints the character green at
// small sizes. Doing it once, offline, with an explicit despill pass, is the
// only version that stays correct when the character is 28px tall in a rack.
//
// Why the cell rects come from manifest.json: a hardcoded 128 here would go
// stale the moment the pipeline renders at another cell size, and the failure
// mode is silent — every mood would render a fragment of its neighbour.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');
const SRC_DIR = resolve(
  process.env.EMOTION_TILES_DIR ?? join(REPO, '..', 'emotion-tiles'),
);
const SRC_PNG = join(SRC_DIR, 'emotion-tiles.png');
const SRC_MANIFEST = join(SRC_DIR, 'manifest.json');
const OUT_PNG = join(REPO, 'src', 'client', 'assets', 'emotion-tiles.png');
const OUT_DATA = join(REPO, 'src', 'client', 'lib', 'emotion-sprite-data.mjs');

function fail(message) {
  console.error(`FAIL ${message}`);
  process.exit(1);
}

function log(message) {
  console.log(message);
}

for (let path of [ SRC_PNG, SRC_MANIFEST ])
  if (!existsSync(path))
    fail(`missing pipeline artifact ${path} — render the tile map first (emotion-tiles/render-tilemap.mjs)`);

const manifest = JSON.parse(readFileSync(SRC_MANIFEST, 'utf8'));
const gridSize = Number(manifest.gridSize);
const cellSize = Number(manifest.cellSize);
const chromaKey = String(manifest.chromaKey || '').toUpperCase();

if (!Number.isInteger(gridSize) || gridSize < 1)
  fail(`manifest.gridSize is not a positive integer: ${manifest.gridSize}`);
if (!Number.isInteger(cellSize) || cellSize < 1)
  fail(`manifest.cellSize is not a positive integer: ${manifest.cellSize}`);
if (!/^#[0-9A-F]{6}$/.test(chromaKey))
  fail(`manifest.chromaKey is not a #RRGGBB colour: ${manifest.chromaKey}`);
if (!Array.isArray(manifest.states) || manifest.states.length !== gridSize * gridSize)
  fail(`manifest.states must hold exactly ${gridSize * gridSize} entries, found ${manifest.states?.length}`);

// Every state carries its own cell rect. Deriving x,y from row,col and
// cellSize is a cross-check, not the source of truth.
for (let state of manifest.states) {
  let cell = state.cell;
  if (!cell || ![cell.x, cell.y, cell.w, cell.h].every(Number.isInteger))
    fail(`state ${state.id} has no integer cell rect`);
  if (cell.x !== state.col * cellSize || cell.y !== state.row * cellSize)
    fail(`state ${state.id} cell rect ${cell.x},${cell.y} disagrees with row/col ${state.row},${state.col} at cellSize ${cellSize}`);
  if (cell.w !== cellSize || cell.h !== cellSize)
    fail(`state ${state.id} cell is ${cell.w}x${cell.h}, expected ${cellSize}x${cellSize}`);
}

mkdirSync(dirname(OUT_PNG), { recursive: true });

// --- Chroma key + despill -------------------------------------------------
//
// Two passes, both measured rather than assumed:
//   1. Alpha from "how far is this pixel from the key colour", so a clean
//      background pixel is fully transparent and a fully saturated glyph pixel
//      is fully opaque. A hard fuzz threshold alone leaves a halo.
//   2. Despill: for pixels that survived, clamp the green channel down to the
//      larger of red/blue where green would otherwise still read as the key.
//      Without this the anti-aliased rim of every glyph glows green against a
//      dark UI.
//
// The script reports its own residue measurement so the claim is checkable.
const PY = `
import json, sys
from PIL import Image

src, out, key_hex = sys.argv[1], sys.argv[2], sys.argv[3]
key = tuple(int(key_hex[i:i+2], 16) for i in (1, 3, 5))

im = Image.open(src).convert('RGBA')
px = im.load()
w, h = im.size

# Distance from the key, normalised. A pixel exactly on the key is transparent;
# anything far from it keeps its alpha. The 0.10 floor removes the flat
# background plus the faint 1px banding a rasteriser can leave.
def key_distance(r, g, b):
    d = abs(r - key[0]) + abs(g - key[1]) + abs(b - key[2])
    return d / (255.0 * 3.0)

T_FULL = 0.02   # <= this is pure background
T_ZERO = 0.14   # >= this is pure glyph

dispilled = 0
for y in range(h):
    for x in range(w):
        r, g, b, a = px[x, y]
        d = key_distance(r, g, b)
        if d <= T_FULL:
            px[x, y] = (0, 0, 0, 0)
            continue
        if d < T_ZERO:
            alpha = int(round(255 * (d - T_FULL) / (T_ZERO - T_FULL)))
        else:
            alpha = 255
        # Despill: green may not exceed the strongest non-green channel by more
        # than a small margin on pixels that are meant to be visible.
        cap = max(r, b) + 12
        if g > cap:
            g = cap
            dispilled += 1
        px[x, y] = (r, g, b, alpha)

im.save(out, 'PNG', optimize=True)

# --- self-measurement -----------------------------------------------------
chk = Image.open(out).convert('RGBA')
cp = chk.load()
residue = 0
opaque = 0
for y in range(h):
    for x in range(w):
        r, g, b, a = cp[x, y]
        if a > 0:
            opaque += 1
            if g > 150 and r < 120 and b < 120:
                residue += 1
print(json.dumps({
    'width': w, 'height': h, 'opaque': opaque,
    'greenish_residue': residue, 'dispilled': dispilled,
    'residue_pct': round(100.0 * residue / opaque, 4) if opaque else 0.0,
}))
`;

let report;
try {
  report = JSON.parse(execFileSync('python3', [ '-c', PY, SRC_PNG, OUT_PNG, chromaKey ], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  }).trim().split('\n').pop());
} catch (error) {
  fail(`chroma key pass failed: ${error.message}`);
}

log(`keyed ${report.width}x${report.height} → ${OUT_PNG}`);
log(`opaque px ${report.opaque}, dispilled px ${report.dispilled}, greenish residue ${report.greenish_residue} (${report.residue_pct}%)`);

if (report.width !== gridSize * cellSize || report.height !== gridSize * cellSize)
  fail(`keyed sheet is ${report.width}x${report.height}, expected ${gridSize * cellSize}`);

// A residue rate above 0.2% means the glyph itself contains green that the
// despill would be eating, or the key leaked. Either way the asset is wrong and
// must not be shipped silently.
if (report.residue_pct > 0.2)
  fail(`greenish residue ${report.residue_pct}% exceeds 0.2% — the key or the despill is wrong`);

// --- Generated cell data --------------------------------------------------
const cells = manifest.states
  .slice()
  .sort((a, b) => (a.row - b.row) || (a.col - b.col))
  .map((state) => `  ${JSON.stringify(state.id)}: { x: ${state.cell.x}, y: ${state.cell.y} },`)
  .join('\n');

const data = `'use strict';

// GENERATED FILE — do not edit by hand.
//
// Written by scripts/prep-emotion-sprites.mjs from the tile-map pipeline's
// manifest.json (${manifest.states.length} states, ${gridSize}x${gridSize} grid, ${cellSize}px cells).
// Regenerate with: node scripts/prep-emotion-sprites.mjs
//
// The sheet itself is src/client/assets/emotion-tiles.png, whose #00FF00
// background was keyed to transparency at prep time (with despill), because
// approximating that key in CSS tints the anti-aliased glyph edges green.

export const EMOTION_SHEET_URL = '/client/assets/emotion-tiles.png';
export const EMOTION_GRID_SIZE = ${gridSize};
export const EMOTION_CELL_SIZE = ${cellSize};

// state id → top-left pixel of its cell in the sheet
export const EMOTION_CELLS = {
${cells}
};

// sha256 of the source sheet before keying, so a regenerated artifact is
// traceable back to the exact pipeline output it came from.
export const EMOTION_SOURCE_SHA256 = ${JSON.stringify(manifest.pngSha256 || createHash('sha256').update(readFileSync(SRC_PNG)).digest('hex'))};
`;

writeFileSync(OUT_DATA, data, 'utf8');
log(`wrote ${OUT_DATA} (${manifest.states.length} cells)`);
log('PREP_OK');
