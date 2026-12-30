# Debug findings index — 2026-12-27

> **Current documentation — Kikx v3 (unreleased).** Consolidated, de-duplicated index of every
> defect confirmed during the 2026-12-27 docs-only audit. Written for a **separate implementing
> agent** that must be able to act on each row without re-deriving the audit. No source or spec
> file was modified to produce this index.
>
> **Measured identity:** HEAD `9bb03965`. Line numbers drift — re-check every `file:line` at your
> own HEAD before editing. Where a report and its errata disagree, **the errata wins** and the
> row below uses it.

---

## How to read this index

- **ID** is namespaced by source report so IDs never collide: `S*` server-core, `T*` agent-loop
  state, `D*` docs/spec consistency, `R*` role/script separation, `C*` client/UI lane.
- **Severity** is the source report's, with one adjustment recorded here: `S1` carries the
  **errata's corrected numbers**, not the original report's.
- **Status** is `confirmed` (reproduced by an executable check or a read of the cited code),
  `cleared` (investigated and refuted — **do not re-hunt**), or `open`.
- Rows marked `cleared` are kept deliberately. They cost the implementing agent one line to skip
  and would cost it hours to rediscover.

---

## 1. Server-core audit

Sources: [`reports/2026-12-27-server-core-audit.md`](./reports/2026-12-27-server-core-audit.md)
and [`reports/2026-12-27-server-core-audit-errata.md`](./reports/2026-12-27-server-core-audit-errata.md)
— **read the errata before acting on S1.**

| ID | Title | file:line | Severity | Status | Fix direction |
|---|---|---|---|---|---|
| S1 | Compaction crossover documented **≥1,458 tokens too low** (doc says 22,040; real crossover 23,498 at 1-token history rising to 23,832 at 120 tokens) | `docs/reference/configuration.md:67` vs `src/core/compaction/frame-context-builder.mjs:66-67` | **high** | fixed (`418792c5`; spec `spec/core/compaction/trigger-crossover-spec.mjs`) | Correct the doc to the measured range, or state the formula rather than a constant. Do **not** use the original report's 23,431 / 26,261 — those are the *fixed-only* idealisation. |
| S2 | `readBoundedJsonBody` collapses empty / malformed / oversized / stream-error into one `null`; 4 call sites then answer "missing field" | `src/server/routes/bounded-json-body.mjs:8-18` | medium | fixed (`d8ad0ebd`; spec `spec/server/bounded-json-body-spec.mjs`) | Return a discriminated reason so callers can answer correctly. No spec covers this module — add one. |
| S3 | Two servers on this checkout serve **different, older commits**; neither serves current HEAD | `:3001` PID 302056 (`51b610c6`), `:3002` PID 273784 (`59361b3f+dirty`) | **high** (verification integrity) | confirmed | Restart against the intended commit before trusting any live observation. Until then no live behaviour is evidence about HEAD. |
| S4 | `server.pid` names a long-dead PID; nothing reads it | `./server.pid` | low | fixed (stale ignored artifact deleted; zero readers verified; no commit — `.gitignore:27`) | Delete it, or make the file authoritative and consumed. Gitignored (`.gitignore:27`), zero readers. |
| S5 | A startup failure is logged as `uncaughtException`, with no stage/boot/listen wording | `src/server/index.mjs:28-36,67` | low | fixed (`a4684622`; spec `spec/server/startup-failure-spec.mjs`) | Wrap startup stages so the error names the stage that failed. |
| S6 | `plugin-registry.mjs` sits **exactly** on the documented 800-line hard cap | `src/core/plugins/plugin-registry.mjs` | medium | fixed (`ecc8cd2b`; ownership ledger extracted, registry now 737 lines) | Refactor before the next edit; a one-line change breaches AGENTS.md. |
| S7 | **CLEARED** — request-body errors *do* reach the client | `src/server/http-helpers.mjs:9-31`, `src/server/create-server.mjs:747-765` | — | **cleared** | Nothing to fix. The router has no `try/catch` by design and is wrapped. |
| S8 | Plan correction — the lane brief named `src/core/agents/agent-loop-state.mjs`, which does not exist; the live file is `src/core/plugins/agent-loop-state.mjs` | see `T*` rows | — | closed by T-lane | Nothing to fix; the S8 question is answered by the agent-loop-state report. |
| S9 | A backgrounded tool's completion wake is **dropped with zero log lines** when agent or session identity is missing — the agent is never told the tool finished | `src/core/tools/tool-background.mjs:88-89` | medium | fixed (`16578e01`; spec `spec/core/tools/tool-background-timeout-spec.mjs`) | Log the drop, and/or fail the call. The result frame is written first, so data survives; the agent is simply never woken. `tool-background-timeout-spec.mjs` (5 tests) does not cover wake suppression. |
| S10 | **CLEARED** — the detached completion in the timeout branch is *not* an unhandled rejection | `src/core/tools/tool-execution-service.mjs:171-176` | — | **cleared** | Nothing to fix. Both handlers are supplied (`:172`, `:203`). |

