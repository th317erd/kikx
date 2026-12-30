---
title: Move all SSE frame management into a WebWorker (UI-thread hold-up)
status: current (investigation complete; design constraints recorded — implementation not started)
doc_type: report
audience: [developers, maintainers]
---

# Issue: Move all SSE frame management into a WebWorker (UI-thread hold-up)

- **Requested by:** owner (Wyatt), 2026-12-30T21:26Z
- **Owner's words (verbatim):** "I want all SSE frame management inside a WebWorker... we are holding up the UI thread way too much"
- **Type:** performance / architecture — client
- **Severity:** high — every live frame event (streaming commits arrive continuously) is received, parsed, routed, coalesced and applied to the DOM on the UI thread
- **Environment stamp:** measured 2026-12-30T14:29:44 → 14:30:19 −07:00, HEAD `5bacc2c9`; read-only investigation — zero file edits, staged 0, docs porcelain EMPTY
- **Status:** investigation complete; design has open constraints (below). Draft only — coordinator holds the repo write.

## Observation — the complete main-thread path, file:line

There is **no WebWorker anywhere in `src/`** (grep `new Worker` in `src/client` = 0 hits; the only `Worker(` in src is `frame-runtime.mjs:606 startScheduledFrameWorker`, a Node timer loop unrelated to the browser). Every stage below runs on the page's thread today:

1. **Wire receive + SSE framing parse** — `src/client/components/runtime-events-connection.mjs:120`
   `let source = new globalThis.EventSource(EVENT_SOURCE_ROUTE);`
   Listeners at `:125` (`'open'`), `:126` (`'error'`), `:128` (one per type in `RUNTIME_EVENT_TYPES`) → `app._runtimeEventsDispatch`. Guard: `:114` `if (typeof globalThis.EventSource !== 'function')`.
2. **JSON parse of every payload** — `src/client/components/kikx-runtime-events.mjs:57-58`
   `function dispatchRuntimeEvent(app, event)` → `let parsed = parseRuntimeEventResult(event);` — a full `JSON.parse` per delivered event, on main.
3. **Route/dispatch** — entry `kikx-app.mjs:314` `this._runtimeEventsDispatch = (event) => {…}` → `onRuntimeEvent` (`kikx-runtime-events.mjs:51`, wrapped in `guardClientOperation('kikx-runtime-events.dispatch')`). Branches (all main):
   - `frame.added|frame.updated|frame.phantom` → `queueFrameRuntimeEvent(data)` at `:144-147`
   - `question.asked|answered|updated` → `applyRuntimeQuestionEvent` at `:153-156`; scope gate inside (`:498` export; drop rule `if (allowed.length === 0) return;` at `:525`, block ≈ `:504-531`)
   - `session.saved` → `upsertSession` + `_syncSessionShell()`/`_requestRender()` ≈ `:130-143`
   - informational events → `scheduleRuntimeReconcile` (`:181`, rAF-coalesced; comment: "coalesced so a burst of commits during streaming produces at most one cheap task per frame")
   - heartbeat → `evaluateHeartbeatSeq`; unknown types intentionally ignored ("Re-rendering the whole app for an event we do not understand is never correct, and it is exactly the kind of blanket rebuild that can freeze the UI.")
