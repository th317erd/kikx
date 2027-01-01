---
title: "Implementation body of work — 2027-01-01: draft-restore guard fix, UI-lag follow-ups, Participants modifier parity (compiled from landed reports + filed feedback)"
status: current
doc_type: plan
date: 2027-01-01
env:
  date_is: "2027-01-01T13:50:46-07:00"
  head: 3867548cba282f9faf5f516d8160b8ff5923665b
  head_is_lsremote: true
  staged: 0
  porcelain: "3 foreign entries (M spec/ui/spike/canvas-cards/spike-results.json; ?? MEMORY-2026-12-28.md; ?? docs/plans/command-execution-seam-addendum-duplication.md) — untouched"
author: Tempo (drafted for coordinator Kestrel, who authors final text and lands it)
landing_recommendation: "docs/plans/implementation-body-2027-01-01.md + docs/README.md index line (plans are gate-indexed)"
---

# Implementation body of work — 2027-01-01

**What this is.** An ordered package of implementation-ready items compiled from
sources read first-party this session: the two landed reports
(`docs/reports/draft-restore-regression-2027-01-01.md` and
`docs/reports/ui-lag-extreme-2027-01-01.md`, both committed at `70760bac`) and the
filed Participants-modifier feedback report (`/feedback/feedback-6312d2cf929d6a4982acf9c9.md`,
via stored output `61604DB5FA735084`). Every anchor below is **quoted from those
sources, not re-derived** (measurement: direct reads of all three this session).

**What this is NOT.** Implementation itself belongs to the implementation team.
This package performs zero source edits; it orders, defines done, names proofs,
and flags owner decisions. Draft only — the coordinator authors final text,
verifies, and lands it.