**Row count: 10** — 1 open (S3), 6 fixed, 2 cleared, 1 closed.

---

## 2. Agent-loop state audit

Source: [`reports/2026-12-27-agent-loop-state-audit.md`](./reports/2026-12-27-agent-loop-state-audit.md)

| ID | Title | file:line | Severity | Status | Fix direction |
|---|---|---|---|---|---|
| T1 | A **permitted scripted end-turn** (`reason: blocked` / `error`) queues `endTurnNotice` but never dispatches it, because dispatch sits inside the `finalFrame` branch — the coordinator is never told | `src/core/plugins/agent-loop-tools.mjs:142-155`; dispatch at `src/core/plugins/agent-interface.mjs:221-227` | medium (high impact) | fixed (`0a35a401`; specs `spec/core/agent-interface-spec.mjs`) | Dispatch the notice on the permitted-exit path too, or move it out of the `finalFrame` guard. Zero spec coverage: `grep -c endTurnNotice spec/core/agent-interface-spec.mjs` = 0. |
| T2 | Script `finalize` hardcodes `type: 'AgentMessage'` — a third site the `f90789d9` fix missed; the other two derive it via `finalizeFrameType()` | `src/core/plugins/agent-interface.mjs:169-176` vs `src/core/plugins/agent-loop-state.mjs:141-143` | medium | fixed (`4b417fce`; spec `spec/core/agent-interface-spec.mjs`) | Route the script-finalize path through `finalizeFrameType()`. Note `spec/core/agent-interface-spec.mjs:1273-1285` currently **encodes the hardcode**, so the fix must update that assertion. No shipped provider overrides `createAgentLoopScript`, so this is latent, not live. |
| T3 | The `!state.yieldedAgentMessage` guard is **inert**: its only writer is on the phantom-`AgentMessage` branch, and a non-phantom one is intercepted earlier | `src/core/plugins/agent-interface.mjs:221,336-341,345` | low (latent) | fixed (`4535a633`; guard + dead state removed, spec `spec/core/agent-interface-spec.mjs`) | Delete the guard or make the flag reachable; today it defends nothing. |
| T4 | `isInternalStreamingOutput` is exported, imported, and never called — dead since `0976ffe8` removed its only call site | `src/core/plugins/agent-loop-state.mjs:289`; import at `src/core/plugins/agent-interface.mjs:28` | low | fixed (`78817105`; export + import deleted) | Delete the export and the import. |
| T5 | **CLEARED** — the provider wait heartbeat cannot suppress an end-turn report; it emits `AgentThinking`, never `AgentMessage` | `src/core/plugins/provider-wait-heartbeat.mjs:39-47` | — | **cleared** | Nothing to fix. |
| T6 | **CLEARED** — end-turn followed by a provider `AgentMessage` correctly keeps `EndTurnToolFrame` | `src/core/plugins/agent-loop-state.mjs:218-235` | — | **cleared** | Nothing to fix. |
| T7 | **CLEARED** — a silent provider stream leaves no dangling placeholder; the route finalizes it as a visible error with a coordinator notification | `src/core/plugins/agent-route-frame-plugin.mjs:487-500` | — | **cleared** | Nothing to fix. |

**Row count: 7** — 0 open, 4 fixed, 3 cleared.

---

## 3. Docs / spec consistency

Source: [`reports/2026-12-27-spec-docs-config.md`](./reports/2026-12-27-spec-docs-config.md)

