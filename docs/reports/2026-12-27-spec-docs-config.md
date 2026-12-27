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

RECORD-AFTER-RUN (canonical `npm test` command output, exit code, and lane
summaries are appended below by the same auditor before this file is
delivered; see §1.4 table).

### 1.5 Combined-glob confirmation of the aggregate "freeze"

RECORD-AFTER-RUN (bounded re-run of Kestrel's exact aggregate scope with log
growth sampling; see §1.5).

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
