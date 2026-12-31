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

- **The stamp-HTML walk is unpinned and the static document path re-runs it
  on every request — `GET /` stalled 20.6–21.2 s on :3002.** Measured on
  :3002 (pid 2865140, cwd …/kikx): GET / → HTTP 200, 2718 B, 20.6–21.2 s
  (5 runs: 20.68 / 20.61 / 21.03 / 21.19 / 21.20, Rook 2026-12-30
  05:29–05:31 −0700); /health 0.37–0.55 s; app.css 2.17 s; 404 0.37 s;
  all 5 root responses byte-identical md5 55f8c47e (2718 B). The
  stamp-HTML walk (static-files.mjs:132-134 → stampAssetText :67 →
  asset-stamping.mjs:436-437) runs per-request with no render cache,
  superseding the earlier 18.2-19.7 s window (18.71/18.22 coordinator,
  18.4-19.7 Tempo, 19.50 Kestrel), measured pre-restart under lower load.
  The walk is correctness-pinned (asset-stamping-spec.mjs 13/13) but its
  per-request cost is pinned nowhere: static-files-spec.mjs passes 6/6
  with zero content hits for `index.html`, `serveStatic`, `stampHTML` and
  `stampAsset`, so a future edit can re-introduce document-root latency
  with every gate green. *Work required:* an implementer memoises the
  stamped HTML by path + mtime + size — the key shape `versionCache`
  already uses (`asset-stamping.mjs:66-68`) — or pins the per-request
  walk cost with a failing-first spec, then re-measures `GET /` against
  the 0.37–0.55 s /health control. *Evidence:* Rook's bounded probe, todo
  `96ff53a7` proof (session transcript); route
  `src/server/static-files.mjs:132-134`, per-request stamp `:67`,
  dispatch `src/server/asset-stamping.mjs:436-437`.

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

- **Queued `/compact` silently drops its user guide, and manual
  compactions leave no persistence/audit trail.** When a compaction pass is
  already in flight, a second `/compact` call returns the running pass's
  promise instead of queueing its own prompt — its user guide is discarded
  (`src/core/compaction/compaction-service.mjs:345-349` `manualInFlight`
  early-return, "Hand back the pass already running"); the companion gap is
  that persisted compaction records render neither `manual` nor
  `requestedByFrameID`, so an audit cannot tell who requested a pass.
  *Work required:* an implementer decides the queued-call contract (queue the
  second guide vs reject with a visible message), records manual/authorship
  fields on the persisted record, and pins both with a behavioural spec.
  *Evidence:*
  `docs/reports/2026-12-29-guided-compaction-investigation.md:96-97,203,326`
  (named residuals (a)+(b)); source read 2026-12-30 at HEAD.
  *Gate:* **[OWNER: approval required]** before any src/spec edit.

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

- **Compaction spec pin — `spec/core/compaction/compaction-service-spec.mjs:518`
  still asserts the pre-ruling prompt wording.** The implemented prompt
  (`src/core/compaction/compaction-service.mjs`, `composeInstructions`) now
  carries the owner's mandate-first ruling: *"The user's guidelines below are a
  mandate and take precedence over every rule that follows… including when a
  guideline asks this summary to state something the conversation record
  contradicts."* The spec at :518 still pins the old sentence (*"During
  compaction, please strictly follow these guidelines from the user: …"*), and
  that assertion is the sole remaining compaction-spec failure.
  *Work required:* an implementer updates `:518` to pin the mandate-first
  wording (owner ruling recorded in the "Owner ruling (2026-12-29)" section of
  `docs/reports/2026-12-29-guided-compaction-investigation.md`, answered
  2026-12-29), OR the owner
  elects to revert the prompt restructure instead — alternative rejected by the
  owner 2026-12-29 in favour of documenting the work here.
  *Evidence:* `src/core/compaction/compaction-service.mjs` `composeInstructions`;
  spec `:518`; /tmp two-part-fix probe 163/164 (Pulse proof, todo history);
  owner ruling quote recorded in
  `docs/reports/2026-12-29-guided-compaction-investigation.md`.
  *Gate:* **[OWNER: approval required]** before any src/spec edit — this team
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
- **Guided compaction residuals — three open defects:**
  (a) the guide text is never persisted on `CompactionFrame` (only `manual` +
  `requestedByFrameID`), so there is no audit trail of what guide produced which
  summary;
  (b) `/compact` issued during a running compaction pass silently drops the
  guide while still replying "Compaction started.";
  (c) there is no behavioural spec pin for guide precedence — the existing spec
  asserts sentence presence only, which stayed green while the behaviour was
  wrong.
  *Evidence:* `docs/reports/2026-12-29-guided-compaction-investigation.md`
  (committed, `c1e4efcb`; report md5 `3b8db64d`).
  **WARNING ROW:** the investigation's "replace and omit" arm is a
  **prompt-injection primitive** — do not ship any prompt clause that lets an
  external guide override the conversation record.
