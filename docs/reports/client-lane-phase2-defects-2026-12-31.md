---
title: Client-lane Phase 2 defect report — AEOR rule violations and spec-suite results
status: current (investigation complete; findings recorded — no source edits made)
doc_type: report
audience: [developers, maintainers]
---

# Client-lane Phase 2 defect report — AEOR rule violations and spec-suite results

- **Requested by:** coordinator (Zav), Phase-2 client lane, 2026-12-31
- **Type:** defects / hygiene / test evidence — client
- **Severity:** mixed — findings range from framework-rule violations (innerHTML-in-connectedCallback) to a11y gaps (reduced-motion) to named spec failures (3 tests across 2 browser lanes); no exploitability or user-visible breakage claimed beyond the named failures
- **Environment stamp:** measured 2026-12-31T23:29Z → 2027-01-01T01:20Z, HEAD `d838d3dc0281adbcc2e1923d55c892c720e7704a`; read-only investigation — zero spec/source edits, my only write is this report file (porcelain evidence in §F)
- **Status:** investigation complete. All claims below are backed by exec frames cited inline; inferences are labeled as inference; unexaminable items are labeled could-not-look. Draft only — coordinator holds the repo write (no git add/commit/push performed).

## A. Framework-rule violations (measured, file:line)

### A1. `innerHTML` assignment inside `connectedCallback` (rule: never)

Both sites assign a static template constant through `innerHTML` on first connection, guarded by `_initialized`:

- `src/client/components/kikx-thinking-panel.mjs:83` — `this.innerHTML = TEMPLATE_HTML;` (read-back `proc-924d2ef111b1af7b`, lines 75–90)
- `src/client/components/kikx-typing-indicator.mjs:37` — `this.innerHTML = TEMPLATE_HTML;` (same frame, lines 30–42)
- `src/client/components/kikx-thinking-panel.mjs:146` — `tip.innerHTML = TIP_HTML;` (same frame, lines 140–150)

Full `innerHTML` census (exec `proc-493bef4da38932a0`): 4 code sites + 1 comment. Explicit non-example: `src/client/lib/markdown-renderer.mjs:145` uses `template.innerHTML` (detached `<template>`, not a connected callback) followed by `sanitizeRenderedNode` — sanitized, and not the rule in question. Repro/evidence: grep output-file for `innerHTML` over `src/client` returned exactly the sites above (list in `proc-493bef4da38932a0`); each site's context read verbatim. Exploitability is NOT indicated — inputs are static constants — the finding is the literal rule violation plus the `:146` dynamic-context risk if `TIP_HTML` ever derives from data.

### A2. `prefers-reduced-motion` gaps (a11y rule)

Measured over `src/client/styles/*.css` (exec `proc-0FC88A3F8D207BB2`): exactly 14 files contain `animation:`/`transition:`; exactly 3 contain no `prefers-reduced-motion` block:

- `src/client/styles/topbar-unified.css`
- `src/client/styles/questions-inbox.css`
- `src/client/styles/app-composer.css`

Repro: for each file from `grep -l 'animation:\|transition:'`, `grep -q prefers-reduced-motion` fails on exactly these three (both directions of the count re-run: 14 present, 3 missing).

### A3. Inline style assignments (styling rule: styles belong in CSS)

10 assignment sites (exec `proc-c40c384b4bcdccce`, pattern `.style.<prop> =`):

- `src/client/lib/emotion-sprite.mjs:80-83` (4 assignments)
- `src/client/components/kikx-thinking-panel.mjs:343-344`
- `src/client/components/kikx-app.mjs:728` — `cssText` visually-hidden idiom (legitimate a11y pattern; noted, not flagged as defect)
- `src/client/components/kikx-frame-quick-actions.mjs:162-164`
- `src/client/lib/view-transition.mjs:24`

### A4. Listener disposal on rebuild — INFERENCE, not proven

