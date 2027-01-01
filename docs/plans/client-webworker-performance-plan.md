---
title: Client off-main-thread performance campaign (WebWorkers)
status: active
doc_type: plan
audience: [owner, client-developers, framework-maintainers, qa]
applies_to: development-v3
last_verified: 2027-01-01
canonical: false
keywords: [plan, client, performance, webworker, off-main-thread, sse, markdown, scrollview, frame pipeline]
---

# Client off-main-thread performance campaign (WebWorkers)

> **Proposed campaign plan.** This is a design and measurement plan, not an
> implementation claim. No browser WebWorker exists in `src/client` today.
> The previous owner-requested investigation is
> [SSE frame management → WebWorker](../reports/sse-frame-webworker-2026-12-30.md);
> the scrollview plan's adjacent scope sketch is
> [scrollview-campaign §20](./scrollview-campaign.md).

## 1. Decision summary

The UI performance problem is real, but the evidence does **not** support
treating a single WebWorker migration as the whole fix.

- **Measured/implemented history (U1):** the 2026-12-27 measurement reached
  **1,200 items / 43,426 nodes / 214,076 px** after one scroll to the top and
  back. The current tree now has a passive, rAF-throttled scroll budget listener
  (`src/client/components/scroll-view-performance.mjs:11`) calling
  `_enforceLoadedPageBudget(center)` on center-page changes; the kanban record
  reports a subsequent N=1200 live gesture settling at 840 items / 7-of-10 pages
  with 21 real evictions. **Its behavioural spec coverage is still missing**
  (`spec/` grep for `_enforceLoadedPageBudget` = 0, kanban READY row), so the
  baseline must verify the enforcement and a failing-first spec must pin it. A
  worker still cannot remove DOM/layout/paint or the main-thread
  `querySelector` / `getBoundingClientRect` scans over mounted items.
- **Measured code-path inventory:** every SSE event, JSON parse, route,
  coalesce, queue decision, and DOM reconciliation currently runs on the UI
  thread. There is no browser worker, bundler, or worker message protocol in
  the client (`docs/reports/sse-frame-webworker-2026-12-30.md`).
- **Recommended order:** pair a **P0 measurement + immediate relief + DOM/render budget + scroll scan reduction** workstream with a **P1 latency-sensitive runtime-ingest worker**, then a **P2 content-preparation worker** for markdown/highlight/tool formatting, then a **P3 frame-data/filter worker** if measurements justify the structured-clone cost, and keep a **P4 layout-plan worker** conditional on the existing scrollview projection plan. P0's immediate relief items are small compared with worker work and directly target the 2027-01-01 extreme-lag report: coalesce question/session/plugin events (today uncoalesced), memoize repeated markdown preparation, and bound mounted DOM as above.
- **State boundary is explicit:** `app._state`, ReactiveState, user controllers,
  DOM ownership, and scroll/layout writes stay on main. Workers hold only
  ephemeral protocol/projection/cache state and communicate by messages. No
  shared mutable state; no `SharedArrayBuffer`/`Atomics` dependency in the first
  phases.

The intended result is not "all logic in workers." It is:

1. Main thread handles user input, authoritative state, DOM identity, DOM
   mutation, layout reads/writes, and paint.
2. Workers absorb parse, projection, normalization, coalescing, markdown
   analysis, tokenization, formatting, and pure layout math.
3. A bounded main-thread apply path stays proportional to the frames that
   actually changed — and the mounted DOM itself stays bounded.

## 2. Documents and evidence already in the repo