| ID | Title | file:line | Severity | Status | Fix direction |
|---|---|---|---|---|---|
| D1 | Driver fallback documented as `aeordb`; source defaults to `sqlite` (three doc lines) | `docs/reference/database-drivers.md:10,52`; `docs/reference/configuration.md:47` vs `src/core/.../database-driver-selection.mjs:12` | high | fixed (`771ac4c8`; spec `spec/architecture/documentation-spec.mjs`) | Update all three doc lines to `sqlite`. |
| D2 | "The core registers 63 tools" is stale — 69 are registered (68 + `transcribe`) | `docs/reference/tools.md:65,118` vs `src/core/tools/register-built-in-tools.mjs:89-158` | medium | fixed (`cbfc1188`; spec `spec/architecture/documentation-spec.mjs`) | Derive the number (`BUILT_IN_TOOLS.length + 1`) instead of hardcoding it, or generate the list. |
| D3 | Built-in inventory omits 5 registered tools; the loop-control list omits `script-set` / `script-get` | `docs/reference/tools.md:63-118` vs `src/core/tools/register-built-in-tools.mjs:117,139,156-158` | medium | fixed (`cbfc1188`; six missing incl. `transcribe`, spec `spec/architecture/documentation-spec.mjs`) | Add the missing names, or generate the inventory from the registration table. |
| D4 | The documentation gate is red until new reports are indexed in `docs/README.md` and banner-stamped | `spec/architecture/documentation-spec.mjs:46,55,79,88` | medium (blocks green `npm test`) | fixed (`0d218304`; docs gate 8/8 pass on verification) | Add one index line per new report to `docs/README.md`; ensure every new doc's first 24 lines contain an authority word (`current`/`active`/`completed`/`superseded`/`historical`/`canonical`). |
| D5 | Three timezone docs give three different answers: the new handoff (pre-ruling, as at 579143c9) said "no option was chosen", while two earlier docs call the 2026-12-26 decision owner-agreed and one is labelled "ready for implementation" — and none of the three is implemented | `docs/plans/timezone-handoff.md:2,133-137` (citations as at `579143c9`; the 2026-12-29 ruling rewrote :2 and moved §3 — current §3 at 133-137) vs `docs/plans/timezone-for-bots.md:40-54,117` and `docs/timezone-for-bots-handoff.md:34-47`; absence at HEAD: `src/core/scheduling/recurring-rule.mjs:27` (`DEFAULT_TIMEZONE='UTC'`), zero `timezone` keys in `src/core/config/`, zero `core/user/timezone` in `src/`/`spec/` | high (an implementer can follow any of three plans) | confirmed; owner ruling 2026-12-29 (two-tier selector) — docs reconciled, implementation pending | Add a "Relationship to prior docs / decides vs proposes" section naming which doc is canonical and marking the others `superseded`; or have the owner pick one. Do not implement until the choice is explicit. Owner decision recorded 2026-12-29 — see the three docs' Owner decision sections. |

**Row count: 5** — 4 fixed; 1 open (D5, owner ruling recorded 2026-12-29, implementation pending).

---

## 4. Role / Agentic-script separation

Source: [`reports/2026-12-27-role-script-separation.md`](./reports/2026-12-27-role-script-separation.md)

Owner-level design request. These findings are about the `isCoordinator` flag being the wrong
abstraction, not about one missing check.

