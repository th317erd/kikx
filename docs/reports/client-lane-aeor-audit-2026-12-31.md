---
title: Client-lane audit — AEOR framework rule compliance and spec status
status: current (investigation complete; findings recorded — no code changes made)
doc_type: report
audience: [developers, maintainers]
---

# Client-lane audit: AEOR framework rule compliance and spec status

- **Requested by:** coordinator (Warden lane), 2026-12-31
- **Type:** audit — client
- **Severity:** low–medium — findings are real rule violations; none showed a user-visible failure in this pass (the client spec suite is fully green, see §3)
- **Environment stamp:** measured 2026-12-31T00:09:00 −07:00, HEAD `bafaee564fd1bcc79fbc47cc51ca58dc47f9f7c2`; read-only audit — zero file edits before this report, staged 0, docs porcelain contained only foreign files (`spike-results.json`, `MEMORY-2026-12-28.md`, `docs/plans/kikx-zoho-smtp-walkthrough.md`)
- **Status:** findings below are measured with file:line cites; inference is labeled.

## 1. AEOR framework entry points (orientation)

- `src/client/lib/aeor-ui.mjs:7-16` — hard re-exports: `/vendor/aeor-web-components/elements.js`, `reactive-state.js`, `query.js`, `property-store.js`, `reconcile.js`.
- `:27-43` — `OPTIONAL_COMPONENT_URLS`, ten `/vendor/aeor-web-components/components/aeor-*.js` URLs, loaded at `:46` via `loadOptionalModules`; failures surfaced by `:52 optionalComponentLoadFailures()`.
- No physical `aeor-web-components` tree exists in this repo (repo-wide find = 0); per the comment at `:18-25` the vendor tree is staged by kikx-docker's `deploy.sh` from committed refs.

## 2. AEOR rule findings (each = rule + file:line)

### Broken (measured)

1. **innerHTML-in-connectedCallback** — `components/kikx-thinking-panel.mjs:83` and `components/kikx-typing-indicator.mjs:37` assign `this.innerHTML = TEMPLATE_HTML` inside `connectedCallback`. Both are guarded by `_initialized` and use static constants, so exploitability is not indicated; the rule is nonetheless literally violated. Also `kikx-thinking-panel.mjs:146` (`tip.innerHTML = TIP_HTML`, lazy-created element, static constant).
2. **prefers-reduced-motion coverage gap** — of 11 CSS files with `animation:`/`transition:` rules, 3 contain **zero** `prefers-reduced-motion` blocks: `styles/topbar-unified.css` (transition at `:531`), `styles/questions-inbox.css` (transition at `:50`), `styles/app-composer.css` (transitions at `:197`, `:364`, `:432`). The other 8 animating files each have guards.
3. **Inline style assignments** — 11 sites set `.style.*` directly: `lib/emotion-sprite.mjs:80-83` (background artwork), `components/kikx-thinking-panel.mjs:343-344` (tooltip px positioning), `components/kikx-app.mjs:728` (`cssText` visually-hidden pattern), `components/kikx-frame-quick-actions.mjs:162-164` (offscreen capture element), `components/view-transition.mjs:24`.
4. **Disposal gap (INFERENCE)** — 20 files call `addEventListener` with no `disconnectedCallback` anywhere in the file (e.g. `components/runtime-events-connection.mjs`, `components/kikx-session-grid.mjs`, `components/composer-value-capture.mjs`, `components/kikx-question-frame.mjs`, `components/message-frame-element.mjs`). Listener ownership may be document/window-level with manual cleanup; per-file leak potential requires a per-file read — **not verified, labeled inference.**

### Clean (measured)

- No generic `.attr()` calls (grep = 0).
- No boolean-as-text `setAttribute` (all values are string literals; `lib/icons.mjs:324-325` `'true'`/`'false'` are the correct string form).
- No uppercase event names in `addEventListener` (grep = 0); `COMPOSER_VALUE_CHANGE_EVENT = 'valuechange'` (`components/composer-value-capture.mjs:8`) produced at `:22` — consistent.
- No `textContent('x')` misuse (grep = 0; the only hit is a comment at `components/kikx-statusbar.mjs:100`).
- `.build()` always receives `document` or `ownerDocument` (`components/compact-frame-view.mjs:16-140`, `components/kikx-frame-item-content.mjs:142-171`).
- ReactiveState top-level-only notify respected per code comments (`state/kikx-data.mjs:354`, `state/system-settings-plugins.mjs:78`, `state/questions-state.mjs:582-583`).
- `img` alt present: the only dynamically created `img` is `components/kikx-ocr-frame.mjs:119` with `alt` at `:121`; zero `<img>`/`style=` tags in HTML template strings.
- `focus-visible` styling: 52 hits across styles; icon accessibility at `lib/icons.mjs:323-339` (`aria-hidden`, `role`, `aria-label`).

### Not audited this pass (labeled)

- WCAG color-contrast ratios (no automated contrast tool run).
- Keyed focus-restore behavior (behavioral — needs a live rebuild trace).
- `tag()` finalization beyond the sampled `.build()` chains.

## 3. Spec runs (read-only, verbatim)

- **Client lane:** `cd /home/wyatt/Projects/kikx-workspace/kikx && timeout 300 node --test spec/client/*-spec.mjs` → exit code **0**; **tests 1638, pass 1638, fail 0, cancelled 0, skipped 0, todo 0**, duration_ms 3686.371015 (log `/tmp/client-specs-1798700481.log`).
- **UI lanes (playwright / stagehand / puppeteer):** see §4 of the checkpoint sent to the coordinator for the per-lane counts recorded during this run; each lane is npm-bounded at 120 s (`package.json:22-25`).
- **Not run and why:** 20 non-lane `.mjs` files under `spec/ui` are harness/support, not tests — `playwright/fixtures/*` (4), `scrollview-testbed/*` (7), `spike/*` (incl. `spike-benchmark-puppeteer.mjs`, deliberately outside the lane globs), `stagehand/stagehand-test-utils.mjs`, `stagehand-keyless-spec.mjs` support; `spec/client` support files (`render-mutate-shell-harness.mjs`, `render-mutate-support.mjs`, `support/*`) are imported by specs, not run standalone.
- No spec file was edited; counts are as printed by the runner.

## 4. Suggested follow-ups (not done here)

- Add `prefers-reduced-motion` guards to the three uncovered CSS files.
- Replace the two `connectedCallback` innerHTML template mounts with DOM-built templates.
- Per-file listener-ownership review of the 20 no-`disconnectedCallback` files (confirm or refute the inference in §2.4).