| Document | What it establishes | Status / use here |
| --- | --- | --- |
| [`docs/reports/sse-frame-webworker-2026-12-30.md`](../reports/sse-frame-webworker-2026-12-30.md) | Owner request: "I want all SSE frame management inside a WebWorker... we are holding up the UI thread way too much." Complete main-thread path inventory; measured constraints (DOM stays main; `app._state` cannot move; structured clone; connection/liveness split; spec seams; greenfield worker infra). | Investigation complete; implementation not started. Starting point for P1/P2. |
| [`docs/reports/ui-lag-extreme-2027-01-01.md`](../reports/ui-lag-extreme-2027-01-01.md) | Owner report at 2027-01-01T19:32Z: "the UI for Kikx is EXTREMELY laggy right now" in a 7-party, question-dense, high-frame-rate session. Discriminated suspects: main-thread SSE flush × mounted-render-volume amplification; uncoalesced question/session/plugin events; markdown renderer has zero cache/memo; DOM accumulation (U1); server `GET /` latency; no flush-time budget spec (`longTask|performance.now|entryType` zero hits under `spec/client`). | Newest measured-structure write-up (ms not profiled; explicitly labeled); directly informs P0 quick wins and P1/P2 priorities. |
| [`docs/plans/scrollview-campaign.md`](./scrollview-campaign.md) §5.7, §5.7a, §20 | Optional pure-math scrollview projection worker with epochs/cancellation, and a deferred "workerized frame/SSE pipeline" scope sketch: SSE parsing, reconnection, heartbeat/dedupe, frame ingestion/projection, frame-store/API fetches/normalization, bounded batches, epochs/priority/cancellation. | §5.7/5.7a is a detailed worker protocol for pure projection math; §20 is deferred owner scope, not an authorized campaign or implementation. |
| [`docs/reports/2026-12-27-ui-perf-lane-brief.md`](../reports/2026-12-27-ui-perf-lane-brief.md) | Names initial UI suspects and measurement brief (SSE/refresh, frame DOM growth, search, scroll logger). | Brief; several suspects were later cleared or refined by measurements. |
| [`docs/reports/2026-12-27-ui-perf-measurements.md`](../reports/2026-12-27-ui-perf-measurements.md) | Live Chrome measurements: U1 1,200 mounted items / 43,426 nodes / 214,076 px after scroll-to-top and back, with no steady-state eviction; U2 search observer coverage gap (120/600); U3 non-passive scroll listeners cleared; U4 scroll debug logger zero long tasks but global patches + zero specs; P6 search cleared as a performance item (zero long tasks; per-keystroke 13–24 ms against ~16.7 ms one-rAF floor). | **Measured** baseline; see caveats: fixture server, one fixture/browser, no worker A/B yet. |
| [`docs/plans/client-targeted-update-layer.md`](./client-targeted-update-layer.md) | Existing targeted-DOM-update architecture: stores, keyed reconcilers, node reuse, no virtual DOM/deep diff; Phase 0/1 and first Phase 3 slice shipped. | Do not duplicate or conflict with this work. Workers must produce data for these targeted updates on main. |
| [`docs/plans/client-user-state-integrity.md`](./client-user-state-integrity.md) | User-authored state invariants: durable drafts, expansion, focus/selection, no render storm, no stale async writes. | Main-thread controllers remain authoritative; worker responses are stale-checked with revisions/epochs. |
| [`docs/reports/draft-restore-regression-2027-01-01.md`](../reports/draft-restore-regression-2027-01-01.md) | Unrelated active defect: `afterRender` composer restore fires unguarded (`kikx-frame-scroll.mjs:144-148`), risking wrong-session/stale draft restore; activation path has guards the afterRender path lacks. | Reminder that render/worker changes must preserve user-state boundaries; not part of this worker campaign but relevant to async/render integration tests. |
| [`docs/reports/client-targeted-update-audit-2026-10-30.md`](../reports/client-targeted-update-audit-2026-10-30.md), [`docs/reports/2026-12-28-client-aeor-audit.md`](../reports/2026-12-28-client-aeor-audit.md), [`docs/reports/client-lane-aeor-audit-2026-12-31.md`](../reports/client-lane-aeor-audit-2026-12-31.md), [`docs/reports/client-lane-phase2-defects-2026-12-31.md`](../reports/client-lane-phase2-defects-2026-12-31.md) | Client architecture constraints, AEOR/DOM rules, render/rebuild findings, existing listener/cleanup issues, spec counts. | Constraints and test inventory; worker work must not regress them. |
| [`docs/kikx-resource-performance-audit-20261227.md`](../kikx-resource-performance-audit-20261227.md) | Server-side resource audit (DB collation scan, eager frame hydration, RSS, parallel workers). | Context only; server work is not part of this client worker campaign. |

### Code scan facts (current tree, read-only)

Line numbers are current at this plan's `last_verified`; re-open before editing.

- **Runtime SSE is entirely main-thread:**
  - `src/client/components/runtime-events-connection.mjs:120` constructs
    `new globalThis.EventSource(EVENT_SOURCE_ROUTE)`; watchdog at `:268`;
    liveness at `:195`; heartbeat sequence detector at `:354`.
  - `src/client/components/kikx-app-helpers.mjs:76` `parseRuntimeEventResult()`
    does per-event `JSON.parse`; `dispatchRuntimeEvent` /
    `applyRuntimeQuestionEvent` / `queueFrameRuntimeEvent` /
    `processFrameRuntimeEvents` live in `kikx-runtime-events.mjs` (`:285`,
    `:336`, `:403`, `:498`).
- **Frame page projection/filter is main-thread:**
  - `src/client/components/kikx-thread-page-source.mjs:116-172` `loadPage()` awaits
    two raw pages, runs `projectFrameMessages(raw)`, `frameMatchesWindowFilters`,
    `threadRenderFrames`, and a dedupe `Set` before returning items.
  - `src/shared/frame-window-filters.mjs:521` `frameMatchesWindowFilters()` calls
    `normalizeWindowFilters()` on every frame invocation (`:181`); the same
    predicate is used in the scrollview page source and in live runtime ingest
    (`kikx-runtime-events.mjs:203`).
  - `src/client/components/kikx-data.mjs:474` `loadFramePage()` fetches JSON via
    `kikx-json-api.mjs` / `kikx-app-helpers.mjs` (`readResponse` at
    `kikx-app-helpers.mjs:3-20` parses JSON on main).
- **Markdown and frame content preparation are main-thread:**
  - `src/client/lib/markdown-renderer.mjs:55` `markdownToHTML()` is a pure
    string parser, but `renderMarkdownToElement()` at `:117` constructs DOM on
    main; `parseHTMLFragment()` uses detached `template.innerHTML = html` at
    `:145`; `sanitizeRenderedNode()` at `:571` recursively walks the parsed DOM.
  - `src/client/components/kikx-frame-item-content.mjs:94` `reconcileMarkdown()`
    clears and re-appends content nodes when the markdown text/mode changes;
    page mounts call the same renderer through `buildFrameContent()` at `:134`.
  - `kikx-frame-item.mjs` also does per-frame DOM lookups during reconcile
    (`_reconcile`, metadata patches, quick-action syncing, search observers).
- **Tool-output preparation is main-thread:**
  - `src/client/components/syntax-highlight.mjs:16` tokenizes shell output with
    regex on main; `:69` `highlightBashInto()` creates a span/text node per token.
  - `src/client/components/tool-renderers/tool-use-base.mjs:291` `loadOutput()`
    fetches and parses stored output JSON on main; `parseToolOutput()` at `:747`
    runs `JSON.parse`; `formatJSON()` at `:758` runs `JSON.stringify(..., 2)`.