| ID | Title | file:line | Severity | Status | Fix direction |
|---|---|---|---|---|---|
| R1 | Role state is split across three stores (flag, script+origin, rank tag) with nothing enforcing lockstep | `src/core/agents/agent-manager.mjs:204-221`; `src/core/agents/coordinator-scope.mjs:128-140` | high | confirmed | One role row per (agent, session); delete the redundant copies. |
| R2 | The flag selects a script *template at write time*; role identity is literal text equality | `src/core/scripts/script-registry.mjs:41-47`; `src/core/agents/agent-script-defaults.mjs:22-34` | high | confirmed | Bind the script by role reference instead of copying template text. |
| R3 | A single-call flag toggle leaves flag and script disagreeing in **2 of 4** reachable states | `src/core/agents/agent-manager.mjs:204-221` | high | confirmed (probe) | Make role + script one atomic write. |
| R4 | There is **no per-session role** and no schema for one; "Session Coordinator" is not storable | `src/core/plugins/agent-interface.mjs:252-261`; `src/core/agents/coordinator-scope.mjs:200-215` | high | confirmed (`grep` returns zero) | Per-session role assignment with default inheritance and explicit override. |
| R5 | Three inconsistent coordinator predicates; the prompt/tool path keeps the agent-flag fallback, so a second coordinator still gets coordinator instructions | `src/core/plugins/agent-interface.mjs:256-261`; `src/core/plugins/agent-brief-template.mjs:229`; `src/core/plugins/agent-loop-tools.mjs:206,240-244,249-253` | high | confirmed | Resolve the role once per session; remove the profile fallback. |
| R6 | **Any worker can self-promote** to coordinator in one `agent-update` call (`assertAgentMutation` self short-circuit), then mutate its own coordinator | `src/core/tools/agent-tools.mjs:48-50,318-319`; `src/core/agents/mutation-authority.mjs:29-30` | high | fixed (`a22fc59a`; self-elevation 403 gate, spec `spec/core/agents/agent-coordinator-flag-spec.mjs`; broader role model R1-R5/R7-R11 separate) | Gate self role-binding on an assignable-role set, not a bare flag write. |
| R7 | The origin-swap policy is implemented twice (server + client) and the client copy cannot validate IR | `src/client/state/agent-script-form-state.mjs:53-75`; `src/core/agents/agent-script-defaults.mjs:55` | medium | confirmed | One server-side resolver; the client sends intent only. |
| R8 | Boot migration force-sets the flag through the same conditional swap, so startup can manufacture the R3 contradiction | `src/server/boot-repair.mjs:138-150` | medium | confirmed | Route the migration through the same atomic role write. |
| R9 | `docs/reference/` never mentions the flag; there is no agents reference doc at all | `docs/reference/agent-behavior.md:125` (the only prose hit) | medium | confirmed (`grep` = 0 flag hits) | Document the role model once it exists. |
| R10 | 52 spec files pin the flag→script coupling; this is a **contract change**, not a bug fix | `spec/core/agents/agent-default-scripts-spec.mjs:42-63`; `spec/client/agent-script-form-state-spec.mjs:85-127` | medium | confirmed | Migrate the pinned assertions together with the role model. |
| R11 | Coordinator precedence depends on `leadership_score`, a freely-settable generic tag that demotion does not clear | `src/core/agents/coordinator-scope.mjs:128-140` | low | confirmed | Move rank into the role binding. |

**Row count: 11** — 10 open; 1 fixed (R6, with a measured negative control).

---

## 5. Client / UI lane

Source: [`reports/client-lane-2026-12-27.md`](./reports/client-lane-2026-12-27.md)

| ID | Title | file:line | Severity | Status | Fix direction |
|---|---|---|---|---|---|
| C1 | A document-level `visibilitychange` listener is registered once per module instance and has **no teardown path** | `src/client/state/system-settings-plugins.mjs:222` (self-healing guard `:216-218`) | low | fixed (`565c72d4`; specs `spec/client/system-settings-plugins-spec.mjs`, `spec/client/client-lifecycle-spec.mjs`) | Keep the handler and remove it on teardown, or register through the existing `AbortController`/binding cleanup. Impact is a permanent listener without teardown, **not** unbounded accumulation. |
| C2 | **Client boot awaits an unbounded `fetch` before the custom element is defined**, and the whole JSON layer has no timeout — a slow inventory response stalls first paint | `src/client/app.mjs:13` (await) and `:31` (import); `src/client/components/kikx-json-api.mjs:12-17`; `<kikx-app>` already in markup at `src/client/index.html:32` | medium | fixed (`a0f5acbc`; boot 4s timeout + dedupe, requestJSON 15s default, spec `spec/client/client-boot-performance-spec.mjs`) | Give every request a default `AbortSignal.timeout`; define the element before the enrichment read; de-duplicate the two reads of `/api/v1/client-components`. **This is the only finding in the audit that names a first-paint cost — treat it as the entry point for the performance investigation.** |
| C3 | Hardcoded absolute AEOR vendor fallback is a **portability risk**; no `AGENTS.md` rule is violated | `src/server/create-server.mjs:108` (used `:121`); mapping at `src/server/static-files.mjs:153-155` | low | fixed (`ca885f84`; checkout-relative resolver, `.env.example` key, spec `spec/server/aeor-components-root-spec.mjs`) | Resolve the vendor root relative to the checkout (or a `vendor/` dir); document the key in `.env.example`. `AGENTS.md:55-58` governs registration symlinks, **not** source constants — do not cite it here. |
| C4 | `node --test spec/client/*.mjs` **freezes** at 1,522 pass / 0 fail with no summary line; `update-action-spec.mjs` passes all 5 tests but never settles its file promise | `spec/client/update-action-spec.mjs` (a timer is armed at `src/client/components/kikx-composer.mjs:297`) | medium | fixed (`b7327d1c`; file-scope after hook clears timers) | Clear the deadline timer at file scope or move it to an after-hook. A test runner whose aggregate never prints a summary must be treated as failure, not success. Note `SIGTERM` alone does not kill the hung run; only `SIGKILL` does. |
| C5 | A spike spec rewrites a **tracked** file, so running the suite dirties the working tree | `spec/ui/spike/canvas-cards/spike-benchmark-puppeteer.mjs:109-113` (writes `spike-results.json`) | low | fixed (`e62f260c`; writes temp/override path, spec `spec/scripts/spike-writer-path-spec.mjs`) | Write the artifact to a temp or gitignored path, or untrack it. |