Measured fact (exec `proc-e7f4c2fa99da7254`): 23 files under `src/client` contain `addEventListener` with no in-file cleanup marker (`disconnectedCallback|removeEventListener|__bindings`); full list in that frame, count=23. Counter-example proving the census is not itself a defect list: `src/client/components/composer-keyboard.mjs:34` registers listeners that the `:20` comment shows are returned to the caller for removal (read `proc-c5eed36ec4a47079`). **Inference:** some subset may leak listeners across rebuilds; per-file leak status was NOT proven and needs a live rebuild trace. Sample candidate: `src/client/components/kikx-session-grid.mjs:264` (no in-file cleanup).

## B. Rules verified CLEAN (grep RC=1 = zero hits; exec `proc-8a072c5bd8a736d7`)

- R1 `tag()()` finalization misuse → GREP_RC=1 (0 hits)
- R5 generic `.attr(` → GREP_RC=1 (0 hits)
- R6 static `textContent('` misuse → GREP_RC=1 (only a warning comment at `src/client/components/kikx-statusbar.mjs:100`)
- R4 uppercase event names in `addEventListener` → GREP_RC=1 (0 hits)
- R7 `setAttribute(..., true|false)` boolean-as-string → GREP_RC=1 (0 hits)
- R2 `.build(document)` discipline: census `.build(document)` 89, `ownerDocument` 10, `resolveDocument(app)` 3, `doc` 2; **bare `.build()` = 0 code hits** (sole textual match `src/client/components/kikx-question-frame.mjs:405` is a comment — `proc-493bef4da38932a0`)
- R3 boolean-as-child: single `&&` in DSL child position (`src/client/components/kikx-settings-plugins-section.mjs:190`) is a full ternary — safe; 12 `? : null` idiom sites
- R7b ReactiveState top-level-only: only 2 instantiations (`src/client/state/kikx-state.mjs:70`, `src/client/tool-renderers/tool-use-base.mjs:19`); rule documented at `questions-state.mjs:583`, `system-settings-plugins.mjs:78`, `kikx-settings-plugins-section.mjs:293`, `kikx-navigation.mjs:64`; `state/*.push` hits are local non-reactive arrays — no violation found
- R12 `focus-visible` present (52 hits); R14 alt text: the only dynamic `<img>` is `src/client/components/kikx-ocr-frame.mjs:119` with `alt` at `:121` (read `4B25435D18C01BE2`); zero `<img>` in templates

Instrument note: the first clean-check batch piped `grep | head`, so RC=0 reflected `head`, not grep. Every clean claim above was re-run with the grep RC written to a file first; only those re-runs are cited.

## C. Could-not-look (explicitly NOT claimed)

- **WCAG contrast ratios** — no contrast tool run; only a hex-color census exists (`proc-493bef4da38932a0`). No pass/fail claimed.
- **Keyed focus-restore behavior** — requires a live rebuild trace not performed. No claim.
- **Vendor AEOR tree** — physically absent from the repo (`find` returns only `src/client/lib/aeor-ui.mjs`; `vendor/` and `public/vendor/` do not exist — `proc-526a542a8fa52d7d`, `proc-e67a62fe091c68aa` RC=1 on `readlink`); runtime resolution candidates at `src/server/aeor-components-root.mjs:16-21`. Framework behavior was audited through the re-export shim (`src/client/lib/aeor-ui.mjs:7-16`, read `7565B3CE4E7E6DCD`), not the vendored source.

## D. Spec-suite results (verbatim counts + exit codes; read first-party)

| Lane | Command (bound) | RC | tests | pass | fail | skipped |
|---|---|---|---|---|---|---|
| spec/client | `timeout 300 node --test 'spec/client/*-spec.mjs'` | **0** | 1638 | 1638 | 0 | 0 |
| spec/ui/playwright | `timeout 120 node --env-file-if-exists=.env.dev --test --test-timeout=60000 'spec/ui/playwright/*-playwright.mjs'` | **1** | 37 | 35 | 2 | 0 |
| spec/ui/stagehand | same form, `'*-stagehand.mjs'` | **0** | 25 | 25 | 0 | 0 |
| spec/ui/puppeteer | same form, `'*-puppeteer.mjs'` | **1** | 77 | 76 | 1 | 0 |

