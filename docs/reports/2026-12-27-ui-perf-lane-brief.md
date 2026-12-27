# UI performance lane — measurement brief and named suspects

**Status:** handoff brief (read-only audit). Written by Kestrel (client/UI lane) for the
browser/UI sub-session Zav is standing up. Nothing here is a fix; it is a starting
target list plus a measurement protocol so the new lane does not re-hunt cleared ground
or mistake instrumentation for a defect.

**Tree stamp:** HEAD `9bb039651e0e0816f39270213da05253d830e247`, measured
`2026-12-27T14:06:58-07:00` (`date -Is`). All `file:line` below read from that tree.

**Stamp re-validated** at `2026-12-27T14:08:21-07:00`: HEAD advanced to
`469994d234917485e33125c2eb38c7e6ab7eeb0e` (*"docs: add 2026-12-27 debug findings index
and four lane reports"*). `git diff --name-only 9bb03965..469994d2 | grep -E '^src/|^spec/'`
returns **nothing** — that commit is 7 docs files, 1,729 insertions, zero source or spec
change. Every citation in this brief therefore remains valid at `469994d2`. If a future
commit touches `src/client`, re-verify before trusting these line numbers.

> **Serving-process warning (carry this into every browser claim).** Two dev servers
> exist in this checkout: `:3001` (PID 302056) and `:3002` (PID 273784), and **neither
> serves current HEAD**. Any browser measurement must name process, port, and the commit
> that process loaded. A number from an unverified server is not evidence about this
> tree. (Finding S3 of the server lane.)

---

## 0.1 First-party corrections to this brief (measured by Pulse)

Measured in headless chromium against the hermetic fixture server. These **correct three
premises below** — read this before trusting §P1–§P3.

Context: HEAD `469994d2`; repo `/home/wyatt/Projects/kikx-workspace/kikx`
(`git diff --name-only 9bb03965..469994d2 | grep -E '^src/|^spec/'` is empty, confirming the
section above); chrome `/opt/google/chrome/chrome`; fixture via `startStagehandUIServer`
(`spec/ui/stagehand/stagehand-test-utils.mjs:325`, auth double at `:355-356`).

### C1. `?scrolllog=0` is NOT a sufficient control for the logger (corrects §1 step 5)

Three arms on one fixture: default → `loggerEnabled=true`; `?scrolllog=0` →
`loggerEnabled=false` **but `scrollTop` and `scrollTo` still patched**; `?scrolllog=1` → true.
Source agrees: `src/client/lib/scroll-debug-logger.mjs:291-302` — `install()` unconditionally
calls `installSetterTrap()` (`:296`), `wrapMethod` for `scrollTo`/`scrollBy`/`scrollIntoView`
(`:297-299`) and `installListeners()` (`:300`); `loggerEnabled()` (`:295`) gates only
`record()` and `installObservers()` (`:301-302`). So `?scrolllog=0` silences recording; it does
**not** remove the `Element.prototype` patch. A "no difference" result from that arm does not
clear P3.

### C2. The frame item is a tag, not a class; rendering appears capped (corrects §P1)

Items are `<kikx-frame-item>` (`src/client/components/kikx-frame-item.mjs:743`);
`querySelectorAll('.kikx-frame-item')` returns **0**. Via `kikx-app._renderStats.frameItem` on
seeded fixtures: 100 frames → `100`; 400 → `400`; **1200 → `480`**. Total DOM nodes
1744 / 6250 / 7451; scrollHeight 11044 / 14929 / 44749. So P1's "builds and lays out every
frame item eagerly" is **wrong as written** — something caps materialisation between 400 and
1200. `grep -rnE '\b480\b' src/client/` matches only SVG path data, so the cap is not a
literal. **The cap mechanism was not located**; naming it with `file:line` is the lane's first
job.

### C3. Scroll cost did not scale with frame count (weakens §P2)

Scrolling the list top→bottom in 400px steps, one rAF between steps: N=100 → 449ms/28 steps;
N=400 → 1837ms/111 steps. Both ≈ **16.5ms per step**, i.e. one animation frame. That is a
weak measurement (headless, no compositing pressure) and is not a clearance of P2, but it is a
reason to measure the non-passive listeners properly rather than assume them costly.

### C4. Live-app numbers were retracted, not reported

An earlier probe of `:3001` reported ≈1.8s per module and an empty 31-node body. That was an
**unauthenticated** load, proven by `ctx.cookies()` returning empty afterwards: the magic links
in `/tmp/codex/kikx/kikx-auth.log` live ~60s and are single-use, so stale links die and yield a
401 against a login-gated app. Withdrawn. The controlled result is the opposite and is the only
live-app figure worth keeping: unauthenticated `goto /` with `waitUntil:'load'` → **171ms, 170
`/client/` responses, zero responses ≥400**, app upgrades to `KikxApp` with `_renderStats`
present. There is no dev auth bypass (`grep -rnE "KIKX_(DEV|TEST)_|dev-login|test-login|autoLogin"
src/server/ .env.dev` → 0 hits). **Rule: after any login step, `ctx.cookies()` must be
non-empty or the measurement is void.**

### C5. Provenance hazard

`require.resolve('playwright')` in this checkout resolves to
`/home/wyatt/Projects/kikx-workspace/kikx2/node_modules/playwright/index.js` — a sibling
checkout. Name which browser build ran, not just the repo.

---

## 0. Why a browser lane is the right next move

The existing performance audit
(`docs/kikx-resource-performance-audit-20261227.md`, 313 lines) covers **database CPU/I-O**
and **Node RSS / frame hydration**. It contains **no browser-side measurement** — no
long tasks, no frame timings, no layout-shift data, no paint metrics. `grep` for
`ContentfulPaint|longtask|PerformanceObserver|requestAnimationFrame|layout-shift` over
that file returns nothing about the client. So "the UI feels slow" is, as of today,
unmeasured. That is the gap this lane fills.

Static size of the surface it has to measure (measured, not estimated):

| Metric | Value | Command |
|---|---|---|
| `src/client/**/*.mjs` files | 163 | `find . -name '*.mjs' \| wc -l` |
| total client JS lines | 38,205 | `find . -name '*.mjs' -exec cat {} + \| wc -l` |
| total client JS bytes | 1,493,011 (~1.42 MiB) | `wc -c` |
| largest single module | `lib/icons.mjs` 40,118 B | `find -printf '%s %p'` |
| CSS files | 15, largest `styles/topbar-unified.css` 29,804 B | same |
| `index.html` | 2,479 B | same |

There is **no bundler**. Every one of those 163 modules is fetched as a separate HTTP
request at boot. That is the first thing to measure, and it is measurable before any
click is scripted.

---

## 1. Measurement protocol (do this before hunting)

Order matters: establish the baseline shape of a boot and a scroll before you attribute
anything to code.

1. **Pin the server.** Confirm the process and commit under test
   (`/health` on the port you use; compare to `git rev-parse HEAD`). Record it in every
   report row. Do not use `:3001`/`:3002` numbers as HEAD evidence.
2. **Record the boot waterfall.** CDP `Network` domain, one cold load, cache disabled:
   count requests, total transfer, and the tail of the waterfall. Expect ~163 module
   requests. Report time-to-`kikx-app`-defined and time-to-`kikx-startup-settled`
   (the app dispatches that event; see `src/client/components/kikx-app.mjs:560`).
3. **Record long tasks and LoAF.** CDP `Performance`/tracing with
   `longtask` + `largest-contentful-paint` + `layout-shift`. Report the top 10 long tasks
   by duration with their attribution, not a single aggregate number.
4. **Scroll a real session.** Pick the largest session on the server, scroll the frame
   list top→bottom and back, and capture `scroll`-event handler time plus dropped frames.
   Repeat on a small session as the control — a cost that does not scale with frame count
   is not the frame list.
5. **Negative controls (mandatory, per finding).** For anything you blame on the debug
   instrumentation, re-run with `?scrolllog=0` appended. If the number does not move,
   the instrumentation is not the cause and you must say so. This is the cheapest
   control available and it is already supported in code
   (`src/client/lib/scroll-debug-logger.mjs:49-50`).
6. **Instrument, don't guess.** `performance.mark`/`measure` around the suspicious
   function, one run with and one without. A profile with no before/after pair is an
   anecdote.

**Do not** measure with UI Debug Mode on unless that is the thing being measured:
debug mode starts a per-frame `requestAnimationFrame` loop that calls
`getBoundingClientRect` on frame nodes (`src/client/lib/scroll-telemetry.mjs:205-234`).
It is gated (see §3.1) but it will dominate any profile you take while it is on.

---

## 2. Named suspects, ranked by expected payoff per unit of work

Each is a hypothesis with a `file:line`, not a confirmed defect. None has been measured
in a browser yet — that is exactly the new lane's job. Severity is my estimate of
payoff, not of confirmed impact.

### P1 — No virtualization on the frame list; one `content-visibility` site for the whole app

- The client ships exactly **one** `content-visibility: auto` declaration, on
  `.kikx-session-card` (`src/client/styles/app-workspace.css:172`, with
  `contain: content` at `:173`). It is on the **session card list**, not the frame list.
- The frame list itself has no equivalent. A session with a large frame count therefore
  builds and lays out every frame item eagerly.
- Why this matters: the server lane found 48,185 frames across 28 sessions with a 5,000
  per-session hydration cap and ~14 kB average body. Any session near that cap is a
  four-figure frame list in one DOM tree with no windowing.
- **Measure:** frame-item DOM node count on the largest session; `_renderStats.frameItem`
  (exposed for exactly this purpose at `src/client/components/kikx-app.mjs:229-231`);
  layout duration and node count before/after a scroll.
- **Severity: high** (highest expected payoff; purely additive fix).

### P2 — Two scroll listeners without `passive: true` in app code

- `src/client/components/kikx-frame-scroll.mjs:434`
  `frameList.addEventListener('scroll', app._onFrameListScroll);`
- `src/client/components/kikx-composer-history.mjs:118`
  `this._list.addEventListener('scroll', () => this._onListScroll());`
- Neither passes an options object, so neither is passive. The browser cannot know the
  handler will not call `preventDefault`, so it must wait for the handler before
  committing the scroll. There are **zero** `passive` occurrences in
  `src/client/components/**` and `src/client/state/**`; the only passive listeners in the
  client are the diagnostics ones in `scroll-debug-logger.mjs:238,249,259,266,275`.
- Note this is a *different* claim from "scroll is slow because of the logger" — the
  logger's own listeners are correctly passive.
- **Measure:** `scroll` handler self-time and dropped-frame count with/without the
  options object, on the largest session.
- **Severity: medium-high** (two-line fix if the measurement supports it; do not report
  as confirmed until measured).

### P3 — The scroll debug logger is always on for any localhost visitor, patches `Element.prototype.scrollTop` globally, and has no spec

This is the most interesting one because it is a *measurement-confounding* always-on cost
plus an untested global monkey-patch.

- `installScrollDebugLogger()` is called **unconditionally** from the app's listener
  install: `src/client/components/kikx-app.mjs:573` inside `_installAppListeners()`.
- `install()` (`src/client/lib/scroll-debug-logger.mjs:291-302`) runs, in order:
  `enabled = loggerEnabled()` (`:295`), `installSetterTrap()` (`:296`), three
  `wrapMethod` patches on `Element.prototype` — `scrollTo`, `scrollBy`, `scrollIntoView`
  (`:301-303`, `wrapMethod` at `:176-188`) — then `installListeners()` (`:304`), and
  `installObservers()` only when `enabled` (`:305-306`).
- **The gate is permissive on dev machines.** `loggerEnabled()` returns `true` for any
  visitor whose hostname is `127.0.0.1` or `localhost`
  (`src/client/lib/scroll-debug-logger.mjs:54-59`, comment: "The owner's dev UI runs on
  localhost. Keep the bounded ring active there"). The owner's dev UI *is* localhost, so
  the ring is on for the person reporting the perf problem.
- Always-on cost path when `enabled` is true:
  - A document-wide `MutationObserver` on `documentElement` with
    `{ childList: true, subtree: true }` (`:217`) — every DOM mutation in the app is
    filtered through `frameTarget()` (`:147-152`) before the 500 ms throttle (`:206-208`).
    The filter itself walks `closest('.kikx-frame-list, .kikx-frame-item')` per mutation
    record, and mutation records are not throttled — only `record()` is.
  - `focusin` captures a 12-line stack for every focus event
    (`STACK_LIMIT = 12`, `:14`; `shortStack()` at `:63-70`; listener at `:269-275`).
  - `keydown` records every keystroke with no throttle (`:251-256`).
  - Bounded ring of 1,200 entries (`:13`), so memory is bounded — this is **not** a leak.
- **No spec.** `spec/client/` contains `debug-mode-spec.mjs` and
  `scroll-telemetry-spec.mjs`, but `grep -rln "scrolllog\|kikxScrollLog" spec/` returns
  **zero files**. The module that replaces three `Element.prototype` methods globally is
  the only one of the three diagnostics modules with no test coverage.
- **Measure:** `?scrolllog=1` vs `?scrolllog=0` on the same scroll pass. Compare long
  tasks, handler time, and frame drops. If the delta is noise, record it as cleared and
  move on.
- **Severity: medium** — as a perf item, unproven; as a *confound* for every other
  measurement on a localhost dev box, high. The zero-spec fact is confirmed, not inferred.

### P4 — Boot blocks on an unbounded fetch, twice (already reported as C2)

- `src/client/app.mjs:13` awaits a raw `fetch('/api/v1/client-components')` **before**
  `await import('./components/kikx-app.mjs')` at `:31`, while `<kikx-app>` is already in
  the static markup (`src/client/index.html:32`) — so a slow inventory response delays
  defining the element the page has already rendered.
- The same endpoint is fetched a second time via the shared JSON helper
  (`src/client/components/kikx-json-api.mjs:12-17` is a bare `fetch` with no signal;
  `kikx-app.mjs:550` → `kikx-data.mjs:231 getJSON`).
- `grep -rn "AbortController" src/client/` → **0** matches. Nothing in the client has a
  timeout or an abort path.
- **Measure:** server-side response time of `/api/v1/client-components`, and time-to-
  defined-element with that endpoint artificially delayed (CDP request interception,
  500 ms). That is the clean demonstration.
- **Severity: high** for perceived boot, and it is the cheapest to prove.

### P5 — `scroll-telemetry.mjs` rAF loop (likely **not** a defect — verify before chasing)

Listed so nobody spends a day on it twice. A per-frame `requestAnimationFrame` loop walks
frame nodes and calls `getBoundingClientRect` on each
(`src/client/lib/scroll-telemetry.mjs:205-234`), which is textbook layout thrash.
**But it is gated:** `startScrollTelemetry` is only reached when
`this._state.debugMode === true` (`src/client/components/kikx-app.mjs:537-541`) or through
`setDebugMode(app, true)` (`src/client/lib/debug-mode.mjs:43-46`), and debug mode is read
from `?debug=` or `localStorage['kikx.debug'] === '1'` (`debug-mode.mjs:8-20,54-60`).
- **Action for the new lane:** treat as **debug-only**, and only investigate if a
  profile shows `requestAnimationFrame`-attributed layout time with debug mode off. If
  you cannot reproduce it with debug mode off, record it cleared.
- **Severity: low** (gated), with a real risk of being a false positive if the gate is
  not checked first.

### P6 — Per-frame-item `MutationObserver` during an active search

- `bindFrameSearchObserver` attaches one observer **per frame item** when a search query
  is active, with `{ childList: true, subtree: true, characterData: true }`
  (`src/client/components/frame-item-search.mjs:66-80`, `observe` at `:79`), and
  re-observes after each highlight pass (`:87-104`).
- Correctly gated on `frameSearchQuery(item)` (`:76`), and it `disconnect()`s before
  highlighting to avoid self-triggering — so this is well-built. The open question is
  only whether N observers × subtree on a large frame list is measurable while a search
  is typing.
- **Severity: low** unless measurement says otherwise. Listed so the new lane measures
  it once and closes it rather than rediscovering it.

---

## 3. Already cleared — do not re-hunt

Recording these so the new lane does not spend cycles on them. Each was checked
first-party at the stamp above.

### 3.1 Scroll telemetry is debug-gated
`scroll-telemetry.mjs` starts only under debug mode (`kikx-app.mjs:537-541`,
`debug-mode.mjs:43-46`), and the module's own header states the contract
(`scroll-telemetry.mjs:4-18`). Its intervals (`:252` 1.5 s render counters, `:269` 500 ms
flush) are therefore debug-only. Do not report the rAF layout loop as a production
defect without a debug-off profile.

### 3.2 The logger's own listeners are correctly passive
All six document listeners in `scroll-debug-logger.mjs` pass
`{ capture: true, passive: true }` where the event is scroll-like (`:238,249,259,266,275`)
and guard on `!enabled` first. The *absence* of `passive` is confined to app code (§P2),
not the instrumentation.

### 3.3 The debug log ring is bounded, not a leak
`MAX_ENTRIES = 1200` (`scroll-debug-logger.mjs:13`) with `slice(-MAX_ENTRIES)` on
overflow (`:141-142`). Bounded memory. Its cost is CPU, not growth.

### 3.4 Seven AEOR framework rules cleared
Event-name casing, zero `.attr(`, no `.textContent()`-as-setter, no
`condition && builder` children, no nested `ReactiveState` push, `cleanupBindings`
discipline (11 sites / 7 files), all five popup components paired
document add/remove, answer drafts stored outside the node. Full evidence table in
`docs/reports/client-lane-2026-12-27.md` §2. Do not re-audit these.

### 3.5 `visibilitychange` listener without teardown
`src/client/state/system-settings-plugins.mjs:222` registers one anonymous listener with
zero `removeEventListener` in the file. It is guarded once-per-module
(`:216-218`), so it is a single permanent document listener, **not** unbounded growth.
Already reported as C1; re-stating it here only so the browser lane does not "discover"
it a second time as a leak.

---

## 4. What this lane should be able to answer that no one can answer today

Phrase findings as answers to these, because they are the questions the owner is
actually asking when he says "the UI is slow":

1. How long from navigation to a usable composer, on a cold cache, on the real dev
   server — and how much of that is the 163 unbounded module requests versus the boot
   fetch?
2. On the largest real session, how many DOM nodes and how much layout time does the
   frame list cost, and does it scale linearly with frame count?
3. During a scroll gesture, how many frames are dropped and what owns the long tasks?
4. Does the always-on localhost debug logger change any of 1–3, by how much, and is
   `?scrolllog=0` a sufficient control?
5. Which of the above changes when UI Debug Mode is on, so the owner knows whether to
   trust his own instrumented session?

---

## 5. Method notes and limits of this brief

- Everything above is **static reading plus measurement of file sizes** — I ran no
  browser. No Stagehand, Puppeteer, or Playwright session was executed for this brief.
  Every performance number this lane will produce is still owed.
- I did not read `snapshot()` (`scroll-debug-logger.mjs:126,137`), which `record()` calls
  on every non-skipped entry and which appears to walk the rendered window. That is the
  next probe if P3 measures hot: `record()` cost is `snapshot()` cost, not just the ring
  push.
- `src/client` has **no** `vendor/` directory in this checkout; the AEOR components are
  mapped from `create-server.mjs:108,121` via `static-files.mjs:153`. The hardcoded
  `/home/wyatt/...` fallback there (`create-server.mjs:108`) is a portability risk
  (reported as C3) and is **orthogonal** to performance — do not conflate them.
- `grep -r` does not follow symlinked directories in this tree; any "no matches" claim
  over `src/` must use `grep -r` on real paths, as done above.

---

## 6. Index rows (one per candidate, mergeable as-is)

| ID | Title | file:line | Severity | Report section | Fix direction |
|---|---|---|---|---|---|
| P1 | Frame list has no virtualization; single `content-visibility` site is on session cards | `src/client/styles/app-workspace.css:172` | high | §2 P1 | Window the frame list (content-visibility on `.kikx-frame-item`, or explicit windowing); measure node count on largest session first |
| P2 | Two app scroll listeners without `passive: true` | `src/client/components/kikx-frame-scroll.mjs:434` | medium-high | §2 P2 | Pass `{ passive: true }` after proving handler does not call `preventDefault` |
| P3 | Scroll debug logger is always-on on localhost, patches `Element.prototype.scrollTop`, zero spec coverage | `src/client/lib/scroll-debug-logger.mjs:54-59` | medium | §2 P3 | Gate the localhost default behind an explicit flag, or prove the cost is negligible with `?scrolllog=0`; add a spec |
| P4 | Boot awaits unbounded fetch before defining `kikx-app`; second fetch of same endpoint; no `AbortController` anywhere in client | `src/client/app.mjs:13` | high | §2 P4 | Add abort/timeout; drop the duplicate fetch; defer non-critical inventory |
| P5 | Telemetry rAF loop does per-frame `getBoundingClientRect` swarms (debug-gated) | `src/client/lib/scroll-telemetry.mjs:205-234` | low | §2 P5 | Cleared unless reproducible with debug mode off; if real, batch reads in one `getBoundingClientRect` pass |
| P6 | Per-frame-item `MutationObserver` while search is active | `src/client/components/frame-item-search.mjs:79` | low | §2 P6 | Measure once during search typing; else leave as designed |