- **Scroll/layout work is main-thread and can be O(mounted items):**
  - `src/client/components/kikx-frame-scroll-lock.mjs:72` `topVisibleFrameID()`
    reads `getBoundingClientRect()` for mounted items (after a full
    `querySelectorAll` at `:83`/`:88`); `updateMessageHashFromScroll()` at
    `:136` is rAF-throttled but still walks items.
  - `src/client/components/kikx-chat-scrollview.mjs` `_enforceLoadedPageBudget()`
    at `:249` exists, but `_syncPagedFrames()` at `:537` does not call it on the
    ordinary scroll/append path; `_restoreAnchor()` at `:481` and
    `_updateMountedItems()` at `:721` also scan/query the mounted set.
  - `src/client/components/scroll-focus.mjs` has similar item scans and layout
    reads; `kikx-chat-scrollview.mjs` uses `ResizeObserver` to measure page
    heights.
- **No worker infrastructure:** no `new Worker(` in `src/client` or
  `spec/client`; `src/server/static-files.mjs` serves `/client/*` and
  `/shared/*` as native ES modules, so a module worker can be served without a
  bundler (subject to feature detection and static-path tests).

## 3. What is actually expensive — measured vs inferred

This section deliberately separates evidence from hypotheses. The UI perf
measurements did not profile every JavaScript function; the SSE report is a
code-path inventory, not a CPU flamegraph.

### 3.1 Measured bottlenecks (from existing reports)

1. **Mounted DOM growth / page eviction (U1) — historical high-cost symptom,
   current enforcement needs spec pinning.** The 2026-12-27 measurement reached
   1,200 `<kikx-frame-item>` elements and 43,426 DOM nodes (versus 480 / 17,495
   at boot); every subsequent layout, geometry read, focus move, and scroll
   handler paid that cost. Current code adds
   `installScrollBudgetListener()` (`scroll-view-performance.mjs:11`, called
   from `kikx-chat-scrollview.mjs:_applyClasses`) which calls
   `_enforceLoadedPageBudget(center)` on scroll rAF; the kanban's 2026-12-30
   live record reports 840 mounted items / 7-of-10 pages. Do not reimplement
   this blindly: verify/measure current behavior and add the missing
   behavioural spec (kanban READY row) so it cannot be removed silently.
   **Workers cannot fix DOM/layout cost.**
2. **Live high-rate session report (2027-01-01) names SSE flush × render-volume
   amplification and uncoalesced event classes.**
   `docs/reports/ui-lag-extreme-2027-01-01.md` reports an "EXTREMELY laggy"
   7-party, question-dense session at HEAD `2a035282`. Its measured-structure
   findings: question/session/plugin runtime events bypass coalescing (server
   `DEFAULT_SSE_COALESCE_LIMIT = 200` in `src/server/events.mjs:22`);
   `markdown-renderer.mjs` has zero cache/memo hits; mounted DOM scales per-flush
   cost with history (U1); no client spec asserts a flush timing budget; server
   `:3002 GET /` latency is a separate load/reconnect issue. Timing was **not**
   profiled; treat as ranked hypotheses plus measured structure, not a flamegraph.
3. **Search is not currently a measured long-task source (P6), but keystrokes
   sit near the one-frame floor** (13–24 ms per keystroke in the old fixture;
   zero >50 ms long tasks; 120 observers). Search observer coverage has a
   correctness gap (U2: after scrolling, only 120/600 items had observers), not
   a proven CPU bottleneck.
4. **Scroll debug logger has no measured long-task cost (U4)**, but it patches
   `Element.prototype` unconditionally on localhost and has zero specs; keep
   it as a hygiene item, not a worker target.
5. **The runtime path emits continuous events during streaming**, and every
   event currently traverses browser SSE receive → `JSON.parse` → route/guard
   → keyed coalescing/queue → flush → frame content/markdown reconcile on main
   (code-path inventory; timing per event is **not** yet measured).

### 3.2 Strong hypotheses requiring instrumentation before commitment

- **Runtime ingest bursts contend with typing/scroll.** Moving JSON parsing,
  routing, coalescing, and connection bookkeeping off main should remove
  per-event work from the renderer during agent streaming. Success needs a
  before/after long-task/INP measurement, not just fewer events crossing a
  counter; coalescing question/session/plugin classes in P0 gives immediate
  relief and gives the worker phase a clean baseline.
- **Markdown preparation is a meaningful share of page-mount and long-message
  time.** `markdownToHTML()` regex parsing plus `<template>` parsing and
  recursive sanitization on main is likely expensive for long markdown frames
  and page loads; the renderer currently has no cache/memoization
  (`ui-lag-extreme-2027-01-01.md`). This is a hypothesis until profiled with
  representative markdown lengths and page counts; P0 memoization is both a
  mitigation and a measurement baseline.
- **Page-source projection/filter on main matters during search/filter
  changes and long-session page loads.** `loadPage()` fetches two raw pages and
  runs projection/filter/thread-render filtering synchronously on main; search
  typing previously measured 13–24 ms/keystroke, which may combine DOM work,
  page source work, and layout. Measure before moving.
- **Tool output formatting/highlighting can block expanding large outputs.**
  `highlightBashInto()` creates a node per token on main and `formatJSON()`
  pretty-prints large JSON synchronously. This is a bounded, low-risk worker
  candidate but lower priority unless large tool cards are actually open.