**Row count: 5** — 0 open; 5 fixed. Two carry a measured negative control (C4 twice, plus C1's zero-count grep).

**Also recorded in that report and deliberately kept as a table there, not as rows here:** seven AEOR
framework rules that are **NOT** violated (event-name casing, `.attr(`, `textContent` misuse,
conditional-builder children, nested `ReactiveState` push, binding/listener disposal, popup
document add/remove pairs, draft state living outside the node, scroll-logger idempotence, inline
styles, `<img>` alt text, `:focus-visible`, `prefers-reduced-motion`). **Do not re-hunt these.**

## Findings to fix first

Ordered by "wrong behaviour a user can hit", not by severity label:

1. **R6** — a worker can mint coordinator authority on itself. Measured, with negative control.
2. **S1** — the compaction trigger is documented ~1,500 tokens late; anyone tuning a model
   window works from a wrong constant. *(use the errata numbers)*
3. **T1** — a scripted agent that legitimately blocks or errors never tells its coordinator.
4. **D4** — the documentation gate is red, so `npm test` is red for reasons unrelated to code.
5. **S9** — a backgrounded tool can finish and never wake its agent, silently.

Everything else is hygiene, latent, or a design change that needs the owner's ruling first.

---

## Provenance

- **Built at** HEAD `9bb03965`, with `date -Is` and `git status --porcelain` measured in the same
  session as the row tallies (exact stamp recorded in the worker's todo proof).
- **Every report link was verified with `test -e`** before this file was written. All five
  report links resolve at this revision.
- **Row tallies are counted from each report's own index/summary table**, not from prose:
  S = 10 (`S1`–`S10`, including cleared `S7`/`S10` and the `S8` plan correction);
  T = 7 (`T1`–`T7`, including cleared `T5`–`T7`);
  D = 4 (`D1`–`D4`); R = 11 (`R1`–`R11`); C = 5 (`C1`–`C5`). **Total 37 rows, 24 open findings,
  6 cleared, 1 plan correction, and the remainder closed-by-design.**
- **S1 numbers come from the errata, never the original report.** Documented 22,040; real
  crossover 23,498 (1-token history) → 23,832 (120-token history); gap ≥ 1,458.
- **No source, spec, or test file was modified** while producing these reports or this index.
  Every write was confined to `./docs/`.
- **`kikx-resource-performance-audit-20261227.md` is deliberately excluded from the row tables.** Its findings are environment/instance observations (PostgreSQL settings, index scan counters, cgroup RSS), not in-tree code defects, so they cannot carry a `file:line` + reproduce-at-HEAD status the way `S*`/`T*`/`D*`/`R*`/`C*` rows must. Six of its code-shaped findings were fixed by `a0f5acbc`; the rest are operational and are tracked in `MEMORY-2026-12-28.md`. Do not re-derive them here.