Evidence: client counts from stored output `EF7C88B2E0B1AD46` (`proc-24e4a1ad75972486`); lane batch `proc-bae8ff1902b6d639` (output `0BC6CDD8F0C6BA06`, RC_playwright=1 / RC_stagehand=0 / RC_puppeteer=1); all three lane logs re-read for `ℹ tests/pass/fail` lines by `proc-6bbefe1e9b1504bd` (corrected grep pattern — the original `^# tests` pattern missed node's `ℹ`-prefixed summary lines). Stagehand ran green twice (`/tmp/warden-stagehand.log` + `stagehand2.log`, re-run `proc-8435cc8f8f9caa42`).

**Named failures:**

1. playwright `required signature mode: the signed fixture loads into the browser, the unsigned twin is refused` — `page.waitForFunction: Timeout 10000ms exceeded` at `spec/ui/playwright/plugin-signature-required-playwright.mjs:116` (TimeoutError; log `/tmp/warden-playwright.log`)
2. playwright coordinator-stop-cascade spec — `locator.hover` 3s timeout (second of the 2 fails, same log)
3. puppeteer `scrollview-identity-puppeteer.mjs:43` — `page.goto` Navigation timeout 30000ms; the stack resolves `puppeteer-core` from **`../kikx2/node_modules`** (`.../kikx2/node_modules/puppeteer-core/lib/esm/...`) — cross-workspace dependency: this repo has no own puppeteer install, so the lane's behavior depends on a sibling checkout (log `/tmp/warden-puppeteer.log`)

**Not run, with why:** `spec/ui/scrollview-testbed/` and `spec/ui/spike/**` — harness/fixture trees with no `*-spec.mjs`/`*-lane.mjs` entry points (inventory `proc-8435cc8f8f9caa42`); `spec/client/render-mutate-{shell-harness,support}.mjs` — helper modules, 0 `node:test`/`test(` matches (counted, contribute nothing of their own; imported within the 1638 run).

## E. Recommended next actions (not executed — coordinator's call)

1. Replace the three `connectedCallback` innerHTML sites with the framework's element builders (A1).
2. Add `prefers-reduced-motion` blocks to the three CSS files (A2).
3. Triage the 23-file disposal census with a live rebuild trace; promote confirmed leaks from inference (A4).
4. Fix or quarantine the 3 named spec failures (D); decide whether the puppeteer lane should declare its sibling-checkout dependency explicitly.

## F. Porcelain ledger (correction of an earlier claim)

My earlier "porcelain EMPTY (PORCH_RC=0)" claim in the spec-runs todo used a `git status | head` pipeline, so the RC reflected `head`, not git — the claim was not sound and is withdrawn here. Direct re-measurement at report time: porcelain shows exactly 3 entries — `?? docs/reports/client-lane-phase2-defects-2026-12-31.md` (mine, this file), ` M spec/ui/spike/canvas-cards/spike-results.json` and `?? MEMORY-2026-12-28.md` (NOT mine: neither was written by any command in this lane — the spec runs executed only the `spec/client` + `spec/ui/{playwright,stagehand,puppeteer}` globs, never `spec/ui/spike`, and no command in this lane writes `MEMORY-*`; mtimes to be recorded by the coordinator check). No spec file was edited by this lane: `git diff --stat -- spec/` shows exactly one entry — `spec/ui/spike/canvas-cards/spike-results.json` (42+/42-) with mtime `2026-12-30 14:42:16 -0700`, which PREDATES this lane's first command (2026-12-31T23:28:47Z = 16:28 local); `MEMORY-2026-12-28.md` carries mtime `2026-12-28 09:29:16 -0700`, likewise predating the lane. Both pre-existing porcelain entries are therefore not mine — attribution by mtime, measured in `proc-7a0bbeb1c694559d`. The only file this lane wrote is this report (created 2027-01-01T01:21Z).