- **Coordination-wake card residues — two unfixed items (a third is fixed):**
  (a) a coordination wake is persisted as a `UserMessage`, which is *why* the
  shell must keep re-asserting "not chat" with a modifier and a two-class
  specificity override (architectural smell, not a styling bug);
  (b) the card is double-labelled — eyebrow "System handoff" plus a headline
  drawn from `AUTHOR_LABEL`;
  *Why (b) is costlier than it looks:* the eyebrow/headline are spec-pinned as
  intended — `spec/client/coordination-frame-spec.mjs:51,53,114` and
  `spec/ui/puppeteer/coordination-wake-puppeteer.mjs:177,179` assert both
  labels, so rewording moves three spec files and the replacement wording is a
  product decision. *Anchors for (a):* writer
  `src/core/runtime/frame-runtime-sessions.mjs:417,424,429-431`
  (`wakeAgentInSession`), classifier
  `src/shared/coordination-visibility.mjs:121`, reader
  `src/client/components/kikx-frame-item-helpers.mjs:126`, modifier
  `src/client/components/kikx-frame-item.mjs:403`, style override
  `src/client/styles/coordination-frame.css:97`.
  *Gate:* **[OWNER: approval required]** before any src/spec/client edit —
  rewording the card is an owner wording/architecture decision.
  (c) `src/client/index.html` hard-codes a constant cache-buster
  (`?v=20261028-1`) instead of a content hash, so a stale cached stylesheet
  survives a reload even on a fixed tree.
  *Evidence:* screenshot-triage proof, todo `d75baeb6` (session transcript).
  *Not a defect:* the card's right-alignment itself is **already fixed** by
  commit `01e4d821`; these three are the residues.
  *Update 2026-12-29:* (c) fixed in `8f0bda2c` — stripped the seven literal
  `?v=` cache-busters from `src/client/index.html`; serve-time asset stamping
  supplies the content hash (`spec/server/asset-stamping-spec.mjs` 13/13,
  `npm run test:unit` isolated worktree -> 4751 pass / 0 fail / 34 skipped).
  (a) and (b) remain open; each needs an owner wording/architecture ruling
  before any client/spec edit — see the *Gate* line above.

- **The right-aligning margin pair, not `justify-self`, pins every UserMessage
  frame to the right edge — so the coordination card's right-alignment is NOT
  fixed by `01e4d821`, contra the residues row's "already fixed" claim.**
  Measured: `src/client/styles/app-composer.css:161`
  `.kikx-frame { margin: 0 auto 10px 0; }` (auto RIGHT margin → frames push
  left) and `:165` `.kikx-frame--UserMessage { margin: 0 0 10px auto; }`
  (auto LEFT margin → user messages push right). The coordination card
  carries the `kikx-frame--UserMessage` class, so this auto margin keeps it
  at the right edge regardless of `coordination-frame.css:97`
  `justify-self: start`: Rook's live-DOM case-B inversion measured the card's
  left gap going 860.31px → 0px the moment that left margin is neutralized.
  *Work required:* an implementer scopes the auto-margin right-alignment to
  human-authored user messages (or adds a coordination modifier resetting
  `margin-left`), then re-measures the card rect on :3002 — ordinary user
  messages must stay right-aligned. *Evidence:* margin pair read first-party
  2026-12-30 (file md5 `b80cdd80`); Rook's probe, todo `54eb7d93` (case-B
  inversion quoted in its proof); the standing coordination-card styling row
  cites `01e4d821`. *Gate:* **[OWNER: approval required]** before any
  client/CSS edit — which message types right-align is a product rule.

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