- **Pure scroll planning and item-index math.** The scrollview plan already
  specifies a worker protocol for pure projection math; current `getBoundingClientRect`
  and scroll scans must stay main, but indexed lookup/cached heights can remove
  most of the scanning without a worker.

## 4. AGIS critical-thinking check

### Premises checked

- **"WebWorker is the first big win."** Partly true, not unconditionally true.
  The client has **zero** worker offload today, so offloading parse/projection
  is a real architectural win. But U1 measured a 2.5× DOM-node and 4× scroll-height
  increase that persists for the rest of the session. If we ship workers while
  1,200 items stay mounted, the largest layout/DOM cost remains. **Action:** make
  P0 DOM-budget/eviction and scroll-scan work a gate alongside P1; do not promise
  that workers alone restore responsiveness.
- **"State management belongs inside a WebWorker."** Rejected for Kikx's
  authoritative app state. `app._state` is a main-thread singleton over
  `ReactiveState` tied to DOM controllers and user-input ownership. Workers get
  **immutable snapshots and ephemeral caches**; messages only. This matches both
  the SSE report's constraint and client user-state integrity invariants.
- **"Everything should move to workers."** Rejected. DOM creation, DOM
  identity, layout reads/measures, scroll writes, focus/selection, and paint
  must remain main. Moving layout to a worker would require a layout engine and
  duplicate main's only source of truth; the worker can only compute plans from
  measurements sent by main.
- **"One worker is enough."** Rejected for the long term: a slow markdown parse
  in the same worker as the SSE transport would delay live frame delivery. Use
  separate `runtime-ingest` and `content-prep` workers; start with one content
  worker and benchmark a small pool of two only if content queues back up.

### Failure modes to design against

1. **Structured-clone cost exceeds parse savings.** Sending full frames/state
   per event can cost as much as parsing on main. Mitigation: worker → main
   sends only bounded coalesced batches of final changed frames (newest wins per
   `sessionID:frameID`), never app state; measure `postMessage` queue latency and
   payload bytes; cache markdown keyed by frame text/revision; use `postMessage`
   only for changed payloads.
2. **Stale async work overwrites newer state or user input.** Every request has
   a monotonically increasing revision/epoch; main validates `(sessionID,
   frameID, revision, viewEpoch)` before applying; typing/selection always wins;
   stale worker results are dropped, not queued for later.
3. **Ordering/coalescing semantics drift.** Extract pure `parse → route-decision
   → coalesce → queue` functions first and share their tests between main
   fallback and worker. Preserve keyed newest-wins, 500 cap, question scope gate,
   session/deleted handling, and unknown-event ignore.
4. **Connection/liveness split bugs.** One owner for the state machine. In P1,
   the runtime worker owns the socket, reconnect ladder, watchdog, and heartbeat
   sequence window; main sends visibility and resync requests and renders the
   status message. If worker transport is unavailable, the existing main path
   is the fallback with identical tests.
5. **Auth/session failure in a fetch worker.** Keep bearer-token ownership on
   main; if P3 performs authenticated frame fetches, define a 401 → main refresh
   → retry message protocol, or start P3 as projection-only over raw pages
   fetched by main. Never persist tokens in a worker cache.
6. **Worker crash/blocked queue hangs the UI.** Main never blocks waiting for a
   worker response. Worker `onerror`/`messageerror` falls back to the main
   implementation for subsequent work; in-flight content requests time out or
   are dropped leaving the previous safe DOM content; runtime uses the existing
   main transport fallback.
7. **No-bundler import graph or static serving breaks.** Worker entry is a
   served module under `/client/workers/`; imports use relative `/client` and
   `/shared` modules. Add a static-serving test and a real-browser worker smoke
   test; do not introduce a build step for this campaign.
8. **Memory/cache growth in workers.** Bound every worker cache by entry count
   and bytes; clear on session/view changes; terminate/detach on app teardown;
   never retain raw frame history beyond the active page/cache window.

### Security and authority invariants

- Same-origin trusted worker code only; no `eval`, remote scripts, or dynamic
  imports from message data.
- Main remains the final sanitization authority for rendered HTML in early
  phases. Worker markdown output is treated as untrusted data; existing
  `sanitizeRenderedNode()` / allowlist tests remain mandatory. If a later phase
  returns a typed node plan instead of HTML, the plan is still validated against
  the same tag/attribute allowlist on main.
- Worker messages are schema-validated; unknown message kinds and malformed
  payloads are ignored/reported, never thrown into the app loop.
- No secrets, auth tokens, user profile data, or arbitrary file paths in
  diagnostics; existing `guardClientOperation` error boundaries remain active on
  main.

## 5. Target architecture

### 5.1 Ownership split

| Layer | Owner | Responsibilities |
| --- | --- | --- |
| Main thread | `KikxApp` + controllers + DOM | User input, authoritative `app._state` / ReactiveState, DOM creation/patch, focus/selection/scroll, layout reads/writes, typing priority, final sanitization, `syncFrameThread` / keyed updates, user drafts. |
| `runtime-ingest-worker` | Transport/protocol worker | EventSource (or fetch-stream fallback), SSE framing, JSON parse, event classification, question/scope pre-gate using a small snapshot, frame event keyed coalescing/cap, connection status, reconnect ladder, watchdog, heartbeat-sequence detection, bounded batch posting. |
| `content-prep-worker` | CPU prep worker | Markdown parsing to safe HTML or typed node plan, bash highlight tokenization, tool output JSON parse/pretty-format, optional large text normalization. Bounded priority queue with latest-wins and cancellation. |
| `frame-data-worker` (P3) | Frame page/filter worker | Raw frame-page fetch/parse (auth protocol decided in spike) and/or projection/filter/thread-render/dedupe for page source; returns compact page items only. |
| `layout-plan-worker` (P4) | Pure scroll math worker | Optional scrollview `LayoutPlan` from measured page/item heights and epochs, as specified in `scrollview-campaign.md` §5.7/5.7a. No DOM, no scroll writes; main owns measurements and applies only current-epoch patches. |
| Main fallback | Existing code paths | Used when Worker/module-worker/EventSource-in-worker is unavailable or worker errors; same pure functions, same specs. |