4. **Queue + coalesce (main)** — `queueFrameRuntimeEvent` `:285+`: keyed coalescing ("Same session+frame: the newest payload supersedes the queued one, so a streaming frame occupies one slot instead of one per commit"), overflow cap `MAX_PENDING_FRAME_RUNTIME_EVENTS = 500` (`:49`) → `evictFrameRuntimeOverflow`, then `scheduleFrameRuntimeFlush`.
5. **Flush (main)** — `flushFrameRuntimeEvents` `:336-371`: typing-priority deferral (`let typingUntil = Number(app._composerTypingUntil)…`, comment "Typing is the one interaction that must never wait behind a frame update"), `processFrameRuntimeEvents` under guard, `drainFrameRuntimeRefresh` (dropped-window refetch → `_loadFrames` network calls), visibility drain `:373` (`installFrameRuntimeVisibilityDrain`, flush on `visibilitychange`). rAF scheduling helper: `kikx-app-helpers.mjs:122-131 scheduleAnimationFrame` (W8 hidden-tab `setTimeout` fallback, comment `:109`).
6. **DOM apply (main, inherently)** — `kikx-chat-view.mjs:261-262` guarded `item.updateFrame(...)`, `:572` mini path, `:636-640 _createFrameItem` → `document.createElement('kikx-frame-item')` + `item.updateFrame`; `kikx-frame-item.mjs:92 updateFrame` → `_reconcile()` `:490` (guarded `:503`) → `kikx-frame-item-content.mjs:25 reconcileFrameContent` → `:94 reconcileMarkdown` (markdown re-render). Inbox: `kikx-inbox-list.mjs:237 syncInboxList` (DOM walks via `querySelector` at `:238-241`).

## Per-event main-thread cost (code-path inventory — NOT profiled, no ms claimed)

Per delivered event, on the UI thread: (a) browser SSE framing parse; (b) `JSON.parse` of `event.data`; (c) guard + route branch (map/set ops, scope-set construction for questions); (d) queue key build + supersede/evict logic; (e) rAF/timer scheduling bookkeeping; (f) at flush: full content reconcile including markdown re-render + style/layout invalidation for every touched frame item. Burst behavior today: N commits coalesce to 1 slot per frame+session, and informational events to ≤1 rAF task — but flush still walks the touched set, and `question`/`session`/`plugin` events are uncoalesced per event. Mitigations already present (they reduce cost, they do not relocate it): keyed supersede, 500-cap eviction, typing-priority deferral, unknown-event ignore, rAF+hidden-tab scheduler, visibility drain, guardClientOperation error boundaries, AEOR patch-based reconcile (`patchAttributes/patchProperties/createKeyedList` re-exported from `/vendor/aeor-web-components/reconcile.js`, `src/client/lib/aeor-ui.mjs:10-15`).

## Worker boundary constraints (measured)

1. **DOM must stay on main** — `document.createElement` (`kikx-chat-view.mjs:638`), `querySelector` DOM walks (`kikx-inbox-list.mjs:238-241`), custom-element registry. Worker scope = **receive / parse / route / coalesce / queue only**; the apply step stays main.
2. **State coupling** — `app._state` is a main-thread singleton over vendored `ReactiveState` (`src/client/lib/aeor-ui.mjs:7` `export { ReactiveState } from '/vendor/aeor-web-components/reactive-state.js'`; state modules under `src/client/state/`). The worker cannot hold it ⇒ the crossing must be messages only; no shared mutable state.
3. **Structured-clone cost** — every worker→main message clones its payload. Frames are plain JSON (no DOM refs) so they are cloneable, but the design only wins if the worker absorbs (a)+(b)+(d) and ships **one coalesced message per flush window**, not one message per event. Clone size of a burst batch is the first thing to spike.
4. **Connection/liveness bookkeeping splits awkwardly** — `connectRuntimeEvents`/`noteRuntimeEvent`/watchdog/reconnect rung logic mutates `app` fields (`runtime-events-connection.mjs:120-145`, `noteRuntimeEvent` body, `onRuntimeEventsOpen` ~`:171+`), and status writes go through `setConnectionStatus(app,…)` (~`:103`). Moving the socket to the worker means these become inbound messages; heartbeat-seq evaluation (`evaluateHeartbeatSeq`) reads `app._sseEventsBetweenHeartbeats` (`kikx-runtime-events.mjs:75-77`) — decide which side owns the seq window.
5. **Spec seams** — the SSE specs inject `globalThis.EventSource` (`spec/client/stream-failure-mid-burst-spec.mjs:139-141` and `:199-201`; `spec/client/runtime-events-heartbeat-seq-spec.mjs:26`). A worker move must keep an injectable seam (worker module entry that accepts a transport factory) or these specs are rewritten.
6. **Greenfield worker infra** — no existing worker module, bundling, or message protocol in the client; worker script would be served as a plain module (no bundler in this codebase — ES modules served directly), so worker-side imports must resolve from `src/client/` paths as-is.

