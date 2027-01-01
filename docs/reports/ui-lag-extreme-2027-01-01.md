---
title: "Extreme Kikx UI lag — discriminated suspects: main-thread SSE flush × render-volume amplification (measured inventory, not profiled)"
status: current
doc_type: defect-writeup
date: 2027-01-01
severity: high
env:
  date: 2027-01-01T12:51:08-07:00
  head: 2a035282602b4baf1275f0e2936bce7b1c821996
  staged: 0
  porcelain: "3 foreign entries (M spec/ui/spike/canvas-cards/spike-results.json, ?? MEMORY-2026-12-28.md, ?? docs/plans/command-execution-seam-addendum-duplication.md) — all pre-existing, untouched"
author: Tempo (browser perf lane)
landing_recommendation: "docs/reports/ui-lag-extreme-2027-01-01.md + docs/README.md index line"
---

# Observation

User verbatim (2027-01-01T19:32Z): "the UI for Kikx is EXTREMELY laggy right now by the way"
Evidence screenshot: /home/public/wyatt-desktop/Pictures/Screenshots/session-2027-01-01-19-32-48.530.png
OCR: [OCR_PENDING — issued first per brief; fold in on return; flagged here rather than invented]

Context that matters: "right now" = a live session with 7 parties and a very high
frame/question event rate, at HEAD `2a035282` (2027-01-01T12:43:14-07:00).

# Discriminated hypotheses (ranked)