### 5.2 Message envelope and lifecycle

All worker messages use one small, versioned envelope:

```js
{
  v: 1,
  kind: 'request' | 'response' | 'event' | 'control' | 'error',
  id: 'opaque-request-id',
  type: 'runtime.batch' | 'content.markdown' | 'content.bash' | 'frame.page' | 'layout.plan' | ...,
  key: 'sessionID:frameID | page | frameID', // coalescing/staleness key where relevant
  revision: 0,   // per-key monotonic revision for latest-wins
  epoch: 0,      // view/session/page generation for stale-result rejection
  priority: 0,   // 0 user/visible, 1 near viewport, 2 idle/prefetch
  payload: {}
}
```

- Worker entry points: `src/client/workers/runtime-ingest-worker.mjs`,
  `src/client/workers/content-prep-worker.mjs`, optional
  `frame-data-worker.mjs` / `layout-plan-worker.mjs`.
- Client facades: `src/client/lib/worker-client.mjs` (feature detect, spawn,
  request/reply, cancellation, error fallback, bounded queue) plus one thin
  adapter per worker. Pure pipelines live in shared modules so main fallback and
  worker run identical code.
- Feature detection: `typeof Worker === 'function'` plus a module-worker smoke
  message; URL resolved with `new URL('./workers/...', import.meta.url)`. A
  query/dev flag (`?workers=off` or debug toggle) disables workers for A/B and
  fallback diagnosis without changing behavior.
- No worker is created until first needed; worker failure falls back to the main
  path; workers are terminated on app teardown/pagehide; telemetry is bounded.
- Main never `await`s a worker on the interactive path without a fallback:
  streaming text still uses the existing stream path; markdown replacement waits
  for worker result only per frame and keeps existing content until a current
  revision arrives.

### 5.3 P1 — `runtime-ingest-worker`

**Scope:** move the transport + protocol pipeline, not app state.

- Worker owns the EventSource (or `fetch` + stream fallback) and connection
  state machine:
  - receive/parse SSE event + JSON (`parseRuntimeEventResult` moved to a pure
    shared module);
  - classify event types, drop unknown events, maintain heartbeat sequence
    window, reconnect ladder (rung schedule), stale handshake/stream watchdog;
  - maintain a bounded frame-event map keyed by `sessionID:frameID` (newest
    supersedes) with existing 500-event overflow eviction; coalesce
    `question.*` rows by id, `session.saved` by session id, and
    `plugin.changed` by plugin/action signature instead of flushing each one
    separately;
  - post at most one batch per ~16 ms flush window (timer; main can request
    immediate flush/visibility drain), plus connection status messages.
- Main sends config snapshots only when changed: `selectedSessionID`,
  `frameFilters`, `sessionSearch`, visibility, scope/session ancestry snapshot
  needed for question filtering, typing/apply pause flag. It does not send
  `app._state`.
- Main receives batches and applies them through the existing state/DOM path
  (`processFrameRuntimeEvents` or a batch-aware version of it). Main retains
  typing-priority deferral, the final queue safety cap, `syncFrameThread`,
  `syncInboxList`, and all state writes. Worker should pause/resume posting when
  main is typing, while continuing to coalesce in its bounded map.
- Preserve reconnect/heartbeat/liveness behavior and existing `EventSource`
  injection seams:
  - keep the existing main path behind a facade so
    `spec/client/stream-failure-mid-burst-spec.mjs` and
    `spec/client/runtime-events-heartbeat-seq-spec.mjs` still pass;
  - add a worker protocol unit spec with a fake `MessagePort`/fake EventSource;
  - add a real-browser puppeteer smoke test asserting a `Worker` is constructed
    and main `EventSource` count is 0 when workers are enabled (and fallback
    still works when `Worker` is forced undefined).

**Acceptance:** existing runtime/SSE client specs pass on both paths; synthetic
streaming burst shows per-event main-thread parse/dispatch cost removed; live
typing/scroll show no regression; reconnect/heartbeat/watchdog tests pass;
status messages and resync behavior unchanged.

### 5.4 P2 — `content-prep-worker`

**Scope:** offload pure content preparation, keep DOM application on main.

1. **Markdown:** extract the pure parser/sanitizer contract from
   `src/client/lib/markdown-renderer.mjs` into a worker-importable pure module.
   Worker request carries text + mode (`raw` or rendered) + revision; worker
   returns safe HTML string initially (or a typed safe node plan in phase 2 if
   profiling shows main `<template>`/sanitize cost is material). Main keeps the
   final allowlist/sanitize pass in the first phase; `reconcileMarkdown()` applies
   the result only if the frame still has the same revision/text and is mounted.
   Do not send streaming deltas to this worker; keep `stream` path synchronous
   text (`setTextIfChanged`) and prep markdown only when the content kind is
   markdown.
