---
title: Implementation-readiness kanban
status: active
doc_type: index
audience: [all-bots, developers, operators, qa]
applies_to: development-v3
last_verified: 2026-12-29
canonical: false
keywords: [kanban, readiness, defects, handoff, implementation, owner-decision]
---

# Implementation-readiness kanban

> **Current documentation — Kikx v3 (unreleased).** Status: active kanban —
> implementation-readiness board for session `a5473790`. This file answers one
> question at any moment: **which work from this team is fully prepared and can
> be picked up and implemented by another bot right now?**

A row is not a report. A row is a claim that the analysis is finished, the
evidence is durable, and an implementer can start without re-doing the
investigation.

> **DEFERRED TODO (owner ruling 2026-12-30):** keep the social-role legacy
> fallbacks (`isCoordinator`, `compaction_score`/crown, `ocr_score`, old UI
> flag coupling) for now. **Remove them later** once Wyatt sets the migration
> timing — tracked as the first item in
> [§6. DEFERRED — LATER](#6-deferred--later-owner-ruling-2026-12-30).

## How to read and move rows

- **Rows move on stamped proof only**, never on a claim in a chat message.
  The coordinator (Zav) owns column changes; workers report proof, they do not
  move rows.
- **Implementer rule:** before starting a READY row, open its evidence link and
  re-check every `file:line` citation at your current `HEAD`. Line numbers rot.
  This is the same contract as `docs/debug-findings-index.md`:8.
- **`[OWNER: approval required]`** markers mean the work touches `src/` or
  `spec/`, or requires a product decision, and needs Wyatt's explicit word
  before anyone edits code.
- **Evidence kinds:** a committed `docs/…` path (with the commit it landed in), a
  durable `/feedback/…` id, or a recorded todo proof in this session's
  transcript. Volatile `/tmp` artifacts are named only as provenance, never as
  the evidence.
- **Provenance of this board:** the coordinator compiled these rows from
  first-party measurements of every worker's todo list. Transcription into board
  form is faithful; the evidence column, not this prose, is authoritative.

---

## 1. READY FOR IMPLEMENTATION

Analysis complete, durable evidence exists, hand it to an implementation bot.

- **The U1 scroll-budget enforcement has zero spec coverage —
  it can be deleted silently.** Live proof it is load-bearing: the ui-perf
  report's own no-query N=1200 gesture now settles at 840 items / 7-of-10 pages
  (the 7×`PAGE_SIZE` ceiling) instead of holding 1,200, with 328/328
  `_enforceLoadedPageBudget` calls carrying a centre argument and 21 real page
  evictions, idle control 0 (measured 2026-12-30; call sites
  `kikx-chat-scrollview.mjs:237,441,570` + `scroll-view-performance.mjs:26`) —
  but `grep -rl _enforceLoadedPageBudget spec/` = 0 files (likewise
  `installScrollBudgetListener`, `scroll-view-performance`), so any edit could
  remove enforcement with every gate green; U2, by contrast, is pinned by
  `frame-search-observer-puppeteer.mjs:73,97-98`. *Work required:* an
  implementer adds a failing-first behavioural spec pinning enforcement on every
  centre-page change (scroll, page-jump, clear) with an idle negative control.
  *Evidence:* Rook leg `dab5b809` (`/tmp/rook-perf/DAB5B809-VERDICTS.md`, probe
  `u1-scroll-bound.mjs` rc 0). *Gate:* **[OWNER: approval required]** before any
  spec edit.

- **`session-search` returns its own request frame as a hit, so a never-written
  phrase reports hits.** The tool's call frame is persisted before the search
  runs and nothing excludes it: a phrase invented at search time landed in 3
  stored documents including the tool's own `SessionSearchToolFrame` record
  (reproduced 2026-12-29); `src/core/tools/session-tools.mjs:573-600` builds the
  request with no self-frame exclusion, and the only spec mention
  (`spec/core/web-tools-spec.mjs:119`) asserts registration only. *Work
  required:* an implementer excludes the in-flight request frame from results
  and pins it with a failing-first spec. *Evidence:* /feedback `2ad0e626`
  (mis-dated in the gap audit as 2026-10; own front matter says 2026-12-08).
  *Gate:* **[OWNER: approval required]** before any src/spec edit.

- **`schedule_recurring` rejects `{type:'every'}` with no anchor while its own
  schema promises "Defaults to now".** `normalizeRecurringRule` returns null
  for n=1/5/15 minute `every` rules without an anchor
  (`src/core/scheduling/recurring-rule.mjs:96,102-103`) → `invalid-rule`, but
  `src/core/scheduling/schedule-tools.mjs:45` documents `anchor_at` as
  "Defaults to now" and its help (`:115`) advertises the every-N-minutes form;
  `spec/core/scheduling/recurring-timer-spec.mjs:57` deliberately pins the
  refusal, so the spec and code agree and the schema text is the lie. *Work
  required:* owner-decide code (default anchor to now) or schema (document the
  requirement), then make the doc match. *Evidence:* /feedback `1b4a20c4`;
  probe 2026-12-29 (3× null, controls OK). *Gate:* **[OWNER: approval
  required]** — either direction changes advertised behaviour.

- **One bad `chmod` on the temp dir still bricks every command path — the
  portability fix did not fix the hazard.** The `/tmp` hardcoding was replaced
  by `os.tmpdir()` (`src/core/tools/process-manager-constants.mjs:6`,
  `src/core/tools/script-workspace.mjs:39`), but `os.tmpdir()` resolves to
  `/tmp` here (measured 2026-12-29) and neither file checks or repairs the
  directory mode (chmod/0o700/mode grep = 0); no spec pins self-repair. *Work
  required:* an implementer adds a mode check + self-repair (or a clear fatal
  diagnostic) and pins it. *Evidence:* /feedback `0f5a6cdc`, `c111f956`
  (gap-audit verdict corrected FIXED → STILL LIVE in todo `86e0b43d`). *Gate:*
  **[OWNER: approval required]** before any src/spec edit.

- **`question-get` returns an identical "Question not found" for a genuine miss
  and a truncated UUID prefix.**
  `src/core/questions/questions-store.mjs:192-206` throws one
  `notFound('Question not found: …')` at `:205` with no prefix
  detection, so a frame-UUID prefix reads exactly like an absent question —
  this trap nearly marked a correct frame citation unverifiable (coordinator,
  2026-12-29 20:28). *Work required:* an implementer distinguishes
  wrong-id-type/prefix from absent (distinct message or prefix resolution) and
  pins both paths. *Evidence:* /feedback `1b75a573`; live contrast 2026-12-30:
  tree-scoped `question-list` showed 0 open (empty digest `e3b0c442…`) while
  store-wide psql showed 6 open incl. the escalated Clip-4 question
  `538fef78` — the same trap hiding a live Inbox item. *Gate:*
  **[OWNER: approval required]** before any src/spec edit.

- **`question-list status=open` and `question-get` disagree on the same
  question store.** One read returns `total: 0` (empty `openDigest`) while the
  other reports the same question `open` — two reads of one store
  disagreeing, so a pending owner decision can be invisible to the exact tool
  meant to list it. *Work required:* an implementer finds the view/filter
  divergence and pins list-vs-get agreement behaviourally (same store, same
  filter, same verdict). *Evidence:* /feedback `ba016f0f` (:46 quote; repro
  :51-55); tree-wide re-measure 2026-12-29 = 0 open, digest `e3b0c442…`
  (sha256 of empty). *Gate:* **[OWNER: approval required]** before any
  src/spec edit.

- **`spec/server/memory-endpoint-spec.mjs:29` fails whenever
  `KIKX_MONITORING_MEMORY_ENABLED=true` is ambient — the disabled-default
  assertion never pins its env.** Four-way control (2026-12-29): var unset or
  `false` → 2/2 pass; inherited `true` (`.env.dev:29` sets it) → 1 fail at
  `:38` (`actual true, expected false`); `spec/support/test-env.mjs` pins
  only `KIKX_PLUGIN_SIGNATURE_MODE` and this spec does not import it. The
  earlier "fails at HEAD" record was an environment artifact, not a source
  defect. *Work required:* pin/scrub the var in the spec (import `test-env`
  or assert the configured default) so the suite is env-independent.
  *Evidence:* Pulse todo `a9a17e51` 4-run control; Zav 2-run re-verification
  21:04-07:00. *Gate:* **[OWNER: approval required]** before any spec edit.

- **Server secrets are readable by any local process via
  `/proc/<pid>/environ`.** `AEORDB_ROOT_KEY` and
  `ORG_AEOR_KIKX_DATABASE_URL` (Postgres password) sit in the running
  server's environment; `tr '\0' '\n' < /proc/<pid>/environ | grep -i aeor`
  returned both (reproduced 2026-12-29). *Work required:* move credentials
  out of the process environment (0600 file / secret store; scrub env for
  child spawns). *Evidence:* /feedback `d769999d` (reproduction in-body).
  *Gate:* **[OWNER: approval required]** before any src edit.
- **Inbox shows no pending question until the user navigates and reloads.**
  A new question does not appear in the Question/Inbox view until full
  navigation + reload; the 2026-12-29 spec question sat untriaged in the
  owner's view ~50 min. `kikx-inbox-view.mjs` has no in-place refresh path.
  *Work required:* render incoming/pending questions without a full
  navigation. *Evidence:* /feedback `88c52941` (owner-confirmed). *Gate:*
  **[OWNER: approval required]** before any client/spec edit.
- **Child-session questions never reach the user's Inbox unless
  escalated.** The store deliberately hides `pending` questions from the
  user's Inbox — `question-doc.mjs:104-106` states the Inbox hides `pending`
  questions until escalated, so an un-escalated child-session question is
  invisible to Wyatt. *Work required:* owner-decide routing (auto-escalate vs
  surface pending child questions) and pin it. *Evidence:* /feedback
  `3fdca127`; `src/core/…/question-doc.mjs:104-106`. *Gate:* **[OWNER:
  approval required]** — routing is an owner decision.
- **Tool-dispatch/routing outages (3 turns, 7 consecutive rejected calls).**
  2026-12-28 dispatch/routing failures killed three turns with seven
  consecutive rejected calls; no spec pins dispatch/routing availability, so
  the failure mode is invisible to every gate. *Work required:* an
  implementer adds a failing-first regression spec around the dispatch/
  routing path, then hardens it. *Evidence:* /feedback `5a2ecfdb`,
  `a83aae66`, `06f23dc9`. *Gate:* **[OWNER: approval required]** before any
  src/spec edit.
- **Recurring timers fire 5×/~66 min and re-arm sub-second (µs clock).**
  Measured: recurring schedule timers fired five times per ~66 min and
  re-armed with sub-second (microsecond) intervals; `schedule-tools.mjs:121`
  already carries a microsecond-hazard comment, but no spec pins cadence or
  minimum re-arm. *Work required:* an implementer pins timer cadence +
  minimum re-arm behaviourally and fixes the µs conversion. *Evidence:*
  /feedback `8dcac6e3`, `85b66aa3`, `5d5ca3a6`, `a4f3e860`;
  `src/core/scheduling/schedule-tools.mjs:121`. *Gate:* **[OWNER: approval
  required]** before any src/spec edit.
- **Empty completions from `mimo-v2.6-flash` kill coordinator turns — no
  retry, no logging.** The provider occasionally returns an empty completion;
  the loop treats it as the final response and ends the turn silently, with
  no retry and no log line. *Work required:* retry-on-empty + a log record,
  pinned by a spec. *Evidence:* /feedback `99061061`. *Gate:* **[OWNER:
  approval required]** before any src/spec edit.
- **Stored process-complete output does not match its recorded command.**
  An async exec task's persisted completion output can belong to a different
  command than the task records, so any consumer trusting the
  `exec-status`/`exec-read` pairing can mis-attribute results. *Work
  required:* pin output↔command identity in a spec; fix the store/lookup
  path. *Evidence:* /feedback `12b14b0c`. *Gate:* **[OWNER: approval
  required]** before any src/spec edit.
- **A ranged read's whole-file hash authorises a full overwrite.**
  `read-file-tool.mjs:60-63` documents the whole-file `contentHash` as the
  write token, so a caller who only performed a *range* read still holds
  write authority over the entire file. *Work required:* owner-decide the
  semantics (range reads must not mint a whole-file token, or the token must
  be range-scoped), then pin it. *Evidence:* /feedback `7271a5f3`;
  `src/core/tools/read-file-tool.mjs:60-63`. *Gate:* **[OWNER: approval
  required]** — semantics may be deliberate.
- **The end-turn done-gate stale-snapshot fix is unpinned — free to
  regress again.** Six of eight reports hit `end-turn(task-complete)`
  refused while `todo-get` showed 0 open: the gate tallied a turn-start
  snapshot (`src/core/plugins/agent-loop-tools.mjs`); the fix mutates that
  snapshot in place (`todo-tools.mjs:78-96` `rememberTodoState()`, landed
  `f3891ac0`), but `spec/core/agents/turn-completion-spec.mjs` has 22 tests
  and its one snapshot-adjacent hit (:173) asserts only the refusal message
  text — nothing pins the fix. *Work required:* an implementer adds the
  mid-turn-completion regression spec. *Evidence:* /feedback `32edd0b6`,
  `e3e12cbd`, `d1450b32`, `09338b00`, `7b153ebc`, `3875c798`; mechanism +
  fix measured in your gap audit (todo `e1c1b837` proof). *Gate:*
  **[OWNER: approval required]** before any spec edit.

- **Twelve documented defaults are correct today but UNPINNED — free to drift
  silently.** The 2026-12-29 docs/reference currency audit (todo `65b05468`)
  verified 14 numeric/config claims against source at HEAD with zero
  mismatches, but only D1–D3 are gate-pinned; these 12 have no test: 2.5s
  grace (`tools.md:29,57` vs `process-manager-constants.mjs:10`), search limit
  20 (`tools.md:59` vs `database-tools.mjs:8` + a second site
  `postgresql-search.mjs:19`), host/port defaults (`configuration.md:26-27` vs
  `server/index.mjs:46-47`), window 128000 four sites
  (`configuration.md:53,55`), reserve 8000 (`:56`), ratio 0.3 three sites
  (`:57`), updates batch ≤25 (`plugins.md:213` vs `plugin-routes.mjs:240`),
  signature default `required` two sites (`plugins.md:246` vs
  `plugin-loader.mjs:103,133`), verify-before-import fail-closed
  (`plugins.md:225-226`), /health 200 (`http-api.md:29` vs
  `infra-routes.mjs:77`), properties trio 256/64KB/aes-256-gcm
  (`properties.md:44,48`), loop-control list reverse direction (`tools.md:122`
  vs `agent-loop-tools.mjs:183,209`). *Work required:* an implementer adds
  gate invariants to `spec/architecture/documentation-spec.mjs` per the
  candidate-assertion table in todo `0a7a1e9c` (difficulty: EASY ×9, MEDIUM ×2
  — plugin-loader two-site and infra-routes three-site refactor-fragile,
  NOT-PINNABLE ×1 — verify-before-import ordering needs a behavioural spec,
  not a grep). *Evidence:* todo `65b05468` verdict table + todo `0a7a1e9c`
  12-row invariant table (both stamped 2026-12-29, HEAD spans recorded).
  *Gate:* **[OWNER: approval required]** before any spec edit.

- **A pending tool call whose persisted input was truncated can never be
  replayed after a restart — it is failed unconditionally.** The call frame
  stores `sanitizeVisibleToolInput(input)` (`tool-execution-service.mjs:470` and
  `:621`), which caps the payload at **4000 chars**; above that it keeps only
  short top-level scalars plus a `preview` string and sets `truncated: true`
  (`tool-input-sanitization.mjs:6`, `:58`). `pending-tool-recovery.mjs:147` then
  short-circuits any resumed call carrying `input.truncated === true` into
  `RESUME_INPUT_TRUNCATED_MESSAGE` (`:7`) — "Please reissue it with the full
  input" — while never echoing the input, so the agent cannot comply without
  reconstructing its arguments from the transcript.
  A distinct sibling defect is not covered by this row's fix: a restart
  can also re-deliver *completed* briefs as stale replays with no
  completion guard (`620ad388`).
  *Consequence:* `write-file` content, `feedback-report` bodies,
  `session-message` text and `todo-*` items with long proofs are exactly the
  calls most likely to exceed 4000 chars, so they are the least replayable and
  the most expensive to lose. The 2026-12-29 restart-resume fix therefore does
  not cover them, and the failure is reported as a plain tool failure, which is
  indistinguishable from a call that genuinely failed.
  *Work required:* retain a durable full input for write-class calls (or raise
  the replay cap above the display cap), and change the failure text so it names
  the call and echoes a digest or leading portion of the lost input.
  *Evidence:* probe run at HEAD — a 9052-char `write-file` input persists as
  `path,mode,truncated,preview` with `content` dropped, while a small input
  round-trips byte-identical (negative control); AeorDB `479e5edf` (this
  defect), tracker `e5e6501a` (60 s force-clobber), `eae082c1` (silent loss);
  the current fail-without-replay behaviour is already pinned by
  `spec/core/tools/pending-tool-recovery-spec.mjs:72-115`, so an
  implementer must move that spec with the behaviour.
  *Gate:* **[OWNER: approval required]** before any src/spec edit — this team
  describes and plans; it does not implement.

- **Internal `ocr` tool cannot return a result inline — it always backgrounds,
  and the caller waits on a hidden completion.** `src/core/tools/ocr-tool.mjs`
  does not set `managesOwnAsync`, so `tool-execution-service.mjs:156-157`
  (`canBackground = ToolClass?.managesOwnAsync !== true`) hands it the
  **global** background budget: `tool-background.mjs:16`
  `DEFAULT_TOOL_BACKGROUND_TIMEOUT_MS = DEFAULT_EXEC_GRACE_MS`, and
  `process-manager-constants.mjs:10` sets that to **2500 ms**. Measured real
  runtime is **~11.7 s** (4.7x over), so every real screenshot call defers and
  the completion arrives as a hidden frame — the reason report `834a984d`
  records Rook and this agent as reporting the tool "dispatched but never
  returned" and stalling.
  *Owner ruling 2026-12-29:* this is the **Vision-aligned** path and its defects
  are the work to fix — *"it is obviously the alignment with Kikx Vision, and
  should be documented so it can be fixed. It should work as bots need it to,
  and expect it to."* `bot-ocr` is a temporary fallback workaround only, never
  the recommendation.
  *Work required:* give `ocr` a supported way to declare itself long-running
  so its completion is a **visible** result, or make the tool fast enough to
  fit the inline budget. No per-tool ocr budget exists today; the only
  existing escape is `ToolClass.managesOwnAsync` (see `exec-tool.mjs:16`,
  `exec-script-tool.mjs:22`).
  *Evidence:* `src/core/tools/ocr-tool.mjs` (65 lines, grep `managesOwnAsync`
  = 0), `tool-execution-service.mjs:156-157`, `tool-background.mjs:16`,
  `process-manager-constants.mjs:10`; AeorDB reports `834a984d` (budget vs
  runtime + hidden completion), `7fdf3abb` (correction: no per-tool ocr
  budget), `d86d6e3b` (the `bot-ocr` PATH defect, a defect record only) and
  `6d3fad32` (this framing correction).
  *Gate:* **[OWNER: approval required]** before any src edit — this team
  describes and plans; it does not implement.

- **Defect set S1–S10 / T1–T7 / D1–D5 / R1–R11 / C1–C5 (38 rows)** — the
  consolidated defect estate. Each row carries `file:line`, severity, status and
  fix direction.
  *Evidence:* `docs/debug-findings-index.md` (committed; index md5 `7e071a01` at
  commit `c1e4efcb`; D5, the row-count fix and the owner-ruling cell at
  `de1bd6ba`) plus the five 2026-12-27 lane reports committed in `0d218304`.
  *Caveat:* some rows are already closed by `a0f5acbc` — the index's **Status**
  column decides, not the row's presence. S1 shipped in `418792c5`, T1 shipped
  in `0a35a401`, S9 shipped in `16578e01`, D1 shipped in `771ac4c8`, D2/D3
  shipped in `cbfc1188`, D4 verified fixed by `0d218304`, S2 shipped in
  `d8ad0ebd`, C1 shipped in `565c72d4`, S5 shipped in `a4684622`, T2 shipped in
  `4b417fce`, T3 shipped in `4535a633`, T4 shipped in `78817105`, C4 shipped in
  `b7327d1c`, C5 shipped in `e62f260c`, C2 verified fixed by `a0f5acbc`, C3
  shipped in `ca885f84`, S4 cleaned (ignored artifact deleted), R6 shipped in
  `a22fc59a`, UI-perf frameItem cap mechanism located, S6 shipped in `ecc8cd2b`
  (see SHIPPED); the index still lists the remaining rows.
- **Coordination wakes fire but never start a worker turn (`SystemHandoff` → zero agent frames) — the wake→turn conversion path is unpinned.** Six dispatched wake chains + 1 `kick` in session `d222c4ab` produced **0 worker-authored frames for 7 of 8 agents** (authorID search with the coordinator's own ID as negative control, 13–148 hits vs 7×0), all sitting `activeRun:false` ≥46 min after their `SystemHandoff` frames read `scheduledStatus: fired` with `wokeAgentIDs` receipts claiming delivery — while the provider path is healthy (two independent `POST /api/generate` runs exit 0, `{"response":"OK"}`, 273–995 ms; `agent-list` all `enabled:true`; none suspended). No spec pins wake→turn conversion, so five identical re-dispatches failed with every gate green, and the one agent that ever converted hit two explicit `provider finished without producing a response` exits. *Work required:* log each leg of the wake path (handoff persisted → start-turn scheduled → loop entered → first model call), turn every null exit into a named warning (as S9 did for background-tool wakes), and pin wake→turn with a failing-first behavioural spec (wake → bounded agent-authored frame, negative control: no wake → no frame); read the empty-completion row and the dispatch-outage row first — same silent-end family. *Evidence:* `docs/reports/2026-12-31-agent-wake-turn-conversion-failure.md` (full repro + hypothesis table + recommended instrumentation); /feedback `77f26b9ada6bc3143c61d84d`, `f321eb65ebc0c0d9db6c22f7`, `adfcc48a364a5c9c864b612b`; session `d222c4ab` transcript (all fired handoffs, wake receipts, zero-frame searches, both generation tests). *Gate:* **[OWNER: approval required]** before any src/spec edit — root cause not yet pinned to `file:line` by design; step 1 of the report's investigation plan names the first decisive experiment.

- **The second draft-restore path runs inside `afterRender` and restores composer
  text with NONE of the guards the activation path has — sent or wrong-session
  text re-enters the composer.** The unguarded path
  `src/client/components/kikx-frame-scroll.mjs:144-148` re-enters
  `snapshot.composerValue` (`if (!app._state.draft && snapshot.composerValue) { app._state.draft = snapshot.composerValue; syncComposerDraft(…) }`
  plus an unconditional paint at `:147-148`; capture `:91`), while the guarded
  reference path `composer-drafts.mjs:154-281` (`activateComposerDraftSession`,
  called from `kikx-shell-builders.mjs:186`) carries a session-identity guard
  `:162`, the sent-tombstone `draftMatchesSent` `:71-79` consulted at `:176`/`:214`,
  and timestamp reconcile `:229-246`; `selectSession`
  (`src/client/components/kikx-editors.mjs:322-343`) sets `selectedSessionID`
  `:324`, re-renders `:335`, and never clears `_state.draft` (grep = zero writes)
  → cross-session reachability. Regression history: `7d1421af` (2026-10-30)
  introduced the restore (`git log -S snapshot.composerValue` = this commit only)
  and the prior fix `7663d2ae` (2026-12-23, 10 files) does not touch
  `kikx-frame-scroll.mjs` at all (`git show --stat`) — exactly why the user's
  "still isn't fixed" is true. *Work required:* port all three guards to
  `:144` (require `!sessionChanged` + `app._activeComposerDraftSessionID === sessionID`;
  export a read-only `composerDraftWasSent` wrapper over the tombstone store;
  restore only on verified loss), clear/rebind `_state.draft` in `selectSession`,
  and pin it failing-first — `grep -rn "composerValue\|shell rebuild" spec/client spec/ui`
  = 0 hits today, while the activation path is pinned
  (`composer-drafts-spec.mjs:160,172,202,250,273`). *Evidence:*
  `docs/reports/draft-restore-regression-2027-01-01.md` (commit `70760bac`);
  plan item BW-1 in `docs/plans/implementation-body-2027-01-01.md` (commit
  `06588361`). *Gate:* **[OWNER: approval required]** — two product decisions:
  clear-intent semantics (rebuild wipe vs deliberate clear vs send-cleanup), and
  per-session draft map vs drop-on-switch.

- **Extreme UI lag has five measured suspects and ZERO timing pins — the
  WebWorker series moved compute off-thread but mounted DOM still accumulates
  (43,426 nodes) and no spec can notice a slow flush.** Suspects (file:line):
  main-thread flush `src/client/components/kikx-runtime-events.mjs:51-54`
  (`onRuntimeEvent`) → `:56` parse → `flushFrameRuntimeEvents` `:336-371`
  (network refetches inside `drainFrameRuntimeRefresh`, visibility drain
  `:375-380+`); render volume `DEFAULT_FRAME_WINDOW_LIMIT = 120`
  `src/client/components/kikx-data.mjs:257` with no eviction path (measured
  1200 frames → 43,426 DOM nodes, "does not come back down",
  `docs/reports/2026-12-27-ui-perf-measurements.md`); server coalesce cap
  `DEFAULT_SSE_COALESCE_LIMIT = 200` `src/server/events.mjs:22` (question/session/plugin
  events still flush per-event per
  `docs/reports/sse-frame-webworker-2026-12-30.md:38`, commit `973e1c3d`);
  uncached markdown — `markdown-renderer.mjs` 723 lines, `grep -c "cache\|memo"`
  = 0, called per frame `kikx-frame-item.mjs:13`. Spec gap: flush path
  functionally pinned (`stream-failure-mid-burst-spec.mjs:24,178`,
  `typing-frame-deferral-spec.mjs:11,22`, `frame-render-containment-spec.mjs:31,148,178`)
  but timing/budget UNHANDLED — `grep -rn "longTask\|performance.now\|entryType" spec/client`
  = 0 hits. **Upstream, do not duplicate:** the WebWorker P0–P2 series is already
  at HEAD (`828c0805` coalescing, `731eeae7` perf marks/budget, `bd354d36`
  pipeline+client, `06d1dcef` markdown worker, `785277ae` runtime-ingest worker,
  `ac0e6529` bash/JSON worker; kanban §4 rows `2fd6bbcd`, `0760c621`, `aaf6f2b5`,
  `07811d88`, `3867548c`, `e5f19115`) — work is the *delta*: verify P1-B drains
  the flush walk off-thread (quantify with P0-C marks), bound mounted-DOM
  eviction, settle the markdown-memo residual, convert the flush budget into a
  spec assertion, re-probe `:3002` GET `/` vs /health. *Work required:* exactly
  those five deltas with before/after numbers, failing-first. *Evidence:*
  `docs/reports/ui-lag-extreme-2027-01-01.md` (commit `70760bac`); plan item BW-2
  (commit `06588361`); `docs/reports/2026-12-27-ui-perf-measurements.md`;
  `docs/reports/sse-frame-webworker-2026-12-30.md` (`973e1c3d`). *Gate:*
  **[OWNER: approval required]** — eviction policy (hard window vs virtualize)
  and flush-budget pin (hard spec failure vs soft, P0-C is opt-in today).

- **The Participants popup ignores every key modifier the Filter menu honors —
  Ctrl/Cmd "only" and Shift set-toggle never fire on participant rows.** Filter
  contract: `src/client/components/kikx-frame-filter-popup.mjs:413-424`
  `_handleRowClick` — `:417` `event.ctrlKey === true || event.metaKey === true`
  → `onlyFilter`, `:419` `else if (event.shiftKey === true)` → `allFilters`
  set-toggle, `:423` else → `toggleFilter`. Participants actual:
  `src/client/components/kikx-participants-popup.mjs:421-427` row click does
  `event.preventDefault(); popup._cycleParticipant(key);` — event modifier state
  never read, call site `:426` drops `event`, `_cycleParticipant(key)` `:227`
  always advances the tri-state; file-wide grep `altKey|metaKey|shiftKey|ctrlKey`
  = 0 hits (button parity already equal: both `:102-105` and Filter `:118` ignore
  modifiers — only row handlers diverge). Spec gap: Filter modifiers pinned
  (`frame-filter-popup-spec.mjs:66-68` synthetic ctrlKey/metaKey/shiftKey;
  `:207`, `:219` ctrlKey isolation) while all 8 participant-spec files grep 0 hits
  for `ctrlKey|metaKey|shiftKey`. *Work required:* pass `event` from `:421-427`
  and branch exactly like `_handleRowClick:417-419` (Ctrl/Cmd → isolate, Shift →
  set-toggle, plain → existing tri-state unchanged); extend
  `spec/client/participant-filter-popup-spec.mjs` with three synthetic-event
  assertions copied from the Filter pattern. *Evidence:*
  `/feedback/feedback-6312d2cf929d6a4982acf9c9.md` (severity medium, 2027-01-01);
  plan item BW-3 (commit `06588361`). *Gate:* **[OWNER: approval required]** —
  tri-state "only" semantics (does Ctrl/Cmd+click pin a specific state?) is a
  product call the filed report explicitly flags.

- **A provider turn that yields only phantom previews then `stop` emits NO
  terminal, so "Agent provider finished without producing a response" fires
  outside the retry ladder — an empty completion structurally cannot be
  retried today.** Detector: `src/core/agents/agent-route-frame-plugin.mjs:501`
  raises when the hidden placeholder still dangles (`:260-271`) after the provider
  `for await` (`:436-477`). Mechanism: `executeAskStep`
  (`src/core/plugins/agent-interface.mjs:356`) sets `yieldedOutput = true` for
  *phantom* outputs too, disabling the only break-terminal guard
  `if (!yieldedOutput && state.break)` (`:364-369`), so `runAgentLoop` falls off
  the end with no `Done`; `ollama-agent` always opens with a `BeginTyping` phantom
  (plugin `index.mjs:257-268`), so any scripted `stop` in that ask step takes the
  path. Retry cannot absorb it: `src/core/agents/provider-retry.mjs` engages only
  in `catch` (`:101-115`) — a normal return (`:97-100`) has no error object, so
  `isRetryable` is never called; yet `isSubstantiveProviderOutput` (`:31-49`)
  already excludes phantoms — that disagreement IS the bug. Ladder exists and
  works for thrown errors: `DEFAULT_PROVIDER_RETRY_DELAYS_MS = [1000,2000,3000,4000]`
  `:9`, wired `agent-route-frame-plugin.mjs:430-436`; journal shows all 6 same-day
  Ollama stalls (5×600000ms + 1×300000ms) absorbed via `retry 2/5`. Repro +
  controls measured: phantom-then-break → dangling, both controls clean;
  route spec 3/3 but covers silent/mid-stream/500 only —
  `grep yieldedOutput spec/` = 0 hits. *Work required:* the report's ranked fixes,
  proposed NOT applied: (1) make `yieldedOutput` phantom-blind (reuse
  `provider-retry.mjs:31-49`); (2) normal return with zero substantive output →
  throw retryable `EMPTY_COMPLETION` into the existing 5-attempt ladder; (3)
  detector → scheduled continuation instead of an error turn. Note: the agent loop
  is in-process, so (1)/(2) need a dev-server restart to take effect. *Evidence:*
  `docs/reports/provider-empty-completion-2027-01-01.md` (commit `692feb9f`, gate
  8/8, README index line present); root-caused from `/feedback 99061061` (the
  existing §1 row "Empty completions from `mimo-v2.6-flash` kill coordinator
  turns" — same class; merging/annotating that row is a coordinator call).
  *Gate:* **[OWNER: approval required]** before any src/spec edit — fixes touch
  the agent loop; restart kills in-flight streaming turns.

- **Tilde `~/` stays literal in every path parameter and the session CWD is
  never auto-set on ShellTool execution — relative `src/...` resolves from
  HOME, not the CWD.** The spawn uses a real login shell
  (`src/core/tools/local-command-execution-service.mjs:184`,
  `spawn(options.shell, ['-lc', …], { cwd: options.cwd, … })`) so `~` expands
  in *command text* only; every path entry point is a literal `path.resolve`
  instead — exec cwd `normalizeCWD` `:346-355` (measured →
  `/home/wyatt/~/AGENTS.md`), `cwd-set` `resolveRequestedCWD`
  `src/core/agents/agent-cwd-store.mjs:121-126` + `assertDirectory` `:128-136`
  (rejects the literal-`~` path), read/write-file `normalizeBaseCwd`
  `src/core/tools/local-file-access-service.mjs:15/:53` (measured live
  `read-file ~/AGENTS.md` → ENOENT `…/kikx/~/AGENTS.md`) — grep = zero
  tilde-expansion code in `src/`. Explicit exec `cwd` early-returns
  `process-manager.mjs:242-245` and resolves from the service base
  `os.homedir()` (`:36`; measured `/home/wyatt/src/core`), contradicting
  `cwd-set` help (`cwd-tools.mjs:69`) while the exec schema admits it
  (`exec-tool.mjs:26`); the default chain `create-server.mjs:149` =
  `options.cwd || KIKX_CWD` (unset) `|| homedir`, and nothing ever auto-sets
  the session CWD (`cwd-tools.mjs:54-70`, explicit only). Regression: the one
  cementing commit `5aed6078` (2026-10-06) made home the base; no prior tilde
  fix exists (`git log --grep=tilde` = unrelated only) — the feature was never
  implemented. Spec gap: session-cwd stickiness pinned
  (`session-cwd-stickiness-spec.mjs:57,74,103,112` + anonymous `:137`;
  `web-tools-spec.mjs:711`) while tilde, explicit-cwd-from-session-cwd and
  first-exec auto-set are UNHANDLED (grep = 0). *Work required:* the report's
  ranked fixes, proposed NOT applied: (1) shared `expandTilde()` in
  `normalizeCWD` / `resolveRequestedCWD` / `normalizeBaseCwd`; (2) explicit
  exec `cwd` resolves against the session CWD before the service base;
  (3) auto-set session CWD on first ShellTool execution; (4) new spec pins for
  all three. *Evidence:* `docs/reports/shelltool-cwd-tilde-relative-2027-01-01.md`
  (commit `2b48935b`, gate 8/8, README index line present); plan item BW-4 in
  `docs/plans/implementation-body-2027-01-01.md` (same commit as this row). *Gate:* **[OWNER: approval required]** before any src/spec edit —
  fix #3's default target (project root vs home vs `KIKX_CWD`) is the product
  call, and all three fixes touch core/tools (every tool execution).

## 2. BLOCKED — OWNER DECISION (Wyatt)

Nothing in this column moves until Wyatt answers.

- **Clip-4 spend decision.**
  *Evidence:* escalated question, still open in Wyatt's Inbox. **[OWNER]**
- **`kikx2` checkout decision.** `:3001` serves an older second checkout
  (`kikx2`, `b8d3bdda`) that never received the Dec-25 coordination-frame styling
  fix, so a session viewed there still shows the wake card right-aligned. Fix
  either by viewing sessions on the `kikx` tree (`:3002` already serves the fixed
  stylesheet) or by fast-forwarding `kikx2` past `01e4d821`.
  *Evidence:* screenshot-triage proof, todo `d75baeb6`.
  **[OWNER]**
- **Two-dev-server consolidation (ops) plus resource-audit residuals:** both dev
  servers still listening; no session lease, so two dev servers on one
  checkout can drive one session — coordinator turns die or duplicate
  (`56dbb9e1`); `pg_stat_statements` absent; `recoverStaleRuntimeFrames()`
  takes no `sessionLimit`; and the unused-indexes question is an owner choice.
  *Evidence:* the §7 exclusion bullet in `docs/debug-findings-index.md` (at
  `c1e4efcb`), `MEMORY-2026-12-28.md`, and Kestrel's verdict proof (todo
  `560ce636`). **[OWNER]**

## 3. IN PROGRESS

Owned, active, no proof landed yet.

## 4. SHIPPED — VERIFIED

Proof-linked and done. Nothing here needs picking up.

- **WebWorker P1-B — runtime-ingest module worker with main fallback.** Added
  `runtime-ingest-service.mjs` reusing `runtime-events-connection` inside the
  worker (EventSource, reconnect ladder, watchdog, heartbeat-sequence window),
  parsing/classifying through `runtime-event-pipeline`, frame keyed coalescing
  (500 cap + dropped-session refresh), question/session/plugin coalescing with
  terminal precedence, latest tokens/informational coalescing, and one bounded
  `runtime.batch` per 16ms window; status setter proxy posts connection status/
  resync, parse faults post diagnostics. Added `runtime-ingest-worker.mjs` entry,
  worker-client `onEvent` support, and `runtime-ingest-client.mjs` facade (config
  snapshots for visibility/filter/scope/typing, batch apply via exported
  `dispatchParsedRuntimeEvent`/`applyRuntimeWorkerRefresh`, status/resync, start
  timeout/error fallback to main connection). Wired `kikx-app` connect/
  disconnect; added `plugin.changed` to `RUNTIME_EVENT_TYPES` so it is actually
  subscribed. Added protocol unit specs, facade/fallback specs, and real
  Chromium Playwright smoke proving main window EventSource count 0 with
  worker-owned EventSource + coalesced latest frame, plus forced-main fallback.
  *Evidence:* commit `785277ae`; targeted 58/58 pass;
  Playwright `runtime-ingest-worker-playwright.mjs` 1/1 in real Chromium;
  existing connection/SSE/typing/visibility specs green; `npm run test:unit`
  4861 executed with only the 2 pre-existing foreign docs-gate failures and zero
  code/client failures. AGIS beginning/end passes recorded in commit `785277ae`.

- **WebWorker P2-B — bash token descriptors + large tool-output JSON worker.**
  Added pure `bash-tokenizer.mjs` returning `{text,className}` descriptors;
  `syntax-highlight.mjs` now builds text/span nodes from descriptors (never
  HTML) and exposes `highlightBashDescriptorsInto`. Extended content-prep
  worker/client with `content.bash` and `content.tool-output` requests:
  `formatToolOutputText` mirrors main JSON parse/pretty-format scalar/null/
  invalid parity; `BASH_WORKER_MIN_CHARS=512`, `TOOL_OUTPUT_WORKER_MIN_CHARS=4096`,
  bounded 64-entry/256KiB LRU cache for tokens/formatted output, latest-wins/
  stale/fallback behavior. `ShellToolUse.renderCodeSection` and
  `ToolUse.renderOutput(JSON)` offload above threshold, keep plain/raw text
  while pending, preserve code-node identity when mounted, rebuild from cache
  after same-shape patches discard a node, and keep truncation notices intact.
  Extracted `tool-output-format.mjs` + `tool-content-prep.mjs` so tool-use-base
  stays under the 800-line cap (795). Added parity/stale/fallback/cache/timing
  spec + real Chromium worker bash/JSON parity/fallback/timing coverage.
  *Evidence:* commit `ac0e6529`; targeted 68/68 pass; Playwright content-prep
  worker smoke 1/1 in real Chromium; `npm run test:unit` 4853 executed with only
  the 2 pre-existing foreign docs-gate failures (first full run additionally hit
  unrelated flaky process-manager shutdown timing; isolated rerun 7/7 pass).
  AGIS beginning/end passes recorded in commit `ac0e6529`.

- **WebWorker P2-A — content-prep markdown worker + revision-safe apply.**
  Split the pure parser into `markdown-parser.mjs` / `markdown-string-tags.mjs`
  / `markdown-escape.mjs` (markdown-renderer keeps DOM sanitizer/render/cache,
  now 234 lines, and re-exports `markdownToHTML` + cache helpers unchanged).
  Added `content-prep-service.mjs` + `content-prep-worker.mjs` handling
  `content.markdown` (rendered/raw), and `content-prep-client.mjs` adapter with
  `MARKDOWN_WORKER_MIN_CHARS=400`, `?workers=off`/feature detection, latest-wins
  revisions, timeout/error/unavailable fallback to main `markdownToHTML`.
  Added `renderMarkdownPreparedToElement` reusing the P0-B fragment cache keyed
  by exact source text and still running main DOM allowlist sanitization.
  Wired `kikx-frame-item-content` markdown build/reconcile: small/raw/worker-off
  stay sync; large rendered text requests worker, keeps existing content
  node/children while pending, ignores stale/closed/mode-changed results, then
  swaps only children preserving content node identity, focus/scroll, drafts,
  and search highlight. Added parity corpus, stale/fallback/no-clear item specs,
  bounded long-markdown mount measurement, and real Chromium content-prep worker
  smoke/fallback test. *Evidence:* commit `06d1dcef`; targeted 44/44 pass;
  Playwright content-prep-worker-playwright 1/1 in real Chromium;
  `npm run test:unit` 4847 executed with only 2 pre-existing foreign docs-gate
  failures and zero code/client failures. AGIS beginning/end passes recorded in
  commit `06d1dcef`.

- **WebWorker P1-A — pure runtime pipeline extraction + worker client harness.**
  Added DOM-free `src/client/lib/runtime-event-pipeline.mjs` (parse, single
  `classifyRuntimeEvent` route decision now used by main dispatch, frame key,
  bounded keyed coalescing queue moved from the deleted component module);
  `kikx-app-helpers.mjs` re-exports parse helpers for existing importers. Added
  `worker-protocol.mjs` (v1 envelope + feature/`?workers=off` detection + error
  type) and `worker-client.mjs` (lazy worker spawn, request/reply correlation,
  per-key latest-wins revision cancellation with control cancel, bounded
  priority-aware pending queue, worker error/error-response/timeout fallback,
  teardown cleanup). Added `src/client/workers/noop-worker.mjs` echo module
  worker, fake `MessagePort` harness, pipeline/client unit specs, and real
  Chromium Playwright smoke/fallback spec. App state stayed on main and existing
  main-path/SSE specs remain green. *Evidence:* commit `bd354d36`; targeted
  pipeline/worker-client/runtime/SSE/perf matrix 49/49; Playwright
  `worker-client-playwright.mjs` 1/1 in real Chromium; `npm run test:unit` 4842
  executed with only the 2 pre-existing foreign docs-gate failures and zero
  code/client failures. AGIS beginning/end passes recorded in commit `bd354d36`.

- **WebWorker P0-C — flush-time budget spec + opt-in debug instrumentation.**
  Added `src/client/lib/perf-telemetry.mjs` with `FRAME_FLUSH_BUDGET_MS` (16.7),
  bounded per-phase counters (`count/totalMs/maxMs/lastMs/overBudget`) for
  `runtime.dispatch`, `runtime.flush`, `page.projection`, `markdown.render`, and
  `dom.apply`, optional `performance.mark/measure` while enabled, an injected
  clock seam for deterministic specs, and `globalThis.kikxPerf` installed only
  while enabled. Debug Mode (`readDebugMode`/`setDebugMode`) toggles it; when off,
  the span fast path performs no clock/performance work (pinned by spec).
  Instrumented `onRuntimeEvent`, `flushFrameRuntimeEvents` (budget-checked batch
  apply), `projectFrameMessages` in `kikx-thread-page-source.mjs`,
  `renderMarkdownToElement`, and `KikxChatView.syncFrames`. Extracted the
  P0-B markdown fragment cache to `markdown-fragment-cache.mjs` (re-exported) so
  `markdown-renderer.mjs` stayed under the 800-line hard cap (800 -> 739).
  Added bounded/cleanup-safe `spec/client/perf-instrumentation-spec.mjs`
  covering disabled fast path, injected-clock dispatch/flush timings, flush
  budget overrun, per-phase counters, Debug Mode toggle, and cleanup. *Evidence:*
  commit `731eeae7`; `node --test spec/client/perf-instrumentation-spec.mjs` 5/5;
  targeted 9-spec matrix 69/69; `npm run test:unit` 4830 executed with only the 2
  pre-existing foreign docs-gate failures and zero code/client failures. AGIS
  beginning/end passes recorded in commit `731eeae7`.

- **WebWorker P0-A — coalesce question/session/plugin runtime events.** Added
  `src/client/components/runtime-events-coalesced-queue.mjs`: a hard-bounded
  (cap 500) keyed queue for `question.*` by question id (batch rows split per
  id; terminal status takes precedence over a same-window stale open/dismissed
  event so a close is never lost), `session.saved` by session id, and
  `plugin.changed` by plugin/action signature. Latest-wins payload moves the key
  to the back to preserve final-event order; overflow marks authoritative
  question/session/plugin refresh flags instead of silently dropping rows.
  `kikx-runtime-events.mjs` now queues these classes into the same animation-frame
  window as frame events, applies coalesced entries under per-entry containment
  boundaries, and batches the question/session shell reconcile in first-change
  order. Added failing-first `spec/client/runtime-events-coalescing-spec.mjs`
  covering burst collapse, latest-wins, batch split/sibling retention, terminal
  preservation, deferred scope filtering, relative class order, and cap/overflow
  refetch for all three classes; updated session-deletion and error-containment
  specs to drain the frame window explicitly. *Evidence:* commit `828c0805`;
  `node --test spec/client/runtime-events-coalescing-spec.mjs` 10 pass / 0 fail;
  targeted `runtime-events-session-deleted-spec`, `runtime-event-failure-spec`,
  `streaming-render-bound-spec`, `system-settings-plugins-spec`,
  `frame-render-containment-spec`, `session-scope-leaks-spec` 71 pass / 0 fail;
  `npm run test:unit` 4824 executed with only 2 pre-existing foreign docs
  failures (untracked `docs/plans/command-execution-seam-addendum-duplication.md`
  not indexed in docs/README and tracked `docs/plans/command-execution-seam.md`
  missing authority banner); zero code/client failures. AGIS beginning/end passes
  recorded in commit `828c0805`.

- **WebWorker P0-B — memoize sanitized markdown fragments.** Added a bounded
  per-ownerDocument LRU cache in `src/client/lib/markdown-renderer.mjs` keyed by
  exact markdown source (`markdownToHTML` + template parse + `sanitizeRenderedNode`
  output); each render clones the sanitized detached fragment so cached nodes are
  never attached to live DOM or shared across frames. Cache is bounded by 256
  entries / 64 KiB per entry / 1 MiB total source chars and exposes
  `clearMarkdownFragmentCache`/`markdownFragmentCacheStats`. Added reuse,
  independent-node, sanitization, and bound tests. *Evidence:* commit
  `ea65b288`; targeted `markdown-renderer-spec` + `raw-markdown-mode-spec` +
  `frame-item-stability-spec` 34 pass / 0 fail; isolated worktree at `2dd3c886`
  with only these files copied: `AEOR_WEB_COMPONENTS_DIR=/home/wyatt/Projects/aeor-web-components
  npm run test:unit` -> 4815 pass / 2 fail (only pre-existing foreign
  `docs/plans/command-execution-seam*.md` documentation-gate failures) / 34
  skipped. Worker P2-A builds on this cache contract.

- **Guided compaction `/compact <guide>` — mandate-first prompt pinned, guide persisted and surfaced, queued during in-flight passes (residuals (a)/(b)/(c) + spec pin + duplicate queued-guide row).**
  Owner answer Q1 (2026-12-29) authorized proceeding and superseded the older
  prompt-injection warning for this owner-authored path: kept the mandate-first
  composition (guide first with unconditional precedence, including
  record-contradicting requests), updated the stale spec pin to it, and added a
  behavioural ordering/negative-control pin. Persisted the trimmed guide as
  `instructions` on `CompactionFrame` (`compaction` + `content`, null when
  absent), preserved it on update and re-applied it on retry unless explicitly
  overridden; the compaction card now renders the Guide plus the existing
  manual/requestedByFrameID authorship metadata. Manual passes now register in
  `pendingSessionCompactions`; a guided `/compact` arriving during any in-flight
  automatic/manual pass queues FIFO behind it (including after a failed/trimmed
  pass) and runs with its guide, while unguided `/compact` keeps the in-flight
  return. Extracted `compaction-instructions.mjs`, `compaction-recovery.mjs` and
  `manual-compaction-queue.mjs`; `compaction-service.mjs` is 772 lines (<800
  hard cap).
  *Evidence:* commits `5c5342ce` + `c9cefad2`; failing-first targeted run failed
  old spec pin + new persistence/queue assertions before implementation;
  targeted `node --test` 80 pass / 0 fail plus
  `spec/core/compaction/guided-compaction-spec.mjs`
  `spec/client/compaction-frame-guide-spec.mjs` 12 pass / 0 fail; isolated
  worktree at HEAD `965ec5d8` with only these files copied:
  `AEOR_WEB_COMPONENTS_DIR=/home/wyatt/Projects/aeor-web-components npm run
  test:unit` -> 4800 pass / 0 fail / 34 skipped (RC=0, 14.9s). AGIS
  beginning/end passes recorded in commit `5c5342ce` and
  `/tmp/pi-bg/agis-guided-compaction.md`; owner answer Q1 in
  `/tmp/pi-bg/kanban-worker-answers.md`.

- **Coordination-wake migration to `SystemHandoff` + card labels + alignment (Q2 / residues (a)/(b), alignment row).**
  Owner answer Q2 (2026-12-29) approved replacing the hidden-UserMessage carrier and its special-case visibility/CSS overrides with dedicated system frame types. Added `src/shared/frame-type-policies.mjs`, `FrameTypeSystem` + `FrameTypeSystemHandoff` (registered in frame-type map/registry), with class-owned thread/preview/model/compaction/routing/presentation policy. `wakeAgentInSession` now writes visible `SystemHandoff` frames (`hidden:false`, structured `handoffKind`, `inviterName`, `sessionTitle`, `instruction`); invite and session-message callers pass structured labels; legacy persisted hidden UserMessage wakes retain a narrow compatibility predicate/parser/render path. Routing, compaction/model filters, window categories, priority and client dispatch/CSS use type/policy rather than `hidden` overload; the card no longer carries `kikx-frame--UserMessage`, so the auto-margin right-alignment no longer applies (ordinary UserMessages stay right-aligned), and the headline names inviter+action (`Zav invited Kikx-Node-Eng`, `Zav messaged Kikx-Node-Eng`, fallback `System handoff → Kikx-Node-Eng`) instead of hardcoded `Kikx session invite`.
  *Evidence:* commit `fe88e57a`; new `spec/core/frames/system-handoff-spec.mjs` + updated pinned specs (16 specs, 164 pass / 0 fail); isolated worktree at HEAD `357e0df2` with only these files copied: `AEOR_WEB_COMPONENTS_DIR=/home/wyatt/Projects/aeor-web-components npm run test:unit` -> 4809 pass / 0 fail / 34 skipped (RC=0, 13.8s). AGIS beginning/end passes recorded in `fe88e57a` + `/tmp/pi-bg/agis-coordination-handoff.md`; owner answer Q2 in `/tmp/pi-bg/kanban-worker-answers.md`.

- **Stamp-HTML walk memoized and GET / static path pinned.** `StampedHTMLCache` (`src/server/stamped-html-cache.mjs`) caches stamped HTML by document path+mtime+size+text digest+static root, validating every stylesheet/font dependency stat recorded during stamping before reuse; any CSS/font/HTML edit or missing dependency invalidates and restamps, and `clearAssetVersionCache()` clears the document cache. `asset-stamping.mjs` tracks dependency fingerprints through `renderSheet`/`stampCSSUrls`/`stampHTMLAssetsWithDependencies` (public `stampHTMLAssets` API unchanged; extracted cache keeps `asset-stamping.mjs` at 485 lines <500 soft cap). `spec/server/static-files-spec.mjs` now pins GET / content (versioned links, `no-cache`, Content-Length, HEAD) and zero linked-CSS re-reads on repeated GET/HEAD; `spec/server/asset-stamping-spec.mjs` pins reuse + invalidation on imported CSS, font and HTML edits + deterministic clear/recompute.
  *Evidence:* commit `beeef77e`; failing-first against old HEAD `6568c590` in temp worktree with only the new static-files spec copied -> failed `HEAD must reuse the stamped document cache` (70 CSS reads vs expected 35); targeted `node --test spec/server/static-files-spec.mjs spec/server/asset-stamping-spec.mjs` -> 21 pass / 0 fail; isolated worktree at `6568c590` with only these files copied: `AEOR_WEB_COMPONENTS_DIR=/home/wyatt/Projects/aeor-web-components npm run test:unit` -> 4803 pass / 0 fail / 34 skipped (RC=0, 16.0s). Live read-only :3002 probe during independent server PID rotation: /health 0.011-0.017 s vs GET / 0.51-0.74 s (2,718 B, stamped `app.css?v=10565dfd7b62`), down from card's 20.6-21.2 s. AGIS beginning/end passes recorded in `beeef77e` + `/tmp/pi-bg/agis-stamp-html.md`.

- **S1 — compaction crossover doc corrected to reserve-remainder formula.**
  `docs/reference/configuration.md` no longer claims 22,040; it states
  `hardLimit = window - max(0, reserve - overhead)`, the 1,388 residue for
  4 tools, and the measured crossover range 23,498 (1-token history) to 23,832
  (120 tokens), 9 tools 26,329-26,662. New regression spec drives the real
  `FrameContextBuilder` to pin both boundaries and checks the doc text.
  *Evidence:* commit `418792c5`; `node --test
  spec/core/compaction/trigger-crossover-spec.mjs
  spec/architecture/documentation-spec.mjs` -> 11 pass / 0 fail; `npm run
  test:unit` in isolated worktree -> 4717 pass / 0 fail / 34 skipped (RC=0).

- **T1 — end-turn coordinator notice dispatched on every finalized exit.**
  `end-turn` queues `state.endTurnNotice` for summaries/details or a bare exit
  reason, but `dispatchEndTurnNotice()` was only called inside the
  `state.finalFrame && !state.yieldedAgentMessage` branch, so a
  deferral-suppressed final frame (`state.suppressFinalFrame`) or a phantom
  `AgentMessage` dropped the notice silently. Dispatch is now hoisted out of
  that branch, after any yielded final frame and before `Done`; ordering
  (`EndTurnToolFrame`/`SuppressFinalFrame` -> notice -> `Done`) preserved and
  failed-notice warning stays best-effort.
  *Evidence:* commit `0a35a401`; failing-first suppressed-deferral notice test
  failed before the fix and passes after; `node --test
  spec/core/agent-interface-spec.mjs` 41/41 plus five adjacent agent/loop specs
  -> 91 pass / 0 fail; `npm run test:unit` in isolated worktree at `832d8e91`
  -> 4720 pass / 0 fail / 34 skipped (RC=0). Card evidence nuance: reason-only
  `{reason:'blocked'}` already posted via `handleLoopControl`'s synthetic empty
  AgentMessage at HEAD, so the regression pins both that path and the genuinely
  dropping suppressed path. AGIS beginning/end passes recorded in `0a35a401`.

- **S9 — skipped background-tool wakes now logged with a named reason.**
  `scheduleToolBackgroundWake` had four null exits and only chain-limit warned;
  missing frame runtime, missing agent/session identity, and a session entry
  without a frameEngine dropped the wake silently after the result frame was
  written. All four now route through `warnWakeSkipped` with tags
  `no-frame-runtime`, `no-agent-or-session` (resolved sessionID/agentID),
  `chain-limit`, `no-session-entry` (sessionID).
  *Evidence:* commit `16578e01`; failing-first spec 6 pass / 3 fail before -
  > 9 pass / 0 fail after; new tests cover missing runtime, session-only /
  agent-only / neither identity, missing frameEngine, chain-limit reason, and a
  valid-wake zero-warning control; `npm run test:unit` isolated worktree at
  `c2067628` -> 4724 pass / 0 fail / 34 skipped (RC=0). Durable-queue fallback
  for missing identity remains an owner behaviour decision (not implemented).
  AGIS beginning/end passes recorded in `16578e01`.

- **D1 — database driver fallback docs corrected to `sqlite`.**
  `resolveConfiguredDriverID` defaults to `sqlite`; four active docs still
  claimed `aeordb` was the unset-driver fallback. Corrected
  `docs/reference/database-drivers.md:10,52`, `docs/reference/configuration.md:47`,
  plus the same wrong claim in `docs/guides/development.md:37` and
  `docs/operations/database.md:13`; AeorDB remains explicitly selectable.
  *Evidence:* commit `771ac4c8`; new failing-first docs test compares all four
  pages to `resolveConfiguredDriverID(null)` and passes; docs + driver-selection
  specs 22 pass / 0 fail; `npm run test:unit` isolated worktree at `1919c2a4`
  -> 4725 pass / 0 fail / 34 skipped (RC=0). AGIS beginning/end passes recorded
  in `771ac4c8`.

- **D2+D3 — tools reference inventory synced to 69 registered tools.**
  `docs/reference/tools.md` said 63 and omitted six registered tools
  (`transcribe`, `script-from-plan`, `question-escalate`, `schedule_recurring`,
  `schedule_list`, `schedule_cancel`); loop-control list omitted `script-get`,
  `next-step`, `script-set`. Corrected count/inventory/loop list and added a
  source-pinned docs test that builds the real `registerBuiltInTools` map and
  compares both directions with the doc set + checks all
  `AGENT_TOOL_DEFINITIONS` names.
  *Evidence:* commit `cbfc1188`; failing-first docs test failed on stale 63
  count/missing names then passed (8/8); `npm run test:unit` isolated worktree
  at `56919684` -> 4726 pass / 0 fail / 34 skipped (RC=0). AGIS beginning/end
  passes recorded in `cbfc1188`. Card evidence nuance: transcribe is also a
  missing registered tool (63+6=69), not just the report's five.

- **D4 — documentation gate verified green.** The gate that D4 reported red
  (unindexed reports + missing authority banners) is fixed by `0d218304`:
  `node --test spec/architecture/documentation-spec.mjs` -> 8 pass / 0 fail
  (includes canonical-index, relative-link, and authority-banner checks). No
  further work required beyond the status verification.

- **S2 — bounded JSON body failures now carry a discriminated reason.**
  `readBoundedJsonBody` returned `null` for empty, malformed, oversize and
  stream-error, so all five plugin-admin callers answered malformed/6KB bodies
  as "missing field". Now returns `{ok:true,value}` or
  `{ok:false,reason}` (`empty`/`malformed`/`too-large`/`stream-error`) and
  `writeBoundedJsonBodyFailure` maps them to 400/413 JSON messages at install,
  uninstall, set-enabled, updates and unload.
  *Evidence:* commit `d8ad0ebd`; new `spec/server/bounded-json-body-spec.mjs`
  covers all four reasons, exact-limit boundary, stream error and all five
  routes x malformed/oversized/empty; new + 7 existing plugin-admin specs 53
  pass / 0 fail; `npm run test:unit` isolated worktree at `4cd60e6c` -> 4734
  pass / 0 fail / 34 skipped (RC=0). Card nuance: actual call sites are five
  (report said four). AGIS beginning/end passes recorded in `d8ad0ebd`.

- **C1 — system-settings visibility/render hooks torn down on app disconnect.**
  `maybeLoadSystemSettingsPlugins` installed a document `visibilitychange`
  listener and store render subscription with only a self-healing install guard,
  no teardown. Added exported idempotent `disposeSystemSettingsPluginsHooks(app)`
  (removes visibility listener, unsubscribes state.off, clears handlers/guards)
  and called it from `KikxApp.disconnectedCallback`.
  *Evidence:* commit `565c72d4`; failing-first tests failed before (missing
  dispose export; real app remove left listener) then 34/34 pass across
  system-settings-plugins-spec + client-lifecycle-spec; new tests cover
  repeated install, teardown, reconnect reinstall, and real app disconnect;
  `npm run test:unit` isolated worktree at `b952e270` -> 4736 pass / 0 fail /
  34 skipped (RC=0). AGIS beginning/end passes recorded in `565c72d4`.

- **S5 — startup failures reported by named stage, not uncaughtException.**
  `src/server/index.mjs` wrapped config/createServer/auth/listen stages with a
  new `startupStage` helper and top-level `runStartupMain` in
  `src/server/startup.mjs`, which logs
  `Kikx failed to start at stage "<stage>":`, attempts
  `shutdown('startup', 1)` best-effort, and exits 1; listen errors are now
  awaited instead of async uncaught. Successful boot still logs the listening
  line.
  *Evidence:* commit `a4684622`; new failing-first
  `spec/server/startup-failure-spec.mjs` 5/5 pass including a real spawned
  `index.mjs` boot failure (invalid driver) -> exit 1 with stage-named stderr,
  no `Kikx process uncaughtException`, no listening line; `npm run test:unit`
  isolated worktree at `7c9436a2` -> 4741 pass / 0 fail / 34 skipped (RC=0).
  AGIS beginning/end passes recorded in `a4684622`.

- **T2 — script finalize routes through `finalizeFrameType()`.**
  The script `finalize` step hardcoded `AgentMessage`, so a scripted finalize
  with `turnReport: true` bypassed the Update card / EndTurnToolFrame contract.
  Exported `finalizeFrameType` from agent-loop-state.mjs and used it in the
  script finalize branch; non-report finalize still commits AgentMessage.
  *Evidence:* commit `4b417fce`; failing-first turnReport test failed
  (AgentMessage vs EndTurnToolFrame) then 40/40 pass in agent-interface-spec
  and 78 pass across related agent/loop specs; `npm run test:unit` isolated
  worktree at `46bcacff` -> 4742 pass / 0 fail / 34 skipped (RC=0). AGIS
  beginning/end passes recorded in `4b417fce`.

- **T3 — inert `yieldedAgentMessage` guard removed; phantom frames no longer
  suppress explicit final frames.** `state.yieldedAgentMessage` was written
  only on the phantom-AgentMessage path and guarded final-frame emit, so a
  phantom AgentMessage silently dropped a later end-turn/script final frame.
  Removed guard, dead state field and writer; `suppressFinalFrame` deferral
  path and T1 notice ordering preserved.
  *Evidence:* commit `4535a633`; failing-first phantom+end-turn test failed
  ([AgentMessage, Done], missing EndTurnToolFrame) then 41/41 pass in
  agent-interface-spec and 69 across related loop specs; `npm run test:unit`
  isolated worktree at `6ec174f7` -> 4743 pass / 0 fail / 34 skipped (RC=0).
  AGIS beginning/end passes recorded in `4535a633`.

- **T4 — dead `isInternalStreamingOutput` export/import removed.** The helper
  had no call site since `0976ffe8`; live classification lives in
  `provider-retry.mjs` `isSubstantiveProviderOutput`. Removed declaration and
  unused import.
  *Evidence:* commit `78817105`; `grep -rn isInternalStreamingOutput src spec`
  -> zero matches; targeted agent/loop specs 46 pass / 0 fail; `npm run
  test:unit` isolated worktree at `8024f9b4` -> 4743 pass / 0 fail / 34 skipped
  (RC=0). AGIS beginning/end passes recorded in `78817105`.

- **C4 — update-action spec deadline timers cleared in after hook.** The spec's
  read-intent tests armed the default 30s viewing-deadline timer on per-test
  app stubs, so the file passed 5 tests but never settled (cancelled at timeout;
  aggregate client run froze without a summary). Added a file-scope `after`
  hook tracking created apps and clearing `_readDeadlineTimers`; assertions and
  production timer behavior unchanged.
  *Evidence:* commit `b7327d1c`; before: `timeout 15 node --test
  spec/client/update-action-spec.mjs` -> RC=124, file cancelled; after: tests
  5 / pass 5 / fail 0 / RC=0 with full summary in 254 ms; `npm run test:unit`
  isolated worktree at `f88f7bb5` -> 4743 pass / 0 fail / 34 skipped, RC=0 in
  15.0s (down from ~63s because the client spec no longer burns its 30s file
  timeout). AGIS beginning/end passes recorded in `b7327d1c`.

- **C5 — spike benchmark writes results outside the tracked checkout file.**
  `spike-benchmark-puppeteer.mjs` overwrote tracked `spike-results.json` on
  every run, dirtying porcelain. Now writes
  `KIKX_SPIKE_RESULTS_PATH || path.join(os.tmpdir(), 'kikx-spike-results.json')`
  and logs the path; static fixture root unchanged. Existing foreign dirty
  `spike-results.json` preserved untouched.
  *Evidence:* commit `e62f260c`; failing-first source-pin spec
  `spec/scripts/spike-writer-path-spec.mjs` failed on tracked-path write then
  passed; `node --check` benchmark OK; `npm run test:unit` isolated worktree at
  `9f74138f` -> 4744 pass / 0 fail / 34 skipped (RC=0, 14.5s). AGIS
  beginning/end passes recorded in `e62f260c`.

- **C2 — client boot/JSON requests are bounded and boot descriptors fetched
  once (verified fixed by `a0f5acbc`).** `app.mjs` boot fetch now carries a
  4000 ms `AbortSignal.timeout` and hands the payload to the shell through
  `frame-component-registry.mjs` (`setBootClientComponents` /
  `takeBootClientComponents`), so `loadClientComponents` does not issue a second
  `/api/v1/client-components` request; `kikx-json-api.mjs` `requestJSON` applies
  `DEFAULT_REQUEST_TIMEOUT_MS = 15000` via `AbortSignal.timeout` (and combines
  existing signals).
  *Evidence:* commit `a0f5acbc`; `node --test
  spec/client/client-boot-performance-spec.mjs` -> 3 pass / 0 fail (default
  abort timeout attached, stalled request aborts, boot descriptors consumed
  once). Residual note: boot still waits bounded up to 4 s for the descriptor
  read before falling back to the built-in app import; no unbounded first-paint
  stall remains.

- **C3 — AEOR vendor root resolved checkout-relatively; env override documented.**
  Removed the hardcoded `/home/wyatt/Projects/aeor-web-components` fallback in
  create-server.mjs. New `src/server/aeor-components-root.mjs` tries
  `<checkout>/vendor/aeor-web-components`, `node_modules`, and sibling checkout
  layouts (first existing directory); options/config/env
  `AEOR_WEB_COMPONENTS_DIR` still win. Extracted to keep create-server.mjs
  under the 800-line cap (784). Added the key to `.env.example` and updated
  README repo-map wording.
  *Evidence:* commit `ca885f84`; failing-first
  `spec/server/aeor-components-root-spec.mjs` covers vendor preference,
  workspace sibling resolution, missing fallback, no `/home` pin, and
  `.env.example` key; host resolver probe returns the existing
  `/home/wyatt/Projects/aeor-web-components`; `npm run test:unit` isolated
  worktree at `6f5d385d` with explicit `AEOR_WEB_COMPONENTS_DIR` -> 4748 pass /
  0 fail / 34 skipped (RC=0, 14.4s). AGIS beginning/end passes recorded in
  `ca885f84`.

- **S4 — stale ignored `./server.pid` deleted.** The gitignored file named dead
  PID 274558 and had zero readers/writers in src/spec/scripts/docs. Deleted the
  local artifact; no committable code change (ignored by `.gitignore:27`).
  *Evidence:* `grep -rn server.pid src spec scripts README.md` -> zero code
  readers (only findings/report provenance); `ls server.pid` -> removed;
  `git status --short` unchanged (file was ignored). AGIS beginning/end passes
  recorded in this board commit.

- **R6 — worker self-promotion to coordinator refused.** `AgentUpdateTool`
  passed `isCoordinator: true` through `assertAgentMutation`'s self
  short-circuit, letting a worker mint coordinator authority in one call. Added
  a 403 gate before patch construction: a non-coordinator cannot set
  `isCoordinator: true` on itself; existing coordinator self-updates, non-role
  self edits, and coordinator promotion of descendants remain allowed.
  *Evidence:* commit `a22fc59a`; failing-first self-promotion test failed
  (missing rejection) then 8/8 pass in agent-coordinator-flag-spec and 38 pass
  across role/mutation/todo-authority specs; `npm run test:unit` isolated
  worktree at `58cfe15f` -> 4750 pass / 0 fail / 34 skipped (RC=0, 13.9s).
  Wider role-model redesign (R1-R5, R7-R11) remains separate. AGIS
  beginning/end passes recorded in `a22fc59a`.

- **UI-perf mounted `<kikx-frame-item>` DOM-count mechanism located (no
  literal cap; the old `_renderStats.frameItem` label was wrong).**
  The measured 100/400/1200 frames → 100/400/480 count is vendor page
  arithmetic: `PAGE_SIZE = 120`
  (`src/client/components/kikx-page-context.mjs:12`) × the tail prefetch band
  of `prefetchPages` default 3 (`aeor-scrollview.js:33-36`): `setSource` loads
  the last page initial (`:355-360`), `_prefetchAround` (`:1153`) loads
  `index ± 1..3` (`:1399-1406`) → 4 tail pages (fewer when totalPages < 4).
  1200 frames = pages 6-9 = 480; 400 = pages 0-3 = 400; 100 = page 0 = 100.
  `_enforceLoadedPageBudget` (U1 fix) keeps the same radius+1 tail band.
  *Label correction (2026-12-29):* the 100/400/1200 → 100/400/480 figures are
  DOM `domItems` counts, not `_renderStats.frameItem` — that counter is a
  monotonic rebuild tally (`src/client/components/render-stats.mjs:21-25`)
  with no cap by construction, and no probe in the lane ever read it.
  *Evidence:* dated "Mechanism located" addendum in
  `docs/reports/2026-12-27-ui-perf-measurements.md`; vendor source lines read
  at `/home/wyatt/Projects/aeor-web-components/components/aeor-scrollview.js`
  (vendor `aeor-web-components` at commit `b70dd54d`, file md5
  `afe1e8a9cf9045c6e85d4a19cd4c0571`);
  node arithmetic reproducer printed 480/400/100 for 1200/400/100 frames.
  Live-DOM re-measurement 2026-12-30 confirms all three boots (100/400/480):
  only N=1200 was measured in the 2026-12-27 report — 100/400 were its
  predictions, now first measured live (Rook 5778e2e4).
  No code change required; R3/R4 are not invalidated by a phantom cap.

- **S6 — plugin-registry refactored under the 800-line hard cap.**
  Extracted plugin ownership ledger and `releasePlugin` mechanics to
  `src/core/plugins/plugin-registry-ownership.mjs` (95 lines), keeping thin
  wrappers and the `registerClass` override in place; `plugin-registry.mjs`
  dropped from 800 to 737 lines with public API and behavior unchanged.
  *Evidence:* commit `ecc8cd2b`; targeted plugin/registry specs 56 pass (main
  tree source-file-size failure was foreign dirty compaction-service.mjs at
  807); `npm run test:unit` isolated worktree at `6115efda` -> 4750 pass /
  0 fail / 34 skipped (RC=0, 14.5s) including source-file-size-spec. AGIS
  beginning/end passes recorded in `ecc8cd2b`.

- **Timezone docs reconciliation — owner ruling recorded and landed.** Wyatt's
  2026-12-29 ruling recorded verbatim as an "Owner decision (2026-12-29)"
  section in all three timezone docs: a **system-level** Timezone selector on
  the Kikx System/Settings page (defaults to the host system's offset) *and* a
  **user-level** Timezone selector on the User Settings page (defaults to the
  system timezone). The conflicting prior framings are marked `SUPERSEDED`
  (three-options text, the 2026-12-26 property-of-speaker decision, the
  "ready-for-implementation" deliverables); six contradictory status lines
  reconciled; README timezone trio re-worded to "owner-ruled 2026-12-29
  (two-tier selector design)"; finding **D5** status cell → "confirmed; owner
  ruling 2026-12-29 (two-tier selector) — docs reconciled, implementation
  pending".
  *Evidence:* commit `88c3f444` (5 docs paths, 65 insertions, 7 deletions,
  pushed, HEAD == ls-remote 12:13:39); `docs/debug-findings-index.md` D5 row;
  Pulse proofs todos `d43a4d98` + `d8233849`.
  *Gate:* implementation of timezone behaviour still requires the owner's
  explicit go-ahead — docs are reconciled; code is not started.

- **Participants button restored.** The top-bar participants control was built
  but never created in the live DOM: the shell transplant keeps the whole
  top-bar search group from the first paint, so a sessionless first paint froze
  the node out for the page's lifetime. Fixed in commit `4fe8d303` (18 files,
  +1575/−42) using the roster-slot shape.
  *Evidence:* probe **root→session PRE 0→0 / POST 0→1** with the
  session→session control passing both ways; 37/37 targeted specs including the
  **unmodified** caret contract (`render-mutate-batch8-spec.mjs:45`); served
  module md5 `c497d1b8` == disk on `:3002`; todos `97cc839c`, `bc2fac31`,
  `89928560`.
  *Caveat:* at 11:42 local, `HEAD eeb49fea` was ahead of `origin f3891ac0` —
  the external writer's push state, not this team's.
- **`:3002` outage — root-caused and recovered.** The server was not "dead": it
  was in an infinite `systemd` restart loop, dying on an uncommitted
  `SyntaxError` at `compaction-service.mjs:663` 3–4 s after that edit's
  `10:25:28` mtime. Death bounded `10:25:31`→`10:25:32`; no OOM
  (`journalctl -k` negative-controlled, 0 hits); no reboot (booted Dec 27
  `11:27`). Boot restored `11:23:49`.
  *Evidence:* todo `f94e2da7` proof (durable); `/tmp/tempo-outage/3002-postmortem-2026-12-29.md`
  is volatile provenance only.
  *Caveat:* `:3001` survived by in-memory luck — no watcher, old pid — and would
  hit the same break on its next restart.
- **Coordination-card right-alignment styling fix.** Commit `01e4d821` (Dec 25)
  added `justify-self: start` for the coordination modifier.
  *Evidence:* negative control across two checkouts — `kikx2` serves
  `coordination-frame.css` md5 `19853663` (pre-fix, no `justify-self: start`),
  `kikx` serves `9a116779` (has it); todo `d75baeb6`.
- **Guided compaction scope guides work as shipped.** A scope guide ("strip
  anything related to balloons") does what it asks: **0 hits as-shipped vs 2–6
  in controls**, across 5 distinct runs. Guides that ask for a
  record-contradicting fact are the unstable case, not scope guides.
  *Evidence:* the dated correction in
  `docs/reports/2026-12-29-guided-compaction-investigation.md`, committed
  `c1e4efcb`.
- **Docs lane green.** Commits `0d218304` (9 paths), `8d0e8fcc` and `c1e4efcb`
  (2 paths) pushed; documentation gate 6/6 post-push; `HEAD == ls-remote`
  stamped.
  *Evidence:* todos `06cf256d`, `83465100`.
- **OCR tooling defects recorded** (so they can be fixed rather than
  rediscovered): the `ocr` tool always backgrounds because its 2500 ms inline
  budget is far below its measured ~11.7 s runtime, and the completion arrives
  as a hidden frame — which is why two workers reported it as hung; and
  `bot-ocr` is not on `PATH` (RC=127) although the canonical binary at
  `~/.bot-common/tools/bot-ocr` is healthy (10.4 s on the same image).
  *Evidence:* todo `378382bd` (session transcript) is the durable anchor: it
  records both feedback report ids written through the `feedback-report` tool
  (`834a984d637e28b4cdd3e4f5` — the inline-budget/hidden-completion defect, and
  `d86d6e3b80b53b574ad4a0f5` — `bot-ocr` absent from `PATH`) together with the
  stamped measurements they cite.
  *Known gap:* a first-party filesystem probe of `/feedback` on this host
  returned no such directory, so treat the ids as AeorDB records to query
  rather than local files; the todo proof is what must survive.
  *Framing correction (owner, 2026-12-29):* the internal `ocr` tool is the
  Vision-aligned path, so these defects are the work to fix rather than a
  reason to route around it; `bot-ocr` is a temporary fallback workaround
  only, never the recommendation.

## 5. CLOSED

Retained for provenance only. No action.

- `:3002` investigation todos — `f94e2da7` complete; `c0dc92fc` superseded by it.
- Screenshot OCR leg — `d75baeb6` complete; Rook's `2aa795ee` superseded and
  stood down; coordinator `e7ba4ea5` complete.
- §7 exclusion note in the findings index — shipped in `c1e4efcb` (todo
  `5c0c5d3b`).
- Marie's role audit — coordinator flag verified `false`, worker script
  confirmed.
- Guided-compaction docs correction — landed (todos `5f80d035`, `83465100`).
- Pulse's coordinator role — measured coordinator of no other session and
  demoted to worker; harness defect filed as feedback `2eb4749b`.

## 6. DEFERRED — LATER (owner ruling 2026-12-30)

Not blockers. Owner answered "do this later" and will define "later" when the
migration timing is decided.

- [ ] **Obvious TODO — remove social-role legacy compatibility fallbacks.**
  Owner ruling 2026-12-30 (Q1): keep the legacy `isCoordinator` flag and the
  `compaction_score`/`compactionCrownedClock` and `ocr_score` tag fallbacks for
  now; remove them in a later migration. Scope when picked up: delete
  `inferLegacySpecialRole` / `legacySpecialRoleHints` in
  `src/core/agents/social-role-resolution.mjs` and
  `inferLegacySpecialRoleID` / `legacyFallback` handling in
  `plugins/social-roles/{service,selection,role}.mjs`; replace old coordinator
  UI checkbox and score/tag selection paths with explicit role bindings; migrate
  remaining agent flags/tags and specs. *Evidence:* owner answer Q1
  2026-12-30; integration commit `451d7c69`; source TODO markers added in
  `social-role-resolution.mjs` and `plugins/social-roles/service.mjs`.