**Ordering rationale (one line each):**
- **BW-1 first** — only *high*-severity item whose symptom fires on every session
  switch/rebuild (wrong text into the wrong session's composer = data-integrity risk).
- **BW-2 second** — *high* severity but the top two suspects are already partially
  addressed upstream (WebWorker P0/P1/P2 series, below), so remaining work is
  delta + measurement, not greenfield.
- **BW-3 third** — *medium* severity, single file + spec, fully self-contained;
  smallest blast radius, ships last.

**Env stamp:** `2027-01-01T13:50:46-07:00`, HEAD
`3867548cba282f9faf5f516d8160b8ff5923665b` == `git ls-remote origin main` (both
measured this session), staged 0. Note HEAD has moved well past the reports'
`2a035282` stamp — see "Upstream context" before starting BW-2.

---

## BW-1 — Guard the afterRender draft-restore path (draft-restore regression)

- **Source report:** `docs/reports/draft-restore-regression-2027-01-01.md`
  (committed `70760bac`; report env stamp HEAD `2a035282`).
- **Source anchors (quoted from the landed report):**
  - The unguarded path: `kikx-frame-scroll.mjs:144-148` inside `afterRender` —
    `if (!app._state.draft && snapshot.composerValue) { app._state.draft = snapshot.composerValue; syncComposerDraft(app, snapshot.composerValue); }`
    plus the unconditional paint at `:147-148`; capture at `:91`.
  - The guarded reference path: `composer-drafts.mjs:154-281`
    (`activateComposerDraftSession`) — session-identity guard `:162`
    (`if (app._activeComposerDraftSessionID === sessionID) return null;`),
    sent-tombstone `draftMatchesSent` `:71-79` consulted at `:176`/`:214`,
    timestamp reconcile `:229-246`; called from `kikx-shell-builders.mjs:186`.
  - Cross-session reachability: `selectSession` (`kikx-editors.mjs:322-343`)
    sets `selectedSessionID` `:324`, re-renders `:335`, **never clears
    `_state.draft`** (report: grep = zero writes).
  - Regression history: `7d1421af` (2026-10-30) *introduced* the
    `snapshot.composerValue` restore (`git log -S` = this commit only);
    `7663d2ae` (2026-12-23) guarded only the activation path — `git show --stat`
    = 10 files, `kikx-frame-scroll.mjs` **absent** → exactly why "still isn't
    fixed"; `e7b1739b` (2026-10-25) built the tombstone store consulted only by
    the activation path.
  - Spec verdict: activation path PINNED (`composer-drafts-spec.mjs` tests
    `:160/:172/:202/:250/:273`; `composer-send-delivery-spec.mjs:105/113/130`);
    afterRender path **UNHANDLED** — `grep -rn "composerValue\|shell rebuild" spec/client spec/ui`
    = zero hits for `:144-148`.
- **The change (one paragraph):** Make every restore path share the activation
  path's three guards. (1) Guard `kikx-frame-scroll.mjs:144` with the same
  session identity the sibling restore uses — require `!sessionChanged` and,
  stronger, `app._activeComposerDraftSessionID === sessionID`. (2) Export a
  read-only wrapper over `draftMatchesSent` (e.g. `composerDraftWasSent(sessionID, draft)`)
  and refuse the restore when it matches, so one tombstone store governs every
  path. (3) Restore only on verified loss: require the pre-rebuild textarea value
  to equal `controller.text` for the *same* session before trusting
  `snapshot.composerValue`. (4) Reset/rebind `_state.draft` in `selectSession`
  (`kikx-editors.mjs:322`) so session switches never carry composer text across
  identities.
- **Files owned:** `src/client/components/kikx-frame-scroll.mjs`,
  `src/client/components/composer-drafts.mjs` (export only),
  `src/client/components/kikx-editors.mjs`; new/extended assertions in
  `spec/client/` (see proof).
- **Definition of done:** the afterRender path applies all three guards;
  `selectSession` clears/rebinds `_state.draft`; the two manual repros from the
  report (cross-session paint; sent-text re-entry during a rebuild) no longer
  reproduce; spec suite green.
- **Required proof:** extend `spec/client/composer-drafts-spec.mjs` **or** add a
  new spec file pinning the afterRender path — three assertions per the report's
  suggested fix #5: (a) no restore on same-session rebuild when the model was
  deliberately cleared, (b) no restore across `sessionChanged`, (c) no restore
  of tombstoned text; plus a `selectSession` cross-session assertion (report
  suggested fix #4). Run `node --test` on the touched specs + the docs gate.
- **Dependencies / ordering:** **independent** — no other package item touches
  these files. Can ship first and alone.
- **Blast radius:** client-only (composer state + draft persistence calls; the
  server PUT path itself is untouched).
- **Open product decisions (owner):**
  - *Clear-intent semantics:* what counts as "verified loss" worth restoring?
    (rebuild wipe vs deliberate clear vs send-cleanup) — the report names the
    distinction but the threshold is a product call.
  - Whether `_state.draft` reset in `selectSession` should preserve a per-session
    draft map (restore on switch-back) or simply drop text on switch (report's
    fix #4 is the minimal drop; a per-session map is a larger design).

---

## BW-2 — UI-lag remaining deltas + measurement (after WebWorker P0–P2)

- **Source report:** `docs/reports/ui-lag-extreme-2027-01-01.md`
  (committed `70760bac`; report env stamp HEAD `2a035282`).
- **Source anchors (quoted from the landed report):**
  - Suspect 1, main-thread flush: `kikx-runtime-events.mjs:51-54`
    (`onRuntimeEvent`) → `:56` parse → flush `:336-371`
    (`flushFrameRuntimeEvents` = typing deferral `:341-352`,
    `processFrameRuntimeEvents` `:357-359`, `drainFrameRuntimeRefresh` `:360`
    which can issue `_loadFrames` network refetches), re-schedule `:366-368`,
    visibility drain `:375-380+`. Full prior report:
    `docs/reports/sse-frame-webworker-2026-12-30.md` (commit `973e1c3d`),
    explicitly "NOT profiled, no ms claimed".
  - Suspect 2, render volume: `DEFAULT_FRAME_WINDOW_LIMIT = 120`
    `kikx-data.mjs:257` (paging `:328`, `_loadFrames` defaults `:388`/`:516`);
    measured U1: 1200 frames → 1200 mounted items, **43,426 DOM nodes**, "does
    not come back down" (`docs/reports/2026-12-27-ui-perf-measurements.md`).
  - Suspect 3, uncoalesced events: question/session/plugin events flush
    per-event (`sse-frame-webworker-2026-12-30.md:38`); server cap
    `DEFAULT_SSE_COALESCE_LIMIT = 200` `src/server/events.mjs:22`.
  - Suspect 5, markdown: `markdown-renderer.mjs` = 723 lines,
    `grep -c "cache\|memo"` = **0**; called per frame
    `kikx-frame-item.mjs:13` (`renderMarkdownToElement`).
  - Spec verdict: flush path functionally pinned (`stream-failure-mid-burst-spec.mjs:24,178`;
    `typing-frame-deferral-spec.mjs:11,22`; `frame-render-containment-spec.mjs:31,148,178`;
    `oversized-frame-body-spec.mjs:18,64`; `thinking-rack-repaint-spec.mjs:29,80-126`;
    `emotion-character-reachability-spec.mjs:39,120`); timing/budget
    **UNHANDLED** — `client-boot-performance-spec.mjs:29-55` asserts fetch
    timeout only; grep `longTask|performance.now|entryType` under `spec/client`
    = 0 hits.
  - Report's fix order (quoted): (1) WebWorker relocation; (2) extend coalescing
    to question/session/plugin events; (3) memoize `renderMarkdownToElement`
    per (frameID, contentHash); (4) bound mounted-DOM eviction; (5) flush-time
    budget pin; (6) re-probe :3002 GET `/` vs /health.
- **UPSTREAM CONTEXT (measured this session — do not duplicate):** since the
  report's stamp, the implementation team shipped a 6-commit WebWorker series at
  current HEAD `3867548c` (all pushed, HEAD == ls-remote):
  - `828c0805` / row `2fd6bbcd` — **P0-A: coalesce question/session/plugin runtime
    events** → this *is* report fix-order item **#2**, already shipped.
  - `731eeae7` / row `0760c621` — **P0-C: opt-in perf marks/counters + flush
    timing budget** → partially closes the "no timing pin" gap (item #5).
  - `bd354d36` / row `aaf6f2b5` — P1-A: pure runtime pipeline + worker client harness.
  - `06d1dcef` / row `07811d88` — P2-A: content-prep markdown worker +
    revision-safe DOM apply → partially addresses item **#3** (markdown off the
    main thread; memoization may still be owed — verify).
  - `785277ae` / row `3867548c` — **P1-B: runtime-ingest WebWorker with main
    fallback** → the core of item **#1** (the sse-frame-webworker relocation).
  - `ac0e6529` / row `e5f19115` — **P2-B: bash tokens + large JSON tool output to
    content worker** → further main-thread relief for tool frames.
  - *Note:* the dispatch brief's commit↔row labels were swapped; this mapping is
    re-measured from `git log --oneline -12` output (proc-96ba5a5a83a54f0b).
- **Remaining work (delta after the series):**
  1. **Verify, don't assume:** confirm P1-B actually drains the
     `flushFrameRuntimeEvents` walk off-thread in the serving path (report §Diagnosis
     anchors) and quantify with P0-C marks — the report's "ms NOT profiled" limit
     still stands until measured.
  2. **Mounted-DOM eviction (report item #4):** `DEFAULT_FRAME_WINDOW_LIMIT=120`
     with no eviction path — U1's 43,426-node accumulation is untouched by the
     worker series (worker moves *compute*, not mounted volume). Implement window
     eviction so per-flush cost tracks viewport, not history.
  3. **Markdown memoization (report item #3, residual):** P2-A moved prep
     off-thread; the renderer still has 0 cache/memo hits — confirm whether
     per-(frameID, contentHash) memoization is still owed after P2-A.
  4. **Timing-budget spec pin (report item #5, residual):** P0-C added runtime
     marks; `spec/client` still has 0 `longTask|performance.now|entryType` hits —
     convert the runtime budget into a spec assertion so regressions fail a test.
  5. **:3002 probe (report item #6):** re-probe GET `/` vs /health over a wider
     window; decide whether the stall needs its own fix (kanban row already tracks).
- **Files owned:** `src/client/components/kikx-data.mjs` (eviction),
  `src/client/lib/markdown-renderer.mjs` + `kikx-frame-item.mjs` (memo if owed),
  `spec/client/` (budget pin), measurement notes in `/tmp` or a follow-up report.
- **Definition of done:** P1-B/P2-A coverage verified with measured numbers (or a
  named gap); eviction bounds mounted DOM during the U1 scenario; memoization
  verdict recorded (shipped-by-P2-A or implemented); at least one spec asserts a
  timing/flush budget; :3002 probe verdict recorded.
- **Required proof:** P0-C perf marks showing flush time before/after in a
  long-session scenario; DOM node count under U1-like load after eviction (target:
  bounded, not monotonic); spec file with a `performance.now`/long-task assertion
  (name: new or extended `spec/client/client-boot-performance-spec.mjs`); probe
  output for :3002.
- **Dependencies / ordering:** depends on the WebWorker series being *at* HEAD
  (measured: yes, `3867548c`); items 2–5 are mutually independent and can be
  split across implementers. Does NOT depend on BW-1 or BW-3.
- **Blast radius:** client-heavy; item 5 (:3002 probe) is read-only server-side
  measurement.
- **Open product decisions (owner):**
  - Eviction policy: hard window (drop oldest) vs virtualize (keep state, unmount)
    — memory vs scroll-position UX tradeoff.
  - Whether the flush-budget pin should be a hard spec failure or a soft budget
    (P0-C is opt-in today).

---

## BW-3 — Participants popup modifier parity (mirror the Filter menu)

- **Source:** filed feedback report `/feedback/feedback-6312d2cf929d6a4982acf9c9.md`
  (severity medium, category bug, created `2027-01-01T19:55:02.942Z`; read via
  stored output `61604DB5FA735084`).
- **Source anchors (quoted from the filed report):**
  - Filter contract (reference): `kikx-frame-filter-popup.mjs:413-424`
    `_handleRowClick` — `:417` `event.ctrlKey === true || event.metaKey === true`
    → `onlyFilter`; `:419` `else if (event.shiftKey === true)` → `allFilters`
    set-toggle; `:423` else → `toggleFilter`.
  - Participants actual: `kikx-participants-popup.mjs:421-427` row click =
    `event.preventDefault(); popup._cycleParticipant(key);` — **event modifier
    state never read**; `_cycleParticipant(key)` at `:227` takes only the key and
    always does `nextParticipantFilterState(current)` tri-state advance; call
    site `:426` drops `event`. File-wide grep `altKey|metaKey|shiftKey|ctrlKey`
    = **0 hits**. Button handler `:102-105` ignores modifiers too — but the
    Filter button (`:118`) also ignores them, so button parity already holds;
    only **row handlers** diverge.
  - Spec verdict: Filter modifiers PINNED (`frame-filter-popup-spec.mjs:66-68`
    synthetic ctrlKey/metaKey/shiftKey; `:207`/`:219` ctrlKey isolation;
    puppeteer `frame-filter-popup-puppeteer` references modifiers); Participants
    **UNHANDLED** — all 8 matching spec files (`participant-filter-popup-spec`,
    `participant-filter-react-spec`, `session-participants-spec`,
    `participants-button-restore-spec`, `topbar-search-eye-grouping-spec`,
    `render-mutate-shell-harness`, `puppeteer/participant-filter-puppeteer`,
    `status-toolbar-overlay-puppeteer`) = 0 hits for `ctrlKey|metaKey|shiftKey`.
  - Regression context (labeled inference in the report): `4fe8d303` introduced
    the tri-state rows; the modifier contract was never ported.
- **The change (one paragraph):** Pass `event` from the row click site
  (`kikx-participants-popup.mjs:421-427`) into the handler and branch exactly as
  `_handleRowClick` does: Ctrl/Cmd → isolate that participant ("only"), Shift →
  toggle the whole participant set, plain click → keep the existing tri-state
  cycle. No trigger-button change (parity already equal with Filter's `:118`).
- **Files owned:** `src/client/components/kikx-participants-popup.mjs`;
  assertions in `spec/client/participant-filter-popup-spec.mjs`.
- **Definition of done:** modified clicks on Participants rows behave exactly as
  the Filter menu's `_handleRowClick:417-419`; plain-click tri-state unchanged;
  spec suite green.
- **Required proof:** extend `spec/client/participant-filter-popup-spec.mjs`
  using the `frame-filter-popup-spec.mjs:66-68` synthetic-event pattern — three
  assertions (ctrlKey isolation, shiftKey set-toggle, plain tri-state preserved).
- **Dependencies / ordering:** **independent** of BW-1 and BW-2; smallest item,
  ships last (medium severity, single file).
- **Blast radius:** client-only, one component.
- **Open product decisions (owner):**
  - *Tri-state "only" semantics:* does Ctrl/Cmd+click pin the row to one specific
    filter state, or isolate-by-some-other-meaning on a tri-state row? The filed
    report explicitly flags this as a product call before implementation.

---

## Pending items (join on checkpoint)

- **Tilde `~/` + relative path resolution in ShellTool executions** — user verbatim:
  *"Tilde paths `~/`, and relative paths `src/...` still don't work. All paths
  should resolve from the CWD. ShellTool executions should always set the current
  CWD."* Rook's investigation is in flight (focused todo; `/tmp/rook-tilde-path/ISSUE-shelltool-cwd-tilde-relative.md`
  on checkpoint). **This becomes BW-4** — append it here with the same structure
  (anchors, DoD, proof, dependencies, blast radius, owner decisions) the moment
  Rook's checkpoint lands and the coordinator accepts it. Expected blast radius:
  core/tools (exec spawn sites) — likely server/runtime-side, different owner
  than BW-1/BW-3.

## Upstream context (already shipped — verify, don't rebuild)

Covered inline under BW-2: the WebWorker P0-A/P0-C/P1-A/P1-B/P2-A/P2-B series
(`828c0805`, `731eeae7`, `bd354d36`, `06d1dcef`, `785277ae`, `ac0e6529` with
kanban rows `2fd6bbcd`, `0760c621`, `aaf6f2b5`, `07811d88`, `3867548c`,
`e5f19115`) is at HEAD `3867548c`. BW-2's remaining work is explicitly the
*delta* past that series.

## Out of scope (stated explicitly)

- **Implementation itself** — this package edits no source; coding, testing, and
  shipping belong to the implementation team. This draft (and the coordinator who
  lands it) performs zero source edits.
- **The provider empty-completion investigation** (Zav hand-off, MiMo/Halyard
  lanes) — a separate body of work; not merged here so this package stays tied to
  the three 2027-01-01 filed/landed defect sources.
- **Anything awaiting the owner decisions listed per item** — those gate their
  items; do not resolve them silently.

## Owner decisions needed (consolidated)

1. BW-1: clear-intent semantics for draft restore; per-session draft map vs drop-on-switch.
2. BW-2: eviction policy (hard window vs virtualize); flush-budget pin as hard failure vs soft.
3. BW-3: tri-state "only" semantics for Ctrl/Cmd+click on a Participants row.

---
Investigation/compilation only: zero repo file edits; staged 0; porcelain
unchanged (3 foreign entries); no git operations. Inference vs measurement
labeled throughout; anchors quoted from the landed/filed sources, not re-derived.
