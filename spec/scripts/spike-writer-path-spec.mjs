'use strict';

// C5: the canvas-cards spike benchmark must not overwrite its tracked
// results file inside the repo; writes go to an override path or os.tmpdir().

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';

const BENCHMARK = new URL('../ui/spike/canvas-cards/spike-benchmark-puppeteer.mjs', import.meta.url);

test('the spike benchmark writes results outside the tracked checkout file', async () => {
  const source = await fs.readFile(BENCHMARK, 'utf8');
  assert.doesNotMatch(source, /writeFile\s*\(\s*path\.join\(\s*SPIKE_DIR\s*,\s*['"]spike-results\.json['"]\s*\)/,
    'benchmark must not write spike-results.json under SPIKE_DIR (tracked file)');
  assert.match(source, /KIKX_SPIKE_RESULTS_PATH/, 'an env override documents/selects the output path');
  assert.match(source, /os\.tmpdir\(\)/, 'default output goes to a temp directory, not the repo');
  assert.match(source, /writeFile\s*\(\s*RESULTS_PATH/, 'the benchmark writes to the resolved temp/override path');
});
