---
title: Defect B — spec/ui/playwright/plugin-signature-required-playwright.mjs:70 fails at clean HEAD (pre-existing at d838d3dc)
status: current
doc_type: defect-writeup
date: 2026-12-31
---
# Defect B — `required signature mode: the signed fixture loads into the browser, the unsigned twin is refused` fails at same commit

## Symptom

Playwright spec row at `spec/ui/playwright/plugin-signature-required-playwright.mjs:70` fails with a harness-executed browser timeout:

```
✖ required signature mode: the signed fixture loads into the browser, the unsigned twin is refused (10612.676632ms)   [clean run]
    name: 'TimeoutError'
    page.waitForFunction: Timeout 10000ms exceeded
✖ required signature mode: … (11137.817379ms)   [dirty full-suite run]
```

Node summary: clean targeted run **tests 3 / pass 1 / fail 2** overall — this is one of the two failures; playwright lane of the dirty full suite **tests 37 / pass 36 / fail 1** — this is that one failure.

## Exact clone-only repro

```sh
cd /tmp/pulse-suite-attrib-1798756523 && timeout 300 node --test spec/ui/playwright/plugin-signature-required-playwright.mjs
# observed: harness launches, 1 test runs, TimeoutError at ~10.6 s (page.waitForFunction 10000 ms), rc 1
```

Runs inside the clone only (clone HEAD `d838d3dc…`, `node_modules` present — `npm ci --ignore-scripts` completed Phase-1, `NPM_RC=0`).

## Observed vs expected

- **Expected (per spec name):** signed fixture loads into the browser and the unsigned twin is refused, within the 10 s `waitForFunction` bound.
- **Observed:** `page.waitForFunction: Timeout 10000ms exceeded` at ~10.6 s wall. This is **NOT a runnable-error / NOT-RUNNABLE-HERE**: the Playwright harness executed (browser launched, test body ran, timeout fired inside the page) — distinct from an ENOENT/harness-startup failure.
- Attribution row: fails in BOTH dirty full-suite and clean targeted rerun at the identical commit → **PRE-EXISTS-AT-SAME-COMMIT** (same row as Defect A; 0 of 2 observable failures DIRTY-WT-CAUSED).

## Environment stamps

- dirty HEAD = ls-remote HEAD = clean clone HEAD = `d838d3dc0281adbcc2e1923d55c892c720e7704a` (three-way identical, all 40-hex)
- porcelain BEFORE 2026-12-31T15:40:40-07:00 / AFTER 16:15:05-07:00: STAGED=0, identical pair of known foreign entries; no repo file written by any run
- Logs: dirty `f1249e454dc260b7498ce45f70a25159` (719,288 B), clean `d7ea69b312d59fa9e77c3b1c7a6299c5` (8,949 B) — md5-verified by Marie 23:21:38Z

## Stated limits

- 6 of the original Pulse "dirty-8" test names were never persisted (prior ruling); this write-up covers only the 2 currently observable failures.
- Artifact verdict context: current `VERDICT.md` (md5 `7cabcd35…`) attributes **0 of 2** observable failures to the dirty worktree — "PRE-EXISTS-AT-SAME-COMMIT" ≠ "the dirty-run 8 are explained".
- **TimeoutError root cause (environment/browser-timing vs product defect) is UNDIAGNOSED** — labeled untested in both the artifact and here. The 10 s bound and exact fixture behavior were not re-derived; only the run outcome is quoted.
- Known-red status: left as filed by coordinator authority; no source/spec edit proposed here.
