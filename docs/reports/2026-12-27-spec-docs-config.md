# Spec-suite run and docs/reference cross-check — 2026-12-27

> **Current documentation — Kikx v3 (unreleased).** Read-only audit of the spec
> suite and of every `docs/reference/*.md` claim that is checkable against source.
> Measured at HEAD `9bb03965`, `git status --porcelain` stamped
> `2026-12-27T13:46:36-07:00` (`date -Is`). No source or spec file was modified;
> probes ran in `/tmp` only.

**Lane:** `spec/**` suite execution + `docs/reference/*.md` vs `src/**`
**Auditor:** MiMo (agent `74408230-f861-4e9b-96f1-1c7cede5e87e`)
**Mandate:** documentation and debugging only. Workers never `git add/commit/push`;
Zav compiles and pushes. `configuration.md:67` compaction-crossover 22,040 is
covered by server-audit **S1** (+ errata) and is NOT re-reported here.

**Status:** findings only. Every mismatch below cites doc `file:line` vs source
`file:line` and names which side is wrong.

---

## Part 1 — Spec-suite run

### 1.1 Command and environment (stamped)

- Stamp: `date -Is` → `2026-12-27T13:46:36-07:00`, `git rev-parse --short HEAD`
  → `9bb03965`.
- Canonical command: `npm test` → `timeout 600 node scripts/run-test-lanes.mjs`
  (`package.json` scripts), which runs the disjoint lane globs defined in
  `scripts/test-lanes.mjs:11-13`: unit = `spec/**/*-spec.mjs` (hermetic),
  `ui:playwright` = `spec/ui/playwright/*-playwright.mjs`.
- A diagnostic per-directory sweep ran first: every `spec/<dir>/**/*.mjs` fed
  directly to `node --test` with a 240 s `timeout` per directory
  (logs `/tmp/mimo-suite-*.log`), deliberately BROADER than the canonical glob
  so that non-spec files would be visible.

### 1.2 Per-directory sweep results (240 s bound each)

| Directory | files | RC | tests | pass | fail | skipped | notes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| architecture | 5 | 1 | 22 | 20 | 2 | 0 | both failures = documentation gate (see 1.4) |
| core | 266 | 1 | 2430 | 2398 | 1 | 31 | the 1 fail is `.manual.mjs` (probe artifact) |
| ownership | 8 | 0 | 80 | 80 | 0 | 0 | green |
| plugins | 16 | 0 | 95 | 95 | 0 | 0 | green |
| scripts | 6 | 0 | 42 | 42 | 0 | 0 | green |
| server | 48 | 0 | 336 | 334 | 0 | 2 | green |
| shared | 11 | 0 | 62 | 62 | 0 | 0 | green |
| support | 3 | 0 | 3 | 3 | 0 | 0 | green |
| ui | 123 | 124 | 158 | 146 | 11 | 0 | 124 = `timeout` kill at 240 s (see 1.3) |
| client | 206 | 1 | 1623 | 1622 | 1 | 0 | the 1 fail = `support/` file (probe artifact) |

Total executed in the sweep: 4,852 tests, 4,805 pass, 16 fail, 33 skipped
(124 on `ui` means the run was killed before its summary; its 158/146/11 are the
last reporter block printed before the kill).

### 1.3 Triage of every failure