## Spec coverage for the three subjects — PINNED (greps measured, spec/ only)

- **`EventSource`** → 6 spec files / 122 hits — incl. `spec/client/stream-failure-mid-burst-spec.mjs` (reconnect ladder, "exactly one reconnect per rung"), `spec/client/runtime-events-heartbeat-seq-spec.mjs`
- **`frame.updated`** → 16 spec files / 37 hits — incl. `spec/ui/puppeteer/commit-runtime-event-puppeteer.mjs:162-163` ("must update the existing item in place" / "must not rebuild the frame list"), `typing-under-load-puppeteer.mjs`, `user-message-delivery-puppeteer.mjs:184`, `raw-markdown-puppeteer.mjs`, stagehand compaction-frame emitters
- **`syncInboxList`** → 4 spec files / 21 hits — `inbox-view-rebuild-spec.mjs`, `render-mutate-batch4-spec.mjs`, `question-draft-preservation-spec.mjs` (incl. `:225` "refuses to repaint when the list is not on screen")

## Expected vs actual

- **Actual:** SSE wire → JSON parse → route → coalesce → DOM reconcile all execute on the UI thread; frame bursts contend with typing, scrolling, and paint (the owner's observed hold-up).
- **Expected:** the worker owns receive/parse/route/coalesce/queue; the main thread receives batched, already-coalesced messages and performs only the DOM apply; typing-priority and the 500-cap behavior are preserved; zero behavior change to in-place update guarantees.

## Suggested fix / next investigation step

1. **Extract a pure pipeline first:** `parse → route-decision → coalesce → queue` as functions that run identically on main (today) and in the worker (target) — keeps `dispatchRuntimeEvent`/`queueFrameRuntimeEvent` semantics byte-portable.
2. **Move the transport:** construct `EventSource` inside the worker (supported in workers) or parse SSE via `fetch` + `ReadableStream` there; watchdog/reconnect-rung logic moves with it; status changes arrive as messages feeding `setConnectionStatus`.
3. **Coalesce in the worker** using the existing newest-supersedes key; post ONE message per rAF window containing the drained batch; main feeds it into the existing `flushFrameRuntimeEvents`/`processFrameRuntimeEvents` unchanged.
4. **Keep on main:** typing-priority check, DOM apply, `syncInboxList`, scope-filtered question application (or move only the filter and keep apply main — decide in spike).
5. **Spike before committing to the design:** (a) structured-clone size/time for a realistic burst batch; (b) worker import graph under this no-bundler serving model; (c) heartbeat-seq + visibility bookkeeping ownership; (d) injectable transport seam for the two FakeEventSource specs.
6. **Acceptance:** existing suites for all three pinned subjects pass (6/16/4 files); devtools shows no `dispatch/parse` main-thread work during a synthetic burst; `commit-runtime-event-puppeteer` in-place/no-rebuild guarantees unchanged.

## Evidence (first-party probes, all exit 0)

- `proc-2e747ffc93ec88d0` — inventory: EventSource/route/reconcile/worker/spec/scroll greps (14:29:44 −0700)
- `proc-5a4ff19cf5deaae1` — path sed reads: connection consume block, route head, scope filter, chat-view apply points, AEOR imports, spec counts (14:30:10)
- `proc-53f8bf54f237f2d5` — `onRuntimeEvent`/queue/flush bodies, dispatch wiring (`kikx-app.mjs:314`), `scheduleAnimationFrame` (14:30:19)
- Repo hygiene across all probes: zero file edits, `STAGED=0`, `git status --porcelain -- docs/` EMPTY, HEAD `5bacc2c9`.