2. **Bash highlighting:** worker receives text and returns token descriptors
   `{ text, className }[]`; main creates text/span nodes without HTML. Preserve
   exact token classes and `highlightBashNodes` parity. Only request for visible
   or expanding tool output above a measured threshold; small snippets may stay
   sync.
3. **Tool output JSON:** for large stored outputs on expand, worker does
   `JSON.parse` + pretty-print or structured summary and returns plain text;
   main creates the `pre`/`code` nodes. Keep main fallback and existing
   truncation/returnedBytes behavior.
4. **Priority/cancellation:** visible expanded/streaming final frames first;
   page mount frames next; offscreen/prefetch lowest. Latest-wins per
   `frameID/kind`; cancel/ignore stale revisions; bounded queue; no unbounded
   cache. If result is late, leave previous content untouched (never clear DOM
   on request).

**Acceptance:** byte-for-byte/rendered parity corpus for markdown and bash
highlighting; existing DOM identity/focus/scroll specs pass; no raw HTML
injection regression; synthetic long-markdown page load shows reduced main
long tasks; worker-unavailable fallback produces identical output.

### 5.5 P3 — `frame-data-worker` (conditional after measurement)

`KikxThreadPageSource.loadPage()` currently performs `projectFrameMessages`,
filtering, `threadRenderFrames`, and dedupe on main after JSON parse. Candidate
offload:

- **Start option A (lower risk):** keep `fetch`/auth on main, send raw page
  payloads to worker for projection/filter/thread-render/dedupe; return only
  compact page items. This still incurs JSON parse on main, so only worth it if
  profiling shows projection/filter CPU is significant.
- **Option B (bigger win, more protocol):** worker fetches frame pages with
  Authorization header snapshot, parses JSON, projects/filters, returns bounded
  items. Main handles 401 refresh/retry messages; token remains main-owned.
- Keep page epoch/cancellation: a newer page/filter/query request invalidates
  older responses; never let an old page's items overwrite a newer filter/search.
- Page-source parity tests: order, tool-call/result pairing, hidden/deleted
  filters, search query, duplicate seam removal, total-pages growth, cache
  eviction, and search/filter scroll anchors.

**Acceptance:** all page-source/scrollview/filter specs pass; old page/filter
responses ignored; large page/filter change main long tasks reduced; auth
failure falls back/retries without losing the session.

### 5.6 P4 — `layout-plan-worker` (conditional; inherits scrollview plan)

Implement only if P0 measurement shows pure scroll planning/arithmetic remains
material after DOM budget and scroll-scan fixes. Follow the protocol already
specified in `scrollview-campaign.md` §5.7/§5.7a:

- main sends measured page/chunk heights, `inputEpoch`, `pageEpoch`, `planID`,
  visible range, focal target;
- worker returns `LayoutPlan`/DOM patch plan/offsets/focal target; main remains
  sole owner of `ResizeObserver`, `getBoundingClientRect`, `scrollTop` writes,
  focus and layout;
- stale plans with mismatched epochs are discarded; one in-flight plan plus
  latest queued; user input/momentum cancels scroll corrections; small-session
 /main fallback obeys the same epochs.

**Acceptance:** the existing scrollview plan's tests (delayed worker response,
stale epoch drop, out-of-order plans, user gesture cancellation, 50/150/500 ms
latency responsiveness) plus browser identity/scroll specs.

### 5.7 P0 main-thread work that must not be mislabeled as worker work

These are main-thread fixes that multiply the benefit of every worker phase:

1. **Verify and pin existing page budget enforcement on the scroll path (U1).**
   `installScrollBudgetListener()` already calls `_enforceLoadedPageBudget(center)`
   on scroll rAF, and the kanban has a READY row for the missing behavioural spec
   (`_enforceLoadedPageBudget` has zero spec hits). Add the failing-first spec
   (scroll, page-jump, clear; idle negative control) and re-measure the current
   ≤7-page bound with a >800-frame fixture; only fix enforcement if the spec
   exposes a gap. Without a bounded DOM, worker savings are masked by layout and
   DOM scans.
2. **Coalesce the uncoalesced runtime event classes.** Question/session/plugin
   events currently flush per event; coalesce by id/session/action in the same
   window as frame events (or first in a main-side batch path, then in the P1
   worker). Preserve ordering and scope semantics; this is the smallest
   immediate relief for the question-dense live lag report.
3. **Memoize markdown preparation.** Add a bounded keyed cache for
   `(frameID/text revision, raw mode)` in `reconcileMarkdown()`/renderer so
   unchanged frames and repeated text do not re-parse every flush; ensure cache
   stays bounded and invalidates on mode/text changes. P2's content worker then
   reuses the same revision keys.
4. **Add a flush-time/long-task budget spec.** Add a deterministic client or
   browser-adjacent timing test around `flushFrameRuntimeEvents` so a future
   regression cannot silently make the UI "laggy" again (the 2027-01-01 report
   found zero timing/long-task assertions under `spec/client`).
5. **Replace per-scroll full DOM scans in `kikx-frame-scroll-lock.mjs` /
   `scroll-focus.mjs`.** Cache item indices/heights or use page-level
   intersection data; avoid `querySelectorAll('kikx-frame-item')` plus
   `getBoundingClientRect()` for every item on each scroll frame. Keep layout
   reads on main; the worker can receive measured heights for pure math later.
6. **Avoid repeated filter normalization.** Normalize `frameFilters` once per
   batch/page and pass a normalized predicate/context into
   `frameMatchesWindowFilters`, rather than re-normalizing per frame; keep
   parity with server/client shared predicate tests.