1. **`spec/architecture/documentation-spec.mjs` — REAL, in-lane, currently
   failing (2 assertions).** `spec/architecture/documentation-spec.mjs:46`
   ("the canonical index includes every documentation file") fails with
   `Unindexed documentation: ./kikx-resource-performance-audit-20261227.md`,
   `./reports/2026-12-27-role-script-separation.md`; `:79` ("every documentation
   file declares its authority near the top") fails for
   `docs/reports/2026-12-27-agent-loop-state-audit.md` and
   `docs/reports/2026-12-27-role-script-separation.md` — neither carries one of
   the banner words the gate matches (`documentation-spec.mjs:86`: current,
   active, completed, superseded, historical, canonical). This file IS in the
   canonical unit glob (`*-spec.mjs`), so `npm test` goes red until (a) the new
   docs are added to `docs/README.md` and (b) the two reports get an authority
   banner line. Not a product defect; a docs-integration gate doing its job —
   but it means **no docs commit can be called green until the index and
   banners land together**.
2. **`spec/core/plugins/plugin-authority-revoke.manual.mjs` — probe artifact.**
   The file header (`:1-4`) declares it a manual reproduction script that
   `process.exit(2)`s without `ORG_AEOR_KIKX_DATABASE_URL`. It does not match
   the unit glob `*-spec.mjs`, so the canonical lane never runs it; my broad
   sweep did. Not a defect.
3. **`ui` RC=124 (killed at 240 s) — probe artifact of the broad glob.** The
   failing/hanging files are `spec/ui/scrollview-testbed/serve.mjs` (195.4 s —
   it is a fixture HTTP server, not a test), `spec/ui/spike/canvas-cards/
   spike-collector.mjs` (120.3 s), plus fixture/client files
   (`playwright/fixtures/*/client/*.mjs`, `scrollview-testbed/*.mjs`,
   `spike/umbralink/umbralink-client.mjs`). None match `*-spec.mjs`; the only
   canonical-lane file under `spec/ui` is
   `spec/ui/stagehand/stagehand-keyless-spec.mjs`.
4. **`spec/client/support/sidebar-scope-spy.mjs` — probe artifact.** A
   support/ helper, not `*-spec.mjs`.
5. **Relation to Kestrel's "1,522 then freeze" (client+ui aggregate).** The
   measurement here is consistent with, but does not yet reproduce, that
   observation: `spec/ui/scrollview-testbed/serve.mjs` alone ran 195 s inside
   my `ui` sweep and `spike-collector.mjs` 120 s, and neither prints reporter
   output while running — an aggregate bounded at 180 s would sit on a
   growing-then-stopped log with a large pass count already printed, which is
   exactly the reported symptom, and the pass count would depend on how far the
   real specs got before the bound. A dedicated combined-glob confirmation run
   is recorded in §1.5.

### 1.4 What the canonical `npm test` did

Command: `npm test` → `timeout 600 node scripts/run-test-lanes.mjs`
(`/tmp/mimo-npm-test.log`, 699,113 B, 13:56 PT, md5 `df7c7c9bd918af63c8143a91a844b0cf`),
log finalized 13:56 PT (file mtime; lane durations sum ≈ 93 s) at HEAD
`9bb03965`. Exit: `LANES_FAILED=1`, `LANES_EXIT=1` ⇒ npm exit 1 (inference:
the runner's exit propagates through npm; npm's own code was not separately
captured). By design this selects the default lanes only
(`unit` + `ui:playwright`); stagehand, puppeteer and proof:live-boot are **NOT
RUN** (the log prints "not selected — needs live services"). Recorded per-lane
summary verbatim from the log:

| lane | result | exit | time | registered | executed | pass | fail | skipped |
|---|---|---|---|---|---|---|---|---|
| unit (`spec/**/*-spec.mjs`) | FAIL | 1 | 65,926 ms | 4,670 | 4,634 | 4,634 | 3 | 33 |
| ui:playwright (37 tests) | PASS | 0 | 26,822 ms | 37 | 37 | 37 | 0 | 0 |
| ui:stagehand | NOT RUN | — | — | — | — | — | — | — |
| ui:puppeteer | NOT RUN | — | — | — | — | — | — | — |
| proof:live-boot | NOT RUN | — | — | — | — | — | — | — |

(registered = `ℹ tests`, which includes skipped; the lane's `executed` = registered − skipped − fail = `ℹ pass`.)

The unit run printed `ℹ tests 4670 / ℹ pass 4634 / ℹ fail 3`; its
`✖ failing tests:` list names three: `spec/architecture/documentation-spec.mjs:46`
(canonical index — unindexed `./kikx-resource-performance-audit-20261227.md`,
`./reports/2026-12-27-role-script-separation.md`), `:79` (authority banner —
`agent-loop-state-audit.md`, `role-script-separation.md`), and
`spec/core/agents/provider-wait-heartbeat-spec.mjs:42` (`expected >=2 onWait
ticks, got 1`). The summary's `ℹ fail 3` and the three-name `✖ failing tests:` list agree;
unit is the only failing lane (ui:playwright 0), so this run has exactly 3
failing tests.
The two doc-gate items are genuine and were fixed by the docs commits
(README index lines + banners); the heartbeat item is a load flake — solo re-run
`timeout 120 node --test spec/core/agents/provider-wait-heartbeat-spec.mjs`
→ `tests 5 / pass 5 / fail 0` (13:24:27 PT, proc-03b81a0191ce4f43; re-run
prompted by the 13:17 `--all` run's failure of this same assertion).

**Other run records, kept separate — never blended with the `npm test` numbers
above.** (a) `node scripts/run-test-lanes.mjs --all`, 13:17:06–13:20:37 PT
(process output `DD12B285C2FC478F`), all five lanes: `unit FAIL exit=1 66,212 ms
executed=4635 skipped=33` (its own unit summary: tests 4670 / pass 4635 / fail
**2** — the authority-banner doc item plus the heartbeat flake; the
canonical index passed at 13:17 only because the 2026-12-27 reports did not
exist yet — they were written 13:40–14:03),
`ui:playwright PASS 37/37`, `ui:stagehand PASS 25/25`, `ui:puppeteer FAIL
exit=1 executed=73/74` (fail: `mobile-bottom-follow-gesture-puppeteer.mjs:62`),
`proof:live-boot PASS 1/1`; `LANES_FAILED=2`, `LANES_EXIT=1`, `FULL_SUITE_RC=1`;
totals 4,670 + 37 + 25 + 74 + 1 = **4,807 registered**, 4,635 + 37 + 25 + 73 + 1 =
**4,771 executed** (= `ℹ pass`), 33 skipped, 3 failing tests (2 unit + 1
puppeteer). The puppeteer fail is also a load flake — solo
re-run of the same file: `tests 1 / pass 1 / fail 0` (13:25:21 PT,
proc-6cb796a86fc8bfbd). (b) Raw aggregate probe #1, 13:24:29–13:26:25 PT
(proc-0ecc69f8b543a530): `timeout 300 node --test $(find spec …)` →
`RAW_RC=0` printed, but that `$?` is the **`| tail -40` pipe's** status, not
node's — masked, not a pass verdict; its `tail -40` shows only the last two
failure blocks of the failing-tests list (`coordinator-stop-cascade` hover
timeout, `session-view-filters` "Node is detached from document") — the
summary and earlier entries fall outside the 40-line window, so this run's
counts are unknowable from surviving output (see §1.5 Run 1). (c) A third
record type exists — ten per-suite runs
`/tmp/mimo-suite-{architecture,client,core,ownership,plugins,scripts,server,shared,support,ui}.log`
(13:47–13:52 PT); directory-scoped, out of §1.4/§1.5 scope, blended into no
number above.
**Doc-gate context:** at fill time (2026-12-27T14:37:45-07:00, HEAD
`6a086056`) the gate reads `tests 6 / pass 5 / fail 1` — sole offender
`./reports/2026-12-27-ui-perf-measurements.md` (Kestrel's file, untracked at
14:37:56, missing from `docs/README.md`); it was 6/6 green earlier this window
(at 14:05:24 PT, proc-7ce3f65df851b786, and again at 14:29 per the
coordinator's run) and this new failure post-dates this fill, so it is noted
here, not owned by this report. `npm-test.log` remains the default-lanes run
only — it is NOT a five-lane "canonical `npm test`".

### 1.5 Combined-glob confirmation of the aggregate "freeze"

The combined-glob probe **did complete**; two bounded runs were recorded, and
neither was used for §1.4's numbers.

- Run 1 — 2026-12-27T13:24:29-07:00 → 13:26:25 (proc-0ecc69f8b543a530),
  command `timeout 300 node --test $(find spec -name '*-spec.mjs' -o -name
  '*-playwright.mjs' -o -name '*-stagehand.mjs' -o -name '*-puppeteer.mjs' |
  sort) 2>&1 | tail -40`, wall ≈116 s (well inside the 300 s bound).
  `RAW_RC=0` as printed is **invalid**: `$?` after a pipeline reads `tail`'s
  status, masking node's. The pipeline's completion and the final timestamp
  prove the run itself finished, but `tail -40` cropped the summary and all but
  the last two failure blocks (`coordinator-stop-cascade`,
  `session-view-filters`) — this run's test and failure counts are unknowable
  from the surviving output.
- Run 2 (the RC-capture re-run) — 2026-12-27T14:03:31-07:00 → 14:05:27
  (proc-5d2b914555b88981), same glob with stdout redirected to
  `/tmp/mimo-raw-suite.log` (717,260 B, 7,506 lines, md5
  `3e4d5caad7d9c524bb42b59166b446a7`). `RAW_NODE_RC=1` was echoed to the
  terminal outside the redirected stream, so the exit status was captured from
  the run itself while the log carries only node's own output. The full summary
  survived: `ℹ tests 4807 / pass 4769 / fail 5 / cancelled 0 / skipped 33 /
  todo 0 / duration_ms 115952.2`, with five named failures:
  - `the same hover without a press stops nothing` (10,977.6 ms)
  - `stopping the coordinator halts the whole team; stopping a specialist
    halts only that mind` (11,034.8 ms)
  - `18. setSource with preserveItems keeps surviving keyed nodes identical
    (rule 4)` (32,308.7 ms)
  - `Puppeteer: bottom pin survives sends with tall streaming replies; any user
    scroll unpins` (13,739.9 ms)
  - `a stored filter never lets an excluded frame reach the DOM, not even
    transiently` (4,810.0 ms)

**Verdict on the "1,522-then-hang": NOT reproduced.** Both runs completed in
≈116 s of the 300 s bound, and run 2 printed a complete summary — no plateau,
and neither run was truncated. **Log-growth sampling was not captured**: no
log-size time-series was recorded, so completion rests on wall-clock plus the
final summary lines; a byte-growth series remains open if required. Scope: the
`find` glob ran *every* suite including the browser lanes (stagehand/puppeteer/
playwright tests are present in the log; stagehand fell back to keyless Ollama),
so this was not a docs-only scope. One measured environment caveat: run 2's
puppeteer stacks resolve `puppeteer-core` from the sibling checkout
`/home/wyatt/Projects/kikx-workspace/kikx2/node_modules/…` — cross-checkout
module resolution was present in this run (observation only, not asserted as
any failure's cause). Hypothesis, labelled as such and not proven. Kestrel's
1,522-then-freeze is environment/lane-composition dependent — the browser lanes
need live services and the runner isolates them for that reason — rather than a
deterministic property of the aggregate glob.

**Reconciliation of failure counts (labelled, never blended).** (i) The "3 failures triaged" in my earlier stop message = the **lane-runner `--all` record (§1.4 a)**: authority-banner doc item + heartbeat flake (unit) + `mobile-bottom-follow` (puppeteer), `LANES_FAILED=2`, `FULL_SUITE_RC=1`. (ii) Raw **run 2** reports a *different* 5 (named above) — the banner, heartbeat and mobile tests all passed there. (iii) Raw **run 1**'s count is unknowable (tail crop; the last two visible blocks are `coordinator-stop-cascade`, also among run 2's five, and `session-view-filters`, which is not). (iv) The two full-glob records agree exactly on totals — 4,807 registered / 33 skipped, and §1.4's two-lane npm run (4,670 + 37 = 4,707) equals 4,807 − 25 − 74 − 1 — while disagreeing on *which* tests fail (3 vs 5). Hypothesis, **labelled**: load-dependent flakes, consistent with both solo green re-runs (heartbeat 5/5, mobile 1/1). Exact attribution for run 1 stays open.

---

## Part 2 — docs/reference cross-check (doc file:line vs source file:line)

Method: every `src/…` path cited in `docs/reference/*.md` was existence-checked
(108 unique paths; all resolve — the single `MISS src/core/plugins/agent-` line
was a grep truncation artifact, not a doc claim); then each numeric/default
claim was read in source. `configuration.md:67` (S1) deliberately skipped.

### D1 — Driver fallback documented as `aeordb`; source fallback is `sqlite` (HIGH)

- **Doc:** `docs/reference/database-drivers.md:10` — "If no driver is
  configured, the current source fallback is still `aeordb` for
  compatibility." Also `:52` — "3. source compatibility fallback → `aeordb`."
  and `docs/reference/configuration.md:47` — "The source fallback for an unset
  driver remains AeorDB for compatibility."
- **Source:** `src/core/database/database-driver-selection.mjs:12` —
  `resolveConfiguredDriverID(config, fallback = 'sqlite')`, with the comment at
  `:9-11`: "The fallback is `sqlite` (self-contained file): AeorDB is retired by
  owner ruling, so a config-less boot must never target :6830."
  `resolveDatabaseDriver` also defaults `defaultDriverID = 'sqlite'` (`:41`).
  The server passes it explicitly: `src/server/create-server.mjs:124` —
  `await resolveConfiguredDriverID(config, 'sqlite')`.
- **Verdict:** the **documentation is wrong in three places**. Source was
  changed to the retired-backend-aware `sqlite` default (owner ruling, also
  cited in `database-drivers.md:100` prose about SQLite and in
  `properties.md` "retired on this host by owner ruling") and the two fallback
  claims were never updated. Fix: change all three lines to `sqlite`.
- **Severity:** high — a reader troubleshooting a config-less boot is sent to
  the retired `:6830` backend.
- Probe: `grep -n fallback docs/reference/{configuration,database-drivers}.md`
  → the three lines above; `grep -n "fallback = 'sqlite'"
  src/core/database/database-driver-selection.mjs` → `:12`.

### D2 — "The core registers 63 tools" is stale; 69 are registered (MEDIUM)

- **Doc:** `docs/reference/tools.md:65` — "The core registers 63 tools." and
  `:118` — "…not entries in the 63-class built-in registry above."
- **Source:** `src/core/tools/register-built-in-tools.mjs:89-158` —
  `BUILT_IN_TOOLS` contains **68** entries (measured: importing the module and
  printing `BUILT_IN_TOOLS.length` → `68`), plus `transcribe` registered
  separately by `registerTranscribeTools`
  (`src/core/transcribe/transcribe-tools.mjs:93-94`), for **69** registered
  built-ins.
- **Verdict:** **documentation is wrong** (two occurrences of the number).
- **Severity:** medium — count drift also masks the inventory gap in D3.

### D3 — Built-in inventory and loop-control list each omit registered tools (MEDIUM)

- **Doc:** `docs/reference/tools.md` "Built-in inventory" (`:63-113`) lists
  tool names under headings; the agent-loop section (`:118`) lists
  `end-turn, continue-turn, progress, route, stop, help, set-character`.
- **Source vs doc diff (measured by importing `BUILT_IN_TOOLS` and testing each
  name for containment in the doc text):** five registered built-ins never
  appear anywhere in `tools.md` —
  **`script-from-plan`, `question-escalate`, `schedule_recurring`,
  `schedule_list`, `schedule_cancel`** (all five are entries of
  `BUILT_IN_TOOLS`, `register-built-in-tools.mjs:117,139,156-158`).
  Separately, `script-set` and `script-get` exist as model-facing loop controls
  in `src/core/plugins/agent-loop-tools.mjs` (grep hits at their name literals)
  but are absent from the `:118` loop-control list.
- **Verdict:** **documentation is incomplete**; source is authoritative ("The
  registration list is authoritative" — the doc says so itself at `:65`).
- **Severity:** medium — `question-escalate` and the schedule tools are
  coordinator/worker-facing capabilities a reader cannot discover from the doc.

### CLEARED — claims verified correct (record so nobody re-hunts them)

- **C1** `configuration.md` server/workspace table (`:26-31`): `/kikx/host`
  default `127.0.0.1` and `/kikx/port` `3000` → `src/server/index.mjs:54-55`
  ✓; `/kikx/cwd` "service user's home directory" →
  `create-server.mjs:148` (`os.homedir()`) ✓; `/aeor/web/components/dir`
  "development checkout path compiled into server bootstrap" →
  `config-paths.mjs:29` + `create-server.mjs:108` ✓.
- **C2** compaction/context defaults: window 128000, agent-context 128000,
  reserve 8000, trigger 0.3, hard 1.0 → `create-server.mjs:127-132` ✓ (the
  separate S1 defect about the 22,040 crossover prose is out of scope here).
- **C3** auth/mail defaults: mailer mode `log` (`:136`), from
  `Kikx <no-reply@localhost>` (`:139`), access TTL 3600, refresh 2592000,
  magic-link 900 → `create-server.mjs:140-142` ✓; all config paths/env names
  in the four tables match `config-paths.mjs:8-69` ✓.
- **C4** memory-monitoring defaults: enabled false, interval 30 s, samples
  120, growth threshold 64 MB ("zero disables"), window 20 →
  `create-server.mjs:159-164` + `memory-sampler.mjs:14-16` ✓.
- **C5** `tools.md:57` "same 2.5s `ShellTool` wait" →
  `src/core/tools/process-manager-constants.mjs:10`
  `DEFAULT_EXEC_GRACE_MS = 2500` ✓ (the doc's own claim that it applies to all
  non-`managesOwnAsync` tools matches `tool-background.mjs:4`).
- **C6** `plugins.md` permission "ten-second deadline" →
  `plugin-interface.mjs:5` `PERMISSION_TIMEOUT_MS = 10000` ✓.
- **C7** `plugins.md` signature "required by default, fail-closed" →
  `plugin-loader.mjs:102-103` `signatureMode = 'required'` ✓; `:237` updates
  batch "capped at 25" → `plugin-routes.mjs:236-237` ✓.
- **C8** `storage.md` "`aeordb` alias … older stores still refer to that name"
  → `create-server.mjs:354,362` (`context.set('aeordb', …)`) ✓.
- **C9** `database-drivers.md` capability matrix, driver-selection order
  (canonical → alias, `database-driver-selection.mjs:12-18`), and the
  "unknown driver fails startup with `database_driver_unknown`" claim
  (`:51-53`) ✓.
- **C10** every `src/…` path cited across all ten reference files resolves on
  disk (existence sweep, stamped `2026-12-27T13:48:06-07:00`).

### Not verified / out of scope

- `http-api.md` full route table was NOT exhaustively diffed against router
  registrations: an automated normalization probe produced ambiguous output
  (parameterized paths normalize differently on both sides) and was discarded
  rather than reported. Route-by-route verification remains open.
- Playwright/Stagehand/Puppeteer lanes and the `--all` lanes were not run
  (browser/cloud cost; `npm test` runs unit + playwright only).
- S1's 22,040 crossover: covered by the server audit + errata, not repeated.

---

## Index rows (one per confirmed finding)

| ID | Title | file:line | Severity | Report section | Fix direction |
| --- | --- | --- | --- | --- | --- |
| D1 | Driver fallback documented as `aeordb`, source defaults `sqlite` (3 doc lines) | docs/reference/database-drivers.md:10,52; configuration.md:47 vs database-driver-selection.mjs:12 | high | Part 2 D1 | Update all three doc lines to `sqlite` |
| D2 | "63 tools" stale — 69 registered (68 + transcribe) | docs/reference/tools.md:65,118 vs register-built-in-tools.mjs:89-158 | medium | Part 2 D2 | Recount from `BUILT_IN_TOOLS.length + 1` or generate the number |
| D3 | Built-in inventory omits 5 registered tools; loop list omits script-set/get | docs/reference/tools.md:63-118 vs register-built-in-tools.mjs:117,139,156-158 | medium | Part 2 D3 | Add the missing names to the inventory/headings |
| D4 | Documentation gate red until new reports are indexed and banner-stamped | spec/architecture/documentation-spec.mjs:46,79 | medium (blocks green `npm test`) | Part 1.3 item 1 | Index new docs in docs/README.md + add authority banner lines |

## Method

- Tree stamped with `date -Is` + `git rev-parse --short HEAD` before any claim;
  probes in `/tmp` only; no source/spec writes; no git write commands.
- Suite: per-directory sweep with 240 s bounds (`/tmp/mimo-suite-*.log`), then
  the canonical `npm test` (`/tmp/mimo-npm-test.log`).
- Doc claims: `grep` + `read-file` of each cited doc line and its source
  counterpart; tool count measured by importing the real module in Node.
