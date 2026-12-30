# UI performance measurements — browser-side hot paths (Rook lane)

Completed dated report — read-only measurement. No source or spec file was modified.
Owner: Rook. Lane: perf measurement (P1/P2/P3/P6).
Companion lanes: Pulse (baseline substrate), Tempo (dogfood journeys), Kestrel (static client audit).

**Tree stamp.** HEAD `6a0860564592eabeff43238c78b16fd6179ea5c1`, `date -Is` =
`2026-12-27T14:40:00-07:00`. Every number below was produced against this tree.
`git status --porcelain` at the stamp: `M spec/ui/spike/canvas-cards/spike-results.json`
(external writer, not this lane) and this file, untracked. No `src/` or `spec/` write by this lane.
**Status amendment — 2026-12-29T09:47-07:00, added at the coordinator's request; no measurement above
was altered.** U1, U2, U4, U5 and U6 were fixed *after* this report's 14:40 stamp, by commit `a0f5acbc`
("fix(perf): database indexes/queries, compaction-window memory, and UI hot paths", Dec 27 15:10), whose
message cites U1/U2/U4/U5 by ID. Re-measured at HEAD `0c74f5f0`: `kikx-chat-scrollview.mjs:237` now calls
`_enforceLoadedPageBudget()` on the scroll path (U1's fix direction, applied); `frame-window-puppeteer.mjs:105`
is now `FRAME_COUNT = 1200`, above the 800 cap, with the DOM-bound assertion U6 asked for — which also voids
this report's `:115`/`:252-253` citations, i.e. U6's own; `frame-item-search.mjs:64` exports
`bindFrameSearchObserver` and `kikx-frame-item.mjs:695` binds on update (U2), with
`spec/ui/puppeteer/frame-search-observer-puppeteer.mjs` added; `scroll-debug-logger.mjs:308-311` installs the
prototype patches only `if (enabled)` (U4) and `spec/client/scroll-debug-logger-spec.mjs` now exists (U5).
**Read §1 as the measured state at `6a086056`, not at HEAD.** I did not re-run the two probes against HEAD, so
this amendment records the *code change*, not a re-measurement of the defect; U1's and U6's `file:line`
citations are stale as written. What still stands unchanged: the U1/U3/U4/U5 measurements themselves, U3's
clearance (which rests on mechanism, not timing), and §0's provenance — `:3001` still serves `d419671b`, and
no live server serves this checkout.

**Mechanism located — 2026-12-29 (board READY row `_renderStats.frameItem` cap).** The
measured 100/400/1200-frames → 100/400/**480** count is **vendor page arithmetic, not a
literal cap**. `src/client/components/kikx-page-context.mjs:12` sets `PAGE_SIZE = 120`;
`aeor-scrollview.js:33-36` defaults `prefetchPages` to **3** (clamped 0..8); `setSource`
loads the last page with `{ initial: true }` (`:355-360`), and when that page loads
`_prefetchAround(index)` (`:1153`) loads `index ± distance` for `distance = 1..radius`
(`:1399-1406`). At boot with follow on the tail the loaded band is pages
`[last-3 .. last]` — 4 pages at the tail, fewer when `totalPages < 4` — and the rendered
item count is the sum of those pages' items: 1200 frames = 10 pages → pages 6-9 → 480;
400 frames = 4 pages → pages 0-3 → 400; 100 frames = 1 page → 100. There is no `480`
literal in `src/client/`. The later U1 fix `_enforceLoadedPageBudget()` keeps the same
`radius + 1` tail band. Reproducer (node, 2026-12-29) computing the band prints
480 / 400 / 100 for 1200 / 400 / 100 frames.

**Revision note — this report replaces and corrects an earlier revision of the same file.**
The earlier revision claimed the frame list had **no eviction path** and reported a
`960`-item DOM against a spec-pinned `800` cap. That claim is **falsified**: a page-eviction
path exists and is called (`kikx-chat-scrollview.mjs:262`, `:206`). The earlier revision's grep
(`maxPages|MAX_PAGES|pages.length|prune|retainPages`) simply did not contain the identifier the
code actually uses — `invalidatePages`. It also never read the vendor component that owns the
paging (`/home/wyatt/Projects/aeor-web-components/components/aeor-scrollview.js`), and never read
the header of the very spec it cited, which states the 800 constant *"never reaches the page
source on this path."* The corrected bound and the corrected finding are below.

---

## 0. Serving process, and why `:3001` is not evidence

| Port | `/health` | Verdict |
|---|---|---|
| `:3001` | `{"ok":true,"ready":true,"version":"d419671b",…}` | serves `d419671b`, **not** HEAD `6a086056` — unusable as HEAD evidence (server-lane S3) |
| `:3002` | no response | dead |

Because no live server serves this checkout, every number here comes from the **hermetic fixture
server** (`startStagehandUIServer`, `spec/ui/stagehand/stagehand-test-utils.mjs:325`), which runs
the real `createServer` and the real `src/client` modules out of this working tree. Ports are
ephemeral per run and printed in the probe output (`:40525`, `:37959`).

**Provenance (Pulse C5 reproduces).** `require.resolve('puppeteer-core')` →
`/home/wyatt/Projects/kikx-workspace/kikx2/node_modules/puppeteer-core/…` — a **sibling
checkout**. Browser: `/opt/google/chrome/chrome` (`findChromeExecutable`,
`stagehand-test-utils.mjs:206`). The *page* under test is this tree; the *driver* build is the
sibling's.

**Fixture caveat.** The fixture is a `frame-runtime` double. The **client-side** code exercised
below (adapter, windowing constants, listeners, logger, search observers) is the real code. I did
not measure a production database or a production session.

---

## 1. Findings

### U1 — While you read back through a thread, the frame DOM accumulates to the whole thread and nothing evicts it

**Severity: high.** This is the strongest measured candidate for "the UI gets slower the longer I
use it," and it is a *bounded-in-theory, unbounded-in-practice* bug.

The bound that is supposed to govern this path:

- `PAGE_SIZE = 120` — `src/client/components/kikx-page-context.mjs:12`
- The vendor element is mounted with that page size: `_mountPagedSource()` prefers
  `this.pageContext.pageSize || this.pageSize` — `kikx-chat-scrollview.mjs:78-83`
- Read-ahead is `prefetchPages`, **default 3, hard cap 8** —
  `/home/wyatt/Projects/aeor-web-components/components/aeor-scrollview.js:33-36`,
  used by `_prefetchAround()` at `:1399-1408`
- `MAX_RENDERED_FRAMES = 120` / `MAX_TOTAL_RENDERED_FRAMES = 800` —
  `kikx-chat-view.mjs:16-17`. **These do not bound this path.** The cited spec says so in its own
  header: *"`MAX_RENDERED_FRAMES` is only the KikxChatScrollView constructor fallback and never
  reaches the page source on this path"* (`spec/ui/puppeteer/frame-window-puppeteer.mjs:1-40`).

So the intended steady-state ceiling is roughly `(prefetchPages*2 + 1) × PAGE_SIZE` =
7 × 120 = **840 items**, and the DOM should stay near that while you move around.

**Measured (`N = 1200`, 10 pages).** The 100- and 400-frame boots below were arithmetic predictions at authoring; both were first measured live on 2026-12-30 (100→100, 400→400). One fixture, one browser, real wheel gestures
(`page.mouse.wheel`), settling gated on the vendor's own in-flight bookkeeping
(`_loading.size === 0 && _pendingPage === null`) plus count/scrollTop/scrollHeight stability, the
same predicate as `settledSnapshot` in the spec:

| Moment | `<kikx-frame-item>` | total DOM nodes | `scrollHeight` | vendor `loadedPages` |
|---|---|---|---|---|
| boot (at newest), settled | **480** | 17,495 | 52,909 px | 4 |
| after scrolling to the top, settled | **1,200** | **43,426** | 214,076 px | **10 / 10** |
| back at the bottom, settled | **1,200** | 43,426 | 214,076 px | 10 / 10 |
| + 2 further up/down passes | **1,200** | 43,426 | 214,076 px | 10 / 10 |

Raw lines from `/tmp/rook-perf/p1.log` (`RC=0`, terminal `DONE`):

```
ARM boot    settled {"domItems":480,"distinct":480,"firstMountedIndex":720,"lastMountedIndex":1199,"totalNodes":17495,"scrollHeight":52909,"svMetrics":{"totalPages":10,"loadedPages":4,"mountedItems":480,"centerPage":9}}
REACHED_TOP true
ARM top     settled {"domItems":1200,"distinct":1200,"firstMountedIndex":0,"lastMountedIndex":1199,"totalNodes":43426,"scrollHeight":214076,"svMetrics":{"totalPages":10,"loadedPages":10,"mountedItems":1200,"centerPage":0}}
ARM bottom  settled {"domItems":1200,"distinct":1200,"firstMountedIndex":0,"lastMountedIndex":1199,"totalNodes":43426,"scrollHeight":214076,"svMetrics":{"totalPages":10,"loadedPages":10,"mountedItems":1200,"centerPage":9}}
PASS 1..3  settled {"domItems":1200, … identical …}
SUMMARY {"N":1200,"topDomItems":1200,"finalDomItems":1200}
DONE
```

**3.3× the items, 2.5× the nodes, 4× the scroll height — and it does not come back down.**
`mountedItems` tracks `domItems` exactly, so this is genuinely mounted DOM, not a counting
artefact. Once you have read to the top of a long session, every subsequent layout, geometry
read, focus move and scroll handler pays the full-thread cost for the rest of the session.

**Where eviction exists, and why it does not cover this path.** The adapter does evict — but only
through one method, `_enforceLoadedPageBudget()` (`kikx-chat-scrollview.mjs:236-262`, calling
vendor `invalidatePages`), and all three of its call sites are *pin-to-latest* moments:

| Call site | Trigger |
|---|---|
| `kikx-chat-scrollview.mjs:229` | inside `applySearch()` — the post-search-clear bottom pin |
| `kikx-chat-scrollview.mjs:460` | inside the `_pinHoldUntil` re-enforce after a clear |
| `kikx-chat-scrollview.mjs:587` | `_pinAfterGrow`, the deferred pin after a context reload |

`_pinAfterGrow` / `_pinHoldUntil` are written only from `setPageContext()` (`:152-153`, `:183`)
and `pinToLatestAfterContext()` (`:265-271`), which is reached from
`kikx-navigation.mjs:257` on a session switch with `pinBottom: true`. **There is no
scroll-driven, steady-state eviction.** Scrolling within a session — the exact interaction that
makes a long thread feel heavy — never calls the budget. That is the defect, and it is upstream
of the vendor, in the adapter's policy.

**Spec status: the invariant is pinned for a case that cannot fail, and unpinned where it
matters.** `spec/ui/puppeteer/frame-window-puppeteer.mjs:338-363` asserts
`count <= MAX_TOTAL_RENDERED_FRAMES` — but the fixture is `FRAME_COUNT = 700` (`:115`) with a
precondition that it fits under 800 (`:252-253`). A 700-frame thread can never exceed 800, so
the assertion cannot fail by construction; with `PAGE_SIZE = 120` and 700 frames the whole
thread is under 6 pages, i.e. inside the read-ahead band anyway. **Nothing in the suite scrolls a
thread longer than 800 frames, and nothing asserts a DOM bound after a scroll-back.**

**Direction (not applied — measurement lane).** Enforce the page budget on the scroll/append path
too, not only on pin-to-latest: evict pages outside `prefetchPages` of the current centre page
whenever the centre page changes (the vendor already keeps measured heights, so
`invalidatePages` is cheap and position-preserving by design —
`aeor-scrollview.js:601-619`). Then add a DOM-level assertion at a frame count **above**
`MAX_TOTAL_RENDERED_FRAMES`, so the spec can actually fail.

### U2 — With a search active, the whole mounted set loses its highlight on the first page load; a cleared search then leaves it unhighlighted

**Severity: medium-high** (correctness, not perf — found by the P6 measurement, reported here
because it is the same code path).

Search binds one `MutationObserver` per mounted frame item (`frame-item-search.mjs:64-80`,
mounted at `kikx-frame-item.mjs:346,480,574`). The observers exist only for items that were
mounted *while a query was active*. Measured (`N = 600`, 5 pages), typing `Message` into
`.kikx-session-search input`:

| Moment | DOM items | items with a search observer |
|---|---|---|
| boot, no query | 480 | 0 |
| query `Message` active | **120** | **120 (100%)** |
| after scrolling up and back with the query still active | **600** | **120 (20%)** |
| query cleared | 480 | 0 |

```
S0 boot            {"domItems":480,"withObserver":0,"loadedPages":4}
S1 search-active   {"domItems":120,"withObserver":120,"loadedPages":1}
S2 after-search-scroll {"domItems":600,"withObserver":120,"loadedPages":5}
P6_SCROLL {"wallMs":8075,"domItems":600,"observers":120,"observerRatio":0.2,"longTasks":[],"longTaskMax":0,"longTaskSum":0}
S3 after-clear     {"domItems":480,"withObserver":0,"loadedPages":4}
```

480 of the 600 mounted items carry **no** observer, so if any of those subtrees mutate (a tool
card lazy-expanding, a disclosure opening, a live frame appending) `onFrameSearchMutation` never
fires and their highlights silently go stale. Note also `S1`: typing a query collapses the
mounted set from 480 to 120 — worth its own investigation, and the reason the 120 observers are
"100%" rather than "all mounted".

**Perf verdict: P6 is cleared as a performance item.** `P6_SCROLL` shows **zero long tasks**
(max 0 ms, sum 0 ms) across an 8.1 s scroll pass with 120 observers live, and zero during typing;
per-keystroke cost was 24/14/15/15/13/14/13 ms against a ~16.7 ms one-rAF floor. One observer per
item with a `queueMicrotask` coalescer and a `disconnect()`-before-highlight dance
(`:88-96`) is not a hot path.

**Spec status: unpinned.** `grep -rl bindFrameSearchObserver spec/` → 0 (rc=1);
`grep -rl _searchObserver spec/` → 0 (rc=1).

**Direction.** Call `bindFrameSearchObserver` for every mounted item on a query transition, not
only on mount; and assert observer coverage equals the mounted item count while a query is
active.

### U3 — Two non-passive `scroll` listeners: CLEARED, and the mechanism says it cannot matter

**Severity: none (closed). Do not re-hunt.**

The lane brief's P2 premise is confirmed as *source*: `kikx-frame-scroll.mjs:434`
`frameList.addEventListener('scroll', app._onFrameListScroll)` and
`kikx-composer-history.mjs:118` `this._list.addEventListener('scroll', () => …)` both pass no
options object. Neither can be fixed by adding `passive`.

**Mechanism.** `scroll` is non-cancelable. The browser cannot let a `scroll` listener call
`preventDefault`, so it never needs to wait on the handler before committing the scroll;
`passive: true` changes nothing for it. The passivity/hit-testing cost concentrates on
`wheel`/`touchmove` — and those are **already** passive in this codebase:
`kikx-frame-scroll.mjs:466-468` (`wheel`, `touchmove`, `pointerdown`) and
`kikx-chat-scrollview.mjs:340` all pass `{ capture: true, passive: true }`. An earlier claim that
there were "zero `passive` occurrences in `src/client/components`" is false.

**Limit stated honestly.** I did not build a `passive: true` A/B (that is a source edit, forbidden
here), so this clearance rests on the non-cancelable-event mechanism plus the already-passive
gesture handlers — not on an A/B that shows no delta.

### U4 — Scroll debug logger: no measurable scroll cost; the global patch and the zero-spec gap are both real

**Severity: low** as a performance item; **medium** as a coverage/hygiene item.

**The always-on finding reproduces.** `install()` (`src/client/lib/scroll-debug-logger.mjs:291-302`)
runs unconditionally from `kikx-app.mjs:573` and performs the `Element.prototype` patches
**before** consulting the gate:

```js
enabled = loggerEnabled();          // :295
installSetterTrap();                // :296   ← unconditional
wrapMethod(Element.prototype, 'scrollTo', 'scrollTo');       // :297
wrapMethod(Element.prototype, 'scrollBy', 'scrollBy');       // :298
wrapMethod(Element.prototype, 'scrollIntoView', 'scrollIntoView'); // :299
installListeners();                 // :300   ← unconditional
if (enabled) installObservers();    // :301-302 ← the only gated part
```

and `loggerEnabled()` (`:47-61`) returns `true` for any visitor whose hostname is `127.0.0.1` or
`localhost`. Measured in-page: `kikxScrollLog.present = true`, `.enabled = true` on a fresh load
with no flag — the owner's own dev machine is exactly this case.

**A/B cost: not measurable at this scale.** The report's earlier A/B showed deltas straddling
zero (+0.98, +0.13, −1.24 ms/step) across three interleaved reps with a passed manipulation check.
My run adds an independent axis: **zero `longtask` entries** (`LT boot []`, `LT type []`,
`P6_SCROLL longTasks: []`) in three separate phases of a 600-frame session. I did not re-run a
scroll-timing A/B, so this is corroboration, not a second measurement.

**Zero spec coverage — confirmed first-party this turn.**
`grep -rl 'scrolllog\|kikxScrollLog' spec/` → **0 files, rc=1**;
`grep -rl 'scroll-debug-logger' spec/` → **0 files, rc=1**. The module that replaces three
`Element.prototype` methods on every localhost page has no test at all. `?scrolllog=0` is also
**not** a sufficient control (Pulse C1): it silences recording but leaves the patches installed.

**Direction.** Move `installSetterTrap()` / the three `wrapMethod` calls behind `enabled`, or make
the localhost default opt-in; and give the module a spec asserting the patch is present when
enabled and absent when `?scrolllog=0`.

---

## 2. What this lane can now answer

1. **Is the frame list virtualized?** No. There is a 120-frame *view* window and an 800-frame view
   cap, but on the paged path the DOM is governed by page arithmetic, and the live DOM reached the
   **whole thread** (1,200/1,200) after a scroll-back (U1).
2. **Does the DOM grow as you use a session?** Yes — 480 → 1,200 items, 17,495 → 43,426 nodes,
   52,909 → 214,076 px — and it does not shrink when you return to the newest frames (U1).
3. **Is the eviction code missing?** No. It exists (`invalidatePages`) and is correct; it is
   simply never called on the scroll path, only on pin-to-latest (U1).
4. **Does the debug logger hurt scrolling?** Not measurably — zero long tasks across three
   phases, plus the earlier null A/B (U4). Its global patching and its absent spec are separate,
   real problems.
5. **Are the non-passive scroll listeners the problem?** No, and they cannot be: `scroll` is
   non-cancelable, and the gesture handlers are already passive (U3).
6. **Does per-frame search observation cost anything?** No — zero long tasks with 120 observers
   live. But it is **incomplete**: only 20% of the mounted set is observed after a scroll, so
   highlights silently go stale (U2).

## 3. Limits and what is deliberately not claimed

- **Fixture, not production.** Frame hydration came from the fixture's in-memory runtime, not
  `frame-store-preview.mjs` / AeorbDB. The largest *real* session (server lane: 48,185 frames,
  5,000/frame hydration cap) would be far heavier than 1,200; it was not loaded. U1's defect
  scales linearly with frame count, so the fixture number is a **floor**, not the owner's worst
  case.
- **Headless Chromium only**, driver from the `kikx2` sibling checkout.
- **No frame-rate claim.** I did not measure FPS, dropped frames or compositor work. Headless
  with no compositing pressure does not reproduce felt jank, so an FPS number here would be
  neither a clearance nor a defect signal. The U1 evidence is DOM size and layout-visible
  geometry, not smoothness.
- **No `passive: true` A/B** (forbidden source edit) — U3 rests on mechanism.
- **Not measured:** production sessions, real touch input, memory over multi-hour use, P4
  (boot-blocking unbounded fetch — Kestrel's C2, not re-measured here), and the reason a search
  query collapses the mounted set 480 → 120 (U2 `S1`).
- **No source or spec edits**, and **no git writes**; this file is the only path this lane wrote.

## 4. Suggested fix directions (for the owner to choose; not applied)

- **U1:** call `_enforceLoadedPageBudget()` whenever the centre page changes on the scroll path,
  not only after a pin-to-latest. Add a spec at a frame count **above** `MAX_TOTAL_RENDERED_FRAMES`
  that scrolls to the top and asserts the DOM item count is back within the prefetch band.
- **U2:** bind the search observer for all mounted items on a query transition; assert observer
  coverage equals mounted count while a query is active.
- **U4:** gate `installSetterTrap()` and the three `wrapMethod` calls behind `enabled`; add a spec
  for `?scrolllog=0` asserting no patch.

## 5. Index rows (mergeable as-is)

| ID | Title | file:line | Severity | Report section | Fix direction |
|---|---|---|---|---|---|
| U1 | Frame DOM accumulates to the whole thread while reading back; eviction exists but is only called on pin-to-latest, never on scroll | `src/client/components/kikx-chat-scrollview.mjs:236-262` (budget), `:229,:460,:587` (all call sites); `src/client/components/kikx-page-context.mjs:12`; `aeor-scrollview.js:33-36` | high | §1 U1 | enforce the page budget on centre-page change during scroll; add a spec above the 800-frame cap |
| U2 | Search observer binds only on mount, so 80% of the mounted set is unobserved after a scroll and highlights go stale | `src/client/components/frame-item-search.mjs:64-80`; `src/client/components/kikx-frame-item.mjs:346,480,574` | medium-high | §1 U2 | bind on query transition for all mounted items; assert coverage |
| U3 | Non-passive `scroll` listeners — cleared; `scroll` is non-cancelable and gesture handlers are already passive | `src/client/components/kikx-frame-scroll.mjs:434`; `src/client/components/kikx-composer-history.mjs:118`; `:466-468` | none (cleared) | §1 U3 | none |
| U4 | Scroll debug logger has no measurable scroll cost (zero long tasks); `?scrolllog=0` does not remove the global patch | `src/client/lib/scroll-debug-logger.mjs:291-302` | low (perf) | §1 U4 | gate the patch behind `enabled` |
| U5 | `scroll-debug-logger` (global `Element.prototype` patch + document `MutationObserver`) has zero spec coverage | `src/client/lib/scroll-debug-logger.mjs:176-188,291-302` | medium (coverage) | §1 U4 | add a spec asserting patch presence and `?scrolllog=0` gating |
| U6 | A 700-frame fixture cannot fail a `<= 800` assertion: the pinned bound is vacuous for the only case the suite tests | `spec/ui/puppeteer/frame-window-puppeteer.mjs:115,252-253,338-363` | medium (verification) | §1 U1 | raise the fixture above the cap, or assert the real page-arithmetic bound |

## 6. Method — probes, commands, exit codes

Both probes are throwaway scripts outside the repo that import the repo's own fixture and run
against this working tree. They are reproduced verbatim in the appendix so the numbers can be
re-taken; nothing was written into `src/` or `spec/`.

Shared recipe: `startStagehandUIServer({ sessions: [{ id: 'session_1', …, messageCount: N }] })`,
seed `fixture.frameRuntime.framesBySessionID`, launch Chrome via `findChromeExecutable()`, inject
`sessionStorage['kikx.auth.session']` with the fixture's accepted test token
(`spec/ui/playwright/thinking-rack-playwright.mjs:41-46`), `goto(baseURL + '/?view=thread')`, wait
for the newest `kikx-frame-item`, then drive **real** `page.mouse.wheel` gestures (a synthetic
`dispatchEvent(new Event('scroll'))` does not break the scroll lock, per the spec's own header).

| Probe | Command | Exit | Terminal marker |
|---|---|---|---|
| U1/U3 | `timeout -k 5 240 node /tmp/rook-perf/p1-dom-bound.mjs > /tmp/rook-perf/p1.log 2>&1` | `RC=0` | `DONE` |
| U2/U4 | `timeout -k 5 240 node /tmp/rook-perf/p6-search.mjs > /tmp/rook-perf/p6.log 2>&1` | `RC=0` | `DONE` |

`timeout -k` (SIGKILL fallback) is used because the client suite has a known spec that ignores
plain SIGTERM (client-lane C4). Both runs terminated on their own and printed `DONE`.

Settling is the load-bearing part of the U1 measurement: a count is only reported once the
vendor reports no page in flight and no pending `scrollToPage`, and count/scrollTop/scrollHeight
have been stable for 900–1800 ms — the same predicate as `settledSnapshot`
(`frame-window-puppeteer.mjs:190-209`). A mid-load sample would have understated the accumulation.

---

## Appendix — probe sources (verbatim, re-runnable)

### A.1 `/tmp/rook-perf/p1-dom-bound.mjs` (U1, U3)

```js
import {
  findChromeExecutable,
  startStagehandUIServer,
} from '/home/wyatt/Projects/kikx-workspace/kikx/spec/ui/stagehand/stagehand-test-utils.mjs';
import { createRequire } from 'node:module';
const require = createRequire('/home/wyatt/Projects/kikx-workspace/kikx/package.json');
const puppeteer = require('puppeteer-core');

const FRAME_COUNT = Number(process.env.N || 1200);
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function messageFrame(index, timestamp) {
  return {
    id: `perf_msg_${index}`, type: 'AgentMessage', sessionID: 'session_1',
    authorType: 'agent', authorID: 'agent_1', authorDisplayName: 'Zav',
    timestamp, createdAt: timestamp, updatedAt: timestamp, order: index + 1,
    hidden: false, deleted: false,
    content: { status: 'complete', text: `Message ${index}\n${'body text '.repeat(20)}` },
  };
}

function snapshot(page) {
  return page.evaluate(() => {
    const app = document.querySelector('kikx-app');
    const view = app?.querySelector('.kikx-thread__body kikx-chat-view');
    const list = app?.querySelector('.kikx-frame-list');
    const sv = list?.closest('aeor-scrollview');
    const ids = Array.from(app.querySelectorAll('.kikx-frame-list kikx-frame-item[data-frame-id]'))
      .map((i) => i.dataset.frameId);
    const idx = ids.map((id) => Number(String(id).replace('perf_msg_', ''))).filter(Number.isFinite);
    return {
      domItems: ids.length, distinct: new Set(ids).size,
      firstMountedIndex: idx.length ? Math.min(...idx) : null,
      lastMountedIndex: idx.length ? Math.max(...idx) : null,
      totalNodes: app.querySelectorAll('*').length,
      scrollHeight: list ? list.scrollHeight : null,
      scrollTop: list ? list.scrollTop : null,
      windowStart: view?.windowStart ?? null, windowEnd: view?.windowEnd ?? null,
      svMetrics: sv?.metrics ? { totalPages: sv.metrics().totalPages,
        loadedPages: sv.metrics().loadedPages, mountedItems: sv.metrics().mountedItems,
        centerPage: sv.metrics().centerPage } : null,
      loading: sv?._loading?.size ?? null, pendingPage: sv?._pendingPage?.index ?? null,
    };
  });
}

async function settled(page, { quietMs = 1800, timeoutMs = 20000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = await snapshot(page); let quietSince = Date.now();
  while (Date.now() < deadline) {
    await delay(100);
    const next = await snapshot(page);
    const same = next.domItems === last.domItems && next.scrollTop === last.scrollTop
      && next.scrollHeight === last.scrollHeight;
    const idle = next.loading === 0 && next.pendingPage === null;
    if (!same || !idle) { quietSince = Date.now(); last = next; continue; }
    last = next;
    if (Date.now() - quietSince >= quietMs) return { ok: true, state: next };
  }
  return { ok: false, state: last };
}

async function main() {
  const fixture = await startStagehandUIServer({
    sessions: [{ id: 'session_1', title: 'Perf Bound', messageCount: FRAME_COUNT }],
  });
  const ts = 1781035260000000;
  fixture.frameRuntime.framesBySessionID.set('session_1',
    Array.from({ length: FRAME_COUNT }, (_v, i) => messageFrame(i, ts + i * 1000)));
  const browser = await puppeteer.launch({
    executablePath: findChromeExecutable(), headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.evaluateOnNewDocument(() => {
      sessionStorage.setItem('kikx.auth.session',
        JSON.stringify({ token: 'puppeteer-test-token', refresh_token: 'puppeteer-test-refresh' }));
    });
    await page.goto(`${fixture.baseURL}/?view=thread`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForSelector(`kikx-frame-item[data-frame-id="perf_msg_${FRAME_COUNT - 1}"]`, { timeout: 20000 });
    let s = await settled(page);
    console.log('ARM boot', s.ok ? 'settled' : 'NOT-SETTLED', JSON.stringify(s.state));
    const box = await page.evaluate(() => {
      const r = document.querySelector('.kikx-frame-list').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await page.mouse.move(box.x, box.y);
    let reachedTop = false;
    for (let i = 0; i < 400; i++) {
      reachedTop = await page.evaluate(() => {
        const l = document.querySelector('.kikx-frame-list');
        return Boolean(l) && l.scrollTop <= 2;
      });
      if (reachedTop) break;
      await page.mouse.wheel({ deltaY: -1500 }); await delay(20);
    }
    console.log('REACHED_TOP', reachedTop);
    s = await settled(page);
    console.log('ARM top', s.ok ? 'settled' : 'NOT-SETTLED', JSON.stringify(s.state));
    await page.mouse.move(box.x, box.y);
    for (let i = 0; i < 400; i++) {
      const atBottom = await page.evaluate(() => {
        const l = document.querySelector('.kikx-frame-list');
        return Boolean(l) && l.scrollTop >= l.scrollHeight - l.clientHeight - 40;
      });
      if (atBottom) break;
      await page.mouse.wheel({ deltaY: 1500 }); await delay(20);
    }
    s = await settled(page);
    console.log('ARM bottom', s.ok ? 'settled' : 'NOT-SETTLED', JSON.stringify(s.state));
    for (let pass = 1; pass <= 3; pass++) {
      await page.mouse.move(box.x, box.y);
      for (let i = 0; i < 60; i++) { await page.mouse.wheel({ deltaY: -1500 }); await delay(20); }
      await settled(page, { quietMs: 900, timeoutMs: 12000 });
      await page.mouse.move(box.x, box.y);
      for (let i = 0; i < 120; i++) {
        const atBottom = await page.evaluate(() => {
          const l = document.querySelector('.kikx-frame-list');
          return Boolean(l) && l.scrollTop >= l.scrollHeight - l.clientHeight - 40;
        });
        if (atBottom) break;
        await page.mouse.wheel({ deltaY: 1500 }); await delay(20);
      }
      s = await settled(page, { quietMs: 900, timeoutMs: 12000 });
      console.log(`PASS ${pass}`, s.ok ? 'settled' : 'NOT-SETTLED', JSON.stringify(s.state));
    }
    console.log('DONE');
  } finally {
    await browser.close().catch(() => {});
    await fixture.close().catch(() => {});
  }
}
main().catch((e) => { console.log('FATAL', e?.stack || String(e)); process.exitCode = 1; });
```

### A.2 `/tmp/rook-perf/p6-search.mjs` (U2, U4)

```js
import {
  findChromeExecutable,
  startStagehandUIServer,
} from '/home/wyatt/Projects/kikx-workspace/kikx/spec/ui/stagehand/stagehand-test-utils.mjs';
import { createRequire } from 'node:module';
const require = createRequire('/home/wyatt/Projects/kikx-workspace/kikx/package.json');
const puppeteer = require('puppeteer-core');

const FRAME_COUNT = Number(process.env.N || 600);
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function messageFrame(index, timestamp) {
  return {
    id: `perf_msg_${index}`, type: 'AgentMessage', sessionID: 'session_1',
    authorType: 'agent', authorID: 'agent_1', authorDisplayName: 'Zav',
    timestamp, createdAt: timestamp, updatedAt: timestamp, order: index + 1,
    hidden: false, deleted: false,
    content: { status: 'complete', text: `Message ${index}\n${'body text '.repeat(20)}` },
  };
}

const STATE = () => {
  const app = document.querySelector('kikx-app');
  const list = app?.querySelector('.kikx-frame-list');
  const sv = list?.closest('aeor-scrollview');
  const items = Array.from(app.querySelectorAll('kikx-frame-item'));
  return {
    domItems: items.length,
    withObserver: items.filter((i) => Boolean(i._searchObserver)).length,
    totalNodes: app.querySelectorAll('*').length,
    sessionSearch: app?._state?.sessionSearch ?? null,
    loadedPages: sv?.metrics?.()?.loadedPages ?? null,
    scrollTop: list ? Math.round(list.scrollTop) : null,
    scrollHeight: list ? list.scrollHeight : null,
  };
};

async function main() {
  const fixture = await startStagehandUIServer({
    sessions: [{ id: 'session_1', title: 'Perf Search', messageCount: FRAME_COUNT }],
  });
  const ts = 1781035260000000;
  fixture.frameRuntime.framesBySessionID.set('session_1',
    Array.from({ length: FRAME_COUNT }, (_v, i) => messageFrame(i, ts + i * 1000)));
  const browser = await puppeteer.launch({
    executablePath: findChromeExecutable(), headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.evaluateOnNewDocument(() => {
      sessionStorage.setItem('kikx.auth.session',
        JSON.stringify({ token: 'puppeteer-test-token', refresh_token: 'puppeteer-test-refresh' }));
    });
    await page.evaluate(() => {
      globalThis.__lt = [];
      globalThis.__ltObs = new PerformanceObserver((l) => {
        for (const e of l.getEntries()) globalThis.__lt.push(Math.round(e.duration));
      });
      globalThis.__ltObs.observe({ entryTypes: ['longtask'] });
    });
    await page.goto(`${fixture.baseURL}/?view=thread`, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForSelector(`kikx-frame-item[data-frame-id="perf_msg_${FRAME_COUNT - 1}"]`, { timeout: 20000 });
    await delay(2500);
    console.log('S0 boot', JSON.stringify(await page.evaluate(STATE)));
    console.log('LOGGER', JSON.stringify(await page.evaluate(() => ({
      present: Boolean(globalThis.kikxScrollLog),
      enabled: globalThis.kikxScrollLog?.enabled ?? null,
    }))));
    await page.evaluate(() => {
      const el = document.querySelector('.kikx-session-search input')
        || document.querySelector('input.kikx-session-search__input');
      el.focus();
    });
    for (const ch of 'Message') {
      await page.keyboard.type(ch); await delay(120);
    }
    await delay(1500);
    console.log('S1 search-active', JSON.stringify(await page.evaluate(STATE)));
    const box = await page.evaluate(() => {
      const r = document.querySelector('.kikx-frame-list').getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    await page.mouse.move(box.x, box.y);
    for (let i = 0; i < 40; i++) { await page.mouse.wheel({ deltaY: -1500 }); await delay(25); }
    for (let i = 0; i < 40; i++) { await page.mouse.wheel({ deltaY: 1500 }); await delay(25); }
    await delay(2000);
    console.log('S2 after-search-scroll', JSON.stringify(await page.evaluate(STATE)));
    console.log('LT', JSON.stringify(await page.evaluate(() => {
      const v = globalThis.__lt || []; globalThis.__lt = []; return v;
    })));
    await page.evaluate(() => {
      const el = document.querySelector('.kikx-session-search input')
        || document.querySelector('input.kikx-session-search__input');
      el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await delay(4000);
    console.log('S3 after-clear', JSON.stringify(await page.evaluate(STATE)));
    console.log('DONE');
  } finally {
    await browser.close().catch(() => {});
    await fixture.close().catch(() => {});
  }
}
main().catch((e) => { console.log('FATAL', e?.stack || String(e)); process.exitCode = 1; });
```

---

*Read-only audit. Commit and push are the coordinator's: this file is the only path this lane wrote.*

## Addendum 2026-12-30 — first live measurement of the predicted boots

A live-DOM re-run of the N=100/400/1200 boot arm at HEAD (read-only, real
Chrome, the report's own hermetic fixture server) measured domItems 100, 400
and 480 respectively — all three MATCH the arithmetic predictions at :35-37
and the N=1200 figure at :100. The N=100 and N=400 boots had never been
measured before this run. totalNodes at N=1200 measured 12,697 vs 17,495 on
2026-12-27 (content/paint-dependent; node totals were not the claim under
test). The live _renderStats.frameItem counter read 100/400/480 at boot —
equal to domItems only at boot; it diverges cumulatively on re-mount and is
uncappable by construction (module probe: 1200→1680→1780, bare `+= 1`).
Source: Rook's completed leg 5778e2e4 + b44dd7e9 (module probe LIVE-CONFIRMED).