7. **Fix scroll debug logger hygiene (U4).** Gate prototype patching behind
   enabled/debug mode and add specs, or keep it out of this campaign as a small
   independent fix; do not mix it into worker migration.
8. **Search observer coverage (U2)** is already wired through
   `bindScrollViewSearchObservers()` in `scroll-view-performance.mjs` and pinned
   by `frame-search-observer-puppeteer.mjs` per the kanban; keep it green and do
   not re-implement it.

## 6. Delivery phases and gates

### Phase 0 — Baseline, instrumentation, and prototype spike

- Add opt-in debug/perf instrumentation (no production overhead when off):
  `performance.mark/measure` around runtime event dispatch, page projection,
  markdown render, tool output render, scroll apply; Long Task observer and
  queue/clone counters in debug mode; name main vs worker phase timings.
- Re-run the existing hermetic fixture measurement (1200+ frames, streaming
  burst, typing, scroll-to-top-and-back, search/filter) at current HEAD and
  record main-thread long tasks, INP-ish input latency, DOM node counts, and
  `postMessage` clone latency for realistic batches. Include a question-dense
  7-party synthetic burst modeled on the 2027-01-01 live report so the
  uncoalesced question/session/plugin path is measured explicitly.
- Spike worker serving/import path with a no-op module worker in dev Chrome and
  one Node unit harness using a fake port; verify `/client/workers/*` static
  serving and module imports.
- Land P0 immediate-relief/quick-win experiments (verify/pin existing U1 budget
  enforcement + add its missing spec, coalescing question/session/plugin events,
  markdown memoization, scroll-scan index, flush budget spec) before claiming
  worker wins; record their separate effect.
- **Exit:** baseline numbers recorded; the team can say which of parse,
  projection, markdown, DOM apply, and layout dominates.

### Phase 1 — Shared pure pipeline + worker client harness

- Extract pure runtime pipeline and content prep functions into modules
  importable by both main and worker without DOM/localStorage dependence.
- Build `worker-client.mjs` with feature detection, envelope, request/reply,
  cancellation, bounded queue, error fallback, worker lifecycle; add unit specs
  with fake `MessagePort`.
- Add `?workers=off` / debug A/B switch; no default behavior change yet.
- **Exit:** pure functions have parity tests; no-op worker round-trip and
  fallback tests pass in Node and one browser smoke test.

### Phase 2 — Runtime-ingest worker live

- Implement worker transport + coalescing + connection/liveness state machine;
  wire `runtime-events-connection.mjs` / `kikx-runtime-events.mjs` facade; keep
  main fallback.
- Port/extend SSE specs for worker path; add burst/typing/visibility browser
  test and metrics.
- **Exit:** synthetic streaming burst removes per-event parse/dispatch from
  main; existing SSE reconnect/heartbeat/question-scope/DOM update specs pass;
  no stale overwrite or missed wake/frame behavior.

### Phase 3 — Content-prep worker

- Markdown worker + cache/revision/fallback; bash highlight tokens; large tool
  output JSON formatting.
- Add parity corpus, DOM identity/focus/scroll, stale-result, and worker-error
  tests; benchmark page-mount and long-message cases.
- **Exit:** main markdown/highlight long tasks measurably reduced; identical
  rendered output; no input/focus/scroll regression.

### Phase 4 — Frame-data/filter worker (decision gate)

- Use Phase 0/3 measurements to decide Option A (projection only) vs Option B
  (fetch+parse+projection) and whether search/filter page-source work warrants
  offload. Do not start if profiling says network latency/DOM apply dominate.
- **Exit:** page/search/filter parity, stale-page tests, auth/fallback tests;
  measurable reduction in page/filter main-thread time.

### Phase 5 — Layout-plan worker (conditional)

- Only if measurements justify; follows scrollview plan epochs/cancellation;
  no DOM/layout ownership moved.
- **Exit:** scrollview protocol tests + browser input-responsiveness tests.

### Phase 6 — Hardening and rollout

- Worker error/timeout fallback telemetry, bounded caches, teardown, docs
  updates, feature-flag default decision.
- Run full unit/client/ui suites; no production deploy without separate owner
  authorization (deployment boundary remains unchanged).

## 7. Test and measurement plan

### Functional/architecture gates

- Existing client specs (currently 1,638 in the 2026-12-31 audit) stay green on
  both worker-enabled and worker-disabled paths.
- SSE specs:
  - `spec/client/stream-failure-mid-burst-spec.mjs`
  - `spec/client/runtime-events-heartbeat-seq-spec.mjs`
  - all `frame.updated` in-place/no-rebuild puppeteer specs
  - question scope/Inbox and session.saved tests
- Pure parity tests:
  - runtime `parse → route → coalesce → queue` outputs byte-identical to main
    reference for normal, poisoned, burst, overflow, heartbeat, reconnect cases;
  - markdown output/sanitization corpus; bash token class/text parity; tool JSON
    formatting/truncation parity; page-source projection/filter/order/dedupe
    parity.
- Browser worker tests:
  - real module Worker constructed in dev/page context; static import path works;
  - when Worker unavailable/errored, main fallback produces correct UI;
  - stale revisions/epochs never overwrite newer frame/filter/query state;
  - typing and scroll remain responsive under synthetic SSE burst;
  - page budget/eviction test with >800 frames scroll-to-top-and-back;
  - DOM identity/focus/scroll assertions from the existing UI lanes remain
    unchanged.
- Hang discipline: all specs bounded (unit/watchdog ≤ 10 s, browser lane ≤ 90 s
  with per-test timeout and cleanup in `finally`); no test waits on an unmocked
  worker/network stream; worker tests terminate/cleanup in `finally`.

