# Scrollview + state + render-mutate campaign — final report

Status: **completed** 2026-12-11 — every phase below is merged, lane-gated and
live-verified where noted. One follow-up commit (`kikx-processes` sweep) is
parked locally awaiting a foreign docs-gate fix on `origin/main`.

Owner mission (2026-12-09): the scrollview/pagination experience was "really
really bad — 90% of UI", plus a project-wide NO-TEARDOWN-ON-REDRAW order, plus
render-mutate tests for EVERY component. This closes that campaign.

## What was wrong (root causes, in the order they fell)

1. **Reconnect flash loop (`7695b766`).** Nine `AgentMessage`s stranded at
   `content.status:'streaming'` kept `hasLiveFrames()` true, so the watchdog
   force-reconnected a healthy socket every ~58s; each reconnect was a full
   resync = the visible flash. Fix: freshness gate (`STALE_LIVE_FRAME_MS`
   120s, aeordb µs>1e14→ms). Live proof: a forced SSE drop reconnected in
   **6.76s** with frames 381→382 merged, item nodes stable, zero new errors.
2. **Owner bug #1 — the DUMP / "Loading page…" wipe loop (`da2f11ed`).**
   Plain frame loads did a full-window replace + full render, dumping the
   list before the new paint. Fix: same-session refreshes MERGE keyed
   (`mergeSessionFrameWindow`) instead of swapping. Vendor scrollview was
   verified correct (cached rawPages, render-after-data).
3. **Stranded-streaming data repair.** Client read-repair (`07c4afcc`) +
   server visible-strand finalize on entry load (`3b2bfc04`), layered against
   boot recovery which owns HIDDEN strands (its detector requires
   `hidden===true`). Live count after: **0 visible streaming strands** across
   all 12 recent sessions.
4. **Vacuous identity (the honesty audit, `9609393c`).** The shell harness's
   `app` was a plain facade, so `transplantShellSkeleton`'s
   `prevShell.parentNode !== app` gate failed every paint, the fallback
   stacked a fresh `DIV.kikx-shell` per render, and every identity assertion
   silently bound a STALE first shell. Also: harness stubs disabled the whole
   capture/restore path, and mini-dom lacked `replaceWith`/`value`/`scrollTop`/
   `getBoundingClientRect`/`.style`/viewport defaults. Fixed at the source;
   identity tests became real.
5. **Chain + reconciler (phase 1 `72964422`, phase 2 `901028a9`).** Merged
   bar + statusbar became shell-level keeps (children refresh — a whole-node
   keep had frozen bar content, breaking settings chrome); the thread section
   builds ONCE per session and reconciles through `view.update → syncFrames`.
   All six identity todos are now real green contracts (cluster 19/19, 0
   todo). Phase-2's store must hold a REALIZED node — the DSL proxy bug was
   found via `String(nodeType)` throwing.
6. **Vendor reconnect bug (aeor-web-components `a043f4b` + `af41169`).**
   The shell graft MOVES the scrollview node; `disconnectedCallback` killed
   the ResizeObserver + settle timer but left `_listenersBound` set, so the
   preserve latch never cleared and search-era ghost pages stood after the
   true tail (`f4320` vs `f5000`). Fix: idempotent `_ensureRuntimeHandles()`
   on both connect paths + Node `unref` so harness processes exit.
7. **Parity/closeout (`be5b2800`).** Production-shape parity harness (host
   titlebar), geometry-vs-style split, three real CSS pins (shared box
   `color`/`line-height`, `.kikx-frame p` specificity + `white-space`, shared
   close-glyph grey), popup context refresh in `_patchRender` (a kept popup
   outlives its `configure(sessionID)`), explicit `pinBottom` for query
   changes, preserve-refeed marker so a reused view is never force-jumped.

## Live drill evidence (UmbraLink, visible tab, 2026-12-11)

- **Reconnect timeline:** drop → CLOSED through t+3.2s → watchdog reconnected
  **t+6.76s** → resync `/frames` + `/questions` both 200 → items stable,
  0 loading events, 0 new errors.
- **Wheel boundary (the original trigger #1):** 4/18 loaded pages → 12 real
  `input.wheel` events → **15/18 pages, items 243→928 (never vanished)**,
  0 loading events, 0 wipes, 0 new errors, cache-first page materialization.
- **Screenshot via UmbraLink:** browser-realm
  `PageThumbs.captureToCanvas({fullViewport,fullScale})` + `IOUtils.write` →
  `/tmp/umbra-shot-drill.png` (2536×1276) — thread rendered, no Loading, no
  gap, statusbar `Connected`.

## Totals

- Pushes: 8 kikx + 2 vendor on this arc, every one gated on unit lane 0
  (side-path around the foreign pair); final estate on the merged tree:
  unit 0 (my side), playwright 36/36, puppeteer 68/68 (my tree), proof pass;
  stagehand classified env (keyless-Ollama fallback is standing design —
  banner present during green estates too).
- Render-mutate campaign: batches 1–9 + chain phases, identity contracts all
  real (19/19, 0 fail, 0 todo in the shell cluster).
- Hygiene: `kikx-processes` orphan prune (24h newest-file gate) live-proven
  **9,151 → 424 dirs, 54MB → 3.0MB** (commit `b1e6c54f`, parked local while
  `origin/main` is red on a foreign docs gate).

## Related

- Plan: [scrollview campaign plan](../plans/scrollview-campaign.md)
- State doctrine: [client user-state integrity](../plans/client-user-state-integrity.md)
