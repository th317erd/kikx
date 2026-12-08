'use strict';

// Lane definitions for the test runner, kept in a side-effect-free module so
// specs can import the table and assert that the gate really covers every lane.
//
// The reason this table exists at all: the lane globs are disjoint
// (`*-spec.mjs` vs `*-playwright.mjs` vs `*-stagehand.mjs` vs `*-puppeteer.mjs`).
// A gate that names only the first glob reports green while every browser spec
// goes unrun. That is not hypothetical — it happened, repeatedly.

export const LANES = [
  {
    name: 'unit',
    globs: [ 'spec/**/*-spec.mjs' ],
    testTimeout: '30000',
    timeoutMs: 300000,
    // No external service required.
    hermetic: true,
  },
  {
    name: 'ui:playwright',
    globs: [ 'spec/ui/playwright/*-playwright.mjs' ],
    testTimeout: '60000',
    timeoutMs: 300000,
    // Each spec launches its own Chromium against its own fixture server, so
    // node's default concurrency (one worker per core — 16 here) starts sixteen
    // browsers at once and the machine goes to load 20. Specs then miss their
    // 60s budget intermittently: measured 1 failure in 3 lane runs before this,
    // a DIFFERENT spec each time, every one of them green when run solo.
    concurrency: 4,
    // Hermetic: every spec starts its own fixture server and skips itself when
    // Chrome is absent. Deliberately NOT routed through
    // scripts/with-aeordb-token.mjs — that wrapper exits 2 when AeorDB is not
    // listening, which would turn a lane that cannot fail into a lane that
    // cannot run.
    hermetic: true,
  },
  {
    name: 'ui:stagehand',
    globs: [ 'spec/ui/stagehand/*-stagehand.mjs' ],
    testTimeout: '60000',
    timeoutMs: 900000,
    // Keyless Ollama since 2026-11-14 — default ollama/deepseek-v4.1-flash:cloud
    // (owner ruling AFTER side-by-side controls: 11/28 vs MiMo's 7/28; the
    // earlier "use MiMo" pick is superseded) — no credential needed, but each
    // test drives a real browser against ONE shared model endpoint, so cap the
    // fan-out: at Node's default (one-per-CPU) 28 parallel browsers blew every
    // 10s page wait (measured 6/28). 4 keeps waits honest without serializing
    // the lane into the mud.
    concurrency: 4,
    hermetic: false,
  },
  {
    name: 'ui:puppeteer',
    globs: [ 'spec/ui/puppeteer/*-puppeteer.mjs' ],
    testTimeout: '60000',
    timeoutMs: 600000,
    hermetic: false,
    // Same starvation as ui:playwright (432f7b36): one worker per core, each
    // driving its own Chromium. Measured before the cap: two of three lane reds
    // passed solo (mobile drag, clipboard copy), so they were load, not product.
    // 2 was measured too and still flaked (green 3/3 solo, red in the lane), at
    // twice the wall time — so the residue is spec-level timing, not worker count.
    // Kept at 4: fewer flakes than the default and half the runtime of 2.
    concurrency: 4,
  },
  {
    name: 'proof:live-boot',
    // Wraps spec/plugins/live-boot-exit-proof.mjs: real Postgres, real socket.
    // hermetic:false grants the parsed .env.dev per-spawn; under the unit lane
    // the same wrapper SKIPS (proof exit 2 = no DB URL), keeping unit hermetic.
    globs: [ 'spec/plugins/live-boot-exit-proof-spec.mjs' ],
    testTimeout: '240000',
    timeoutMs: 300000,
    hermetic: false,
  },
];

// Running these two is what "the suite" means. The others need live services or
// credentials and are opt-in via --all.
export const DEFAULT_LANE_NAMES = [ 'unit', 'ui:playwright' ];

// Suffixes that mark a file as an executable spec. Any spec file carrying one of
// these but matching no lane glob is invisible to every gate; the lane-coverage
// spec fails in that case rather than letting it rot.
export const SPEC_SUFFIXES = [ '-spec.mjs', '-playwright.mjs', '-stagehand.mjs', '-puppeteer.mjs' ];

export function resolveSelection(argv) {
  if (argv.includes('--all'))
    return new Set(LANES.map((lane) => lane.name));

  let named = argv.filter((argument) => !argument.startsWith('-'));
  if (named.length > 0)
    return new Set(named);

  return new Set(DEFAULT_LANE_NAMES);
}

export function unknownLaneNames(selection) {
  return [ ...selection ].filter((name) => !LANES.some((lane) => lane.name === name));
}