### Metrics and acceptance targets (set from Phase 0 baseline, not invented)

- **Runtime:** zero main-thread >50 ms long tasks attributable to SSE parse /
  route / coalescing during a synthetic streaming burst; main per-burst dispatch
  CPU reduced by a measured margin; `postMessage` queue depth bounded; no lost
  frames or duplicate question updates.
- **Content:** main markdown/sanitize/highlight time per page mount reduced by a
  measured margin; no increased cumulative layout shift/scroll jump from async
  replacement; DOM nodes reused; no stale content.
- **Scroll/UI:** after scroll-to-top-and-back, mounted item count stays within
  the page budget (≤ target pages × page size, measured against the 1,200-item
  baseline); scrolling with 1,200+ raw frames has no >50 ms long tasks from
  item scans; typing under stream preserves focus/value/caret and stays under
  one-frame budget.
- **Reliability:** worker error/fallback rate visible in debug telemetry; no
  unhandled `messageerror`/`onerror`; no memory growth in worker caches across
  session switches.
- **No regression:** all existing client/SSE/scroll/filter/search specs green;
  production build has no new required bundler or external dependency.

## 8. Risks and mitigations

| Risk | Likelihood / impact | Mitigation |
| --- | --- | --- |
| Structured-clone overhead erases parse savings | Medium / high | Coalesce and bound worker→main batches; send compact deltas; measure clone/queue latency in Phase 0; keep DOM apply on main; reject a worker phase if measured net loss. |
| Workers mask the DOM-growth problem | High / high | P0 page budget/eviction and scroll-scan fixes are a gate; track mounted items/nodes alongside worker metrics. |
| Stale worker response overwrites newer frame/filter/user state | Medium / high | Revision/epoch on every request/response; main validates current key/session/view before apply; latest-wins; cancel/drop stale; user drafts/focus untouched. |
| Slow content worker delays SSE worker | Medium / high | Separate runtime-ingest and content-prep workers; never run markdown/highlight in the ingest worker; priority user/visible over prefetch. |
| Connection/heartbeat/reconnect regression | Medium / high | One explicit state-machine owner in worker; port all reconnect/heartbeat/liveness specs with fake EventSource; main fallback path and visibility protocol tested. |
| Worker fetch/auth break (Phase 4 Option B) | Medium / medium | Keep token ownership main; explicit 401 refresh/retry messages; start Option A projection-only if protocol risk outweighs measured gain; fallback to main fetch. |
| No-bundler module path/CSP/static serving issue | Low / high if missed | Use `/client/workers` relative imports; add static-serving + real-browser worker smoke test; no build step. |
| Worker memory/cache growth or leaked workers | Medium / medium | Bounded size/count caches; clear per-session/view; terminate on teardown; telemetry counters; specs for cleanup. |
| Sanitization/security regression | Low / severe | Main remains final sanitizer in early phases; keep markdown allowlist/DOM sanitize tests; validate message schema; no HTML from untrusted sources; security review before typed-node-plan shortcut. |
| Test flakiness from async workers | Medium / medium | Deterministic fake-port unit tests + bounded real-browser smoke tests; no unmocked waits; cleanup in `finally`; run both worker-on and worker-off paths. |
| Scope creep into virtual DOM / layout engine | Medium / high | Explicit non-goals; preserve exact frame/markdown output; worker returns data/plans, main applies; no tree diff. |

## 9. Non-goals and deferred items

- No moving `app._state` or ReactiveState into a worker.
- No DOM creation, DOM measurement, focus/selection, or scroll writes in a
  worker; no OffscreenCanvas requirement.
- No virtual DOM, deep equality diff, or full-state scans.
- No `SharedArrayBuffer`/`Atomics` in the initial campaign (cross-origin
  isolation headers are not part of the current server contract; use
  revision/epoch messages and cancellation tokens).
- No worker for tiny localStorage/auth/theme operations or the scroll debug
  logger.
- No default-on production deployment until all gates pass and the owner
  authorizes a separate deploy; no changes to `:3001`/`:3002` separation or
  production topology as part of this plan.
- No server-side rewrites in this campaign; server frame window/filter
  contracts stay authoritative and shared predicate parity tests stay green.

## 10. Open owner decisions (recommendations in parentheses)

1. **Do P0 DOM-budget/eviction + scroll-scan reductions in the same wave before
   P1 runtime worker?** Recommendation: yes — they are measurable now and
   prevent workers from hiding a still-unbounded mounted DOM.
2. **After acceptance gates, enable workers by default in dev and keep an A/B
   off switch?** Recommendation: yes; default-on only after real-browser burst,
   typing, scroll, and fallback tests pass; production deployment remains a
   separate owner-authorized action.
3. **Phase 4 frame-data worker: allow authenticated fetch in worker, or start
   with projection-only?** Recommendation: start projection-only unless Phase 0
   measurement shows main-thread JSON parse/network page payloads are material;
   if fetch moves, define 401/refresh protocol and security review first.
4. **Should the content worker return safe HTML or a typed node plan in phase
   3?** Recommendation: start with safe HTML + existing main sanitizer (low
   risk), then adopt a typed node plan only if profiling shows main template
   parsing/sanitization is a top cost; never move final trust boundary off main
   without a dedicated security review.
5. **Phase 5 layout-plan worker now or after P1–P3?** Recommendation: after
   P1–P3 and only if P0 measurements show scroll math remains hot; keep the
   scrollview plan's protocol as the contract.