| # | Suspect | Verdict type | Evidence | One-line why it ranks here |
|---|---------|--------------|----------|-----------------------------|
| 1 | Main-thread SSE flush walks touched set + markdown re-render per event (`flushFrameRuntimeEvents`) | MEASURED path inventory; ms NOT profiled | `kikx-runtime-events.mjs:51-54` (onRuntimeEvent, main thread) → `:56` parse → queue → flush `:336-371` (`processFrameRuntimeEvents` + `drainFrameRuntimeRefresh`); full report `docs/reports/sse-frame-webworker-2026-12-30.md` §"Per-event main-thread cost" | Every delivered event does parse+reconcile+style invalidation on the UI thread; the already-filed WebWorker issue (commit `973e1c3d`) exists precisely because this never moved off-thread |
| 2 | Render volume: frame window hydrates 120/start and PAGES ACCUMULATE with no eviction | MEASURED (Rook's 2026-12-27/30 browser runs) | `DEFAULT_FRAME_WINDOW_LIMIT = 120` `kikx-data.mjs:257`; DOM growth measured in `docs/reports/2026-12-27-ui-perf-measurements.md` U1: 1200 frames → 1200 mounted `<kikx-frame-item>`, **43,426 nodes**, "does not come back down" | Amplifier: cost of hypothesis 1 scales with mounted-item count, not visible viewport — a long reading session makes each flush proportionally heavier, matching "EXTREMELY laggy **right now**" |
| 3 | Uncoalesced event classes: question/session/plugin events flush per-event | MEASURED (sse report §burst behavior) | `docs/reports/sse-frame-webworker-2026-12-30.md:38` — "question/session/plugin events are uncoalesced per event"; server cap `DEFAULT_SSE_COALESCE_LIMIT = 200` `src/server/events.mjs:22` | This exact session is question-dense (inbox + 25-cap `question-create`), so the one class that does NOT coalesce is the class firing most |
| 4 | Server-side request latency / backlog | PARTLY MEASURED, mostly stale | `docs/kanban.md:385` (commit `9e48d28f` evidence): :3002 GET `/` was 20.6-21.2 s, re-probed live at 0.51-0.74 s vs /health 0.011-0.017 s during PID rotation — **down but still ~30-50× /health** | Real but secondary: static-HTML stall affects load/reconnect, not steady-state typing/scroll lag; no backlog probe run this turn |
| 5 | markdown-renderer per-frame cost | MEASURED structure, cost NOT profiled | `src/client/lib/markdown-renderer.mjs` = 723 lines, `grep -c "cache\|memo"` = **0** (no caching); called per frame item `kikx-frame-item.mjs:13` (`renderMarkdownToElement`) | Full re-parse of touched frames on every flush with no memoization — folds into #1 as the dominant per-item term |

# Diagnosis (file:line, first-party reads this session)

- Entry: `src/client/components/kikx-runtime-events.mjs:51-54` — `onRuntimeEvent` wraps
  `dispatchRuntimeEvent` in `guardClientOperation('kikx-runtime-events.dispatch', …)`; payload
  parse at `:56`. All of this runs on the UI thread.
- Flush: `kikx-runtime-events.mjs:336-371` — `flushFrameRuntimeEvents` (typing-priority
  deferral `:341-352`, then `processFrameRuntimeEvents` under guard `:357-359`, then
  `drainFrameRuntimeRefresh` `:360` which can issue `_loadFrames` network refetches).
  Re-schedules itself if queue non-empty `:366-368`.
- Visibility drain: `installFrameRuntimeVisibilityDrain` `:375-380+` (flush on
  `visibilitychange` — tab return dumps the whole queue in one task).
- Render volume: `src/client/components/kikx-data.mjs:257` `DEFAULT_FRAME_WINDOW_LIMIT = 120`;
  paging helper `:328`, `_loadFrames` limit default `:388`/`:516`. No eviction path measured
  (U1: DOM accumulates to whole thread, 43,426 nodes @1200 frames — measured, one fixture).
- Markdown: `kikx-frame-item.mjs:13` imports `renderMarkdownToElement`;
  `markdown-renderer.mjs` has zero cache/memo hits (grep measured, exit 0).
- Server: SSE coalesce window `src/server/events.mjs:22` (200), gateway `runtime-event-gateway.mjs:5`.
- [inference, labeled] Cross-check of hypotheses 4 vs 1-3: steady-state interactive lag
  (typing/scroll during this session) is client-bound; the server stalls gate load/reconnect.
  Not separated by a live network waterfall this turn.

# Prior artifacts (cited, not re-derived — Rook owns measurement lane)

- `docs/reports/sse-frame-webworker-2026-12-30.md` (commit `973e1c3d`): complete main-thread
  path, per-event cost inventory (explicitly NOT profiled, no ms claimed), worker-boundary
  constraints, spec coverage — the file that already names this lag class.
- `docs/reports/2026-12-27-ui-perf-measurements.md` + `2026-12-27-ui-perf-lane-brief.md`:
  U1 DOM accumulation measured; U2 search-observer P6 cleared (8.1 s scroll, zero long tasks,
  per-keystroke 13-24 ms vs ~16.7 ms rAF floor); U3 scroll listeners cleared.
- Kanban rows (commits `9e48d28f`/`2ee49cb6`): :3002 stall history + downgraded live numbers.

# Spec coverage verdict

- Flush path: FUNCTIONALLY pinned — `spec/client/stream-failure-mid-burst-spec.mjs:24,178`,
  `typing-frame-deferral-spec.mjs:11,22`, `frame-render-containment-spec.mjs:31,148,178`,
  `oversized-frame-body-spec.mjs:18,64`, `thinking-rack-repaint-spec.mjs:29,80-126`,
  `emotion-character-reachability-spec.mjs:39,120`.
- Timing/budget: **UNHANDLED** — `spec/client/client-boot-performance-spec.mjs` asserts fetch
  timeout/AbortSignal behavior only (lines 29-55, read), no ms assertions; grep for
  `longTask|performance.now|entryType` under spec/client returns **zero** hits; long-task
  observation exists only in spec/ui/puppeteer scroll specs (Rook's lane).
  No spec fails when flush gets slow → regression-invisible.

# Expected vs actual

- Expected: typing, scrolling, and frame updates stay within one ~16.7 ms frame budget while
  events stream; queue work is either coalesced (all classes), moved off-thread (worker issue),
  or bounded by mounted DOM.
- Actual (user report + measured structure): UI "EXTREMELY laggy" during a high-rate session;
  flush does parse+full reconcile+markdown re-render on the UI thread per touched frame, question/
  session/plugin events bypass coalescing, mounted DOM grows without bound, and no test notices.

# Suggested fix order

1. Land the WebWorker relocation per `sse-frame-webworker-2026-12-30.md` suggestions (worker
   absorbs parse+queue+coalesce; one coalesced message per rAF window; clone-size check on batch).
2. Extend coalescing to question/session/plugin events (today's session-dense workload hits
   exactly the uncoalesced class) — smallest change, immediate relief.
3. Memoize `renderMarkdownToElement` per (frameID, contentHash) so flush reconcile skips
   untouched markdown.
4. Bound mounted DOM eviction (U1's open item) so per-flush cost tracks viewport, not history.
5. Add a flush-time budget pin (long-task or performance.now assertion in a client spec) so
   this class of regression is no longer invisible.
6. Re-probe :3002 GET `/` vs /health over a wider window before deciding if stall #4 needs its
   own fix (kanban row already tracks it).

# Reproduction

1. Open a long, question-dense session with 7 parties streaming frames (as at 2027-01-01T19:32Z).
2. Type/scroll while frames and question events arrive — input and scroll stutter.
3. [inference] DevTools Performance: expect long tasks during `flushFrameRuntimeEvents` walks —
   NOT captured this turn (no browser trace run; OCR screenshot pending fold-in).

# Evidence stamps

- `date -Is` → 2027-01-01T12:51:08-07:00; `git log -1` → 2a035282602b4baf1275f0e2936bce7b1c821996;
  STAGED=0; porcelain 3 pre-existing foreign entries before/after; no git writes.
- Probes (all read-only, exit 0 unless noted): proc-c45a768694d0ad3e (limit grep),
  proc-414e8d26245e3f63 (reports list, rc=1 from wc on missing path — kikx-runtime-events.mjs
  lives under components/), proc-edb08f80501a6789 (lib listing + queue grep),
  proc-809cf33a7703756b (sse report map), proc-fe0dbf0e9528c259 (ui-perf report map),
  proc-62a8cff840ae89ad (frame-limit grep), proc-cefcfc53720a8b4d (kanban :3002 rows),
  proc-35820f2e5420e82f (markdown wc + spec grep), proc-02638f37258398b7 (flush spec coverage),
  proc-3d483bb8842c2f49 (boot-spec grep, renderer call site, cache grep), proc-0e0c7c89e4abcbc8
  (env stamp), read-file ranges kikx-runtime-events.mjs:51-62/330-380.
