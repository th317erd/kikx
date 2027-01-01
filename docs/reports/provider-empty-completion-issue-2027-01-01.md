---
title: "ISSUE: Provider empty completion — \"Agent provider finished without producing a response\" (break-after-phantom emits no terminal)"
status: current
doc_type: issue
date: 2027-01-01
severity: high
component: "src/core/agents (agent-interface.mjs loop, provider-retry.mjs ladder, agent-route-frame-plugin.mjs detector) + plugin kikx-plugin-ollama (ollama-agent BeginTyping opener)"
env: "2027-01-01T14:25:20-07:00 · HEAD 4b8fb88af8f1316042a9fdcbcfbb652c24ae3c39 (re-measured by author) · kikx-plugin-ollama HEAD 3b1f3cfc68e7d7c01bf38ad1983ed1d3ef757d12 · staged 0"
---

**Current documentation — Kikx v3 (unreleased).** Status: current — issues-style tracking write-up authored 2027-01-01; fixes #1–#3 are PROPOSED, NOT APPLIED (config frozen, no git).

# ISSUE — Provider empty completion: "Agent provider finished without producing a response"

Source of record: `docs/reports/provider-empty-completion-2027-01-01.md` (commit `692feb9f`, accepted). This file is the distinct issues-style write-up requested by Zav (session `11df1020`) for filing/tracking — it transforms, and does not re-investigate, that report.

## 1. Symptom

Verbatim error: **"Agent provider finished without producing a response"** — the provider run ends with no model output at all; the turn terminates with a visible error instead of an answer.

- **Scale (Zav's first-party measurements, quoted):** 7 occurrences in one fix round on plugin `ollama-agent`, model `mimo`; agents Warden (`2bd59246-…`) + Zav (`763ec2c8-…`). Each cost exactly one wake, recovered by one re-dispatch (`skippedWake: []`), zero work lost. Config verified intact at each occurrence. Named risk: a failure landing mid-run of a long verification battery.
- **Distinct, already-handled class:** 6 same-day Ollama stalls (5× 600000ms + 1× 300000ms, journal `retry 2/5` each) are *timeouts* — thrown, classified retryable (`8a3d812`), absorbed by the ladder. The empty completion is a **normal return**, not a throw — different class, not absorbed (measured: proc-ea13bef95c130b68).

## 2. Mechanism (file:line, measured)

1. **Detector:** `agent-route-frame-plugin.mjs:500-514` — after the provider `for await` (:436-477) ends, if the pre-created response placeholder is still hidden `streaming`/`pending` (`hasDanglingResponsePlaceholder` :260-271), core raises the verbatim error at `:501` and marks `doneStatus='error'`. This sits **after the retry boundary** — it can only fail a turn, never retry one.
2. **Terminal hole:** `agent-interface.mjs` `executeAskStep:356` sets `yieldedOutput = true` for **phantom** outputs too (Ollama's `BeginTyping` opener, plugin `index.mjs:257-268`, fires on every ask step with `responseFrameID`). A `stop`-emitted `LoopControl{action:'break'}` sets only `state.break` (`agent-loop-tools.mjs:186-188`; `agent-loop-state.mjs:189-192`) and is never yielded (`:327-331`). The break terminal guard `if (!yieldedOutput && state.break)` (`:364-369`) therefore never fires once any phantom was seen; `runAgentLoop` falls off the end (`:159` → not `:184`/`:192`/`:200`) **with no `Done`**. The route saw only phantoms → placeholder dangles → detector fires.
3. **Why retry structurally cannot absorb it:** `provider-retry.mjs` retries only inside `catch` (`:101-115`); a normal return (`:97-100`) produces no error object, so `isRetryable` is never consulted. The retry layer already excludes phantoms from "output" (`isSubstantiveProviderOutput` :31-49); `executeAskStep`'s `yieldedOutput` does not apply the same rule — **that disagreement is the bug**.

## 3. Reproduction + controls (measured)

`/tmp/mimo-empty-completion/repro.mjs` (proc-803b18ecd044f795), imports the checkout's `agent-interface.mjs`:

- **BUG — phantom-then-break:** `outputs=[AgentThinking(phantom), LoopControl break]` → no `Done`, no visible message → `ROUTE_DANGLING=true` (the detector's precondition).
- **CTRL-A — break with no prior output:** guard fires → `Done {status:'break'}` → `DANGLING=false`. (Existing behavior works when no phantom preceded the break.)
- **CTRL-B — visible AgentMessage then break:** loop finalizes → `DANGLING=false`.
- Route-level: `node --test --test-name-pattern "dangling|empty provider" spec/core/agents/agent-route-frame-plugin-spec.mjs` → **3/3 pass** (proc-2ad4a3ac22c3422c) — existing tests cover silent / mid-stream-failure / empty-500, **not** phantom-then-break.
- **Not reproduced live:** forcing a real routed Warden `mimo` turn read-only was not attempted (rails: config frozen). Frame-level attribution of which trigger each of the 7 occurrences took is pending (background session-search) — labeled unverified.

## 4. Blast radius

- **Failure mode:** every routed agent turn whose ask step yields only phantom previews and then a scripted `stop` (or unrecognized loop-control) fails with a visible error turn; recovery today is **manual re-dispatch (7/7 so far)** — a lost wake per occurrence, no work loss yet by luck of timing.
- **Class reach:** not agent-specific (hit both a worker and a coordinator), not model-specific in code path — any provider that opens with a phantom (ollama-agent does unconditionally when `responseFrameID` is set) is exposed; the loop/retry/detector code is shared Kikx core, so a fix touches all agents at once.
- **Non-blast:** timeouts, wake routing, and Ollama itself are cleared — timeouts retry automatically (journal), every failed wake was re-delivered (`skippedWake: []`), and the error originates in core post-loop, not server-side.
- **Fix-application constraint:** the agent loop is in-process — applying fix #1 or #2 requires a dev-server restart (kikx/kikx2 clone), which kills in-flight streaming turns. Owner decision.

## 5. Ranked fixes (PROPOSED — NOT APPLIED; config frozen)

1. **Smallest — make `yieldedOutput` substantive-aware** (`agent-interface.mjs:356`, guard `:364`): don't count `output.phantom === true`, reusing the rule already defined at `provider-retry.mjs:31-49`. Phantom-then-`stop` then emits `Done 'break'` → cleanup-finalized, no error. Controls A/B unchanged. Blast radius: agent loop only.
2. **Medium — teach the ladder about empty returns** (`provider-retry.mjs:97-100`): on normal return with `substantiveOutput === false`, throw a `retryable: true` `EMPTY_COMPLETION` error into the existing 5-attempt ladder `[1000,2000,3000,4000]` (`:9`, wired `agent-route-frame-plugin.mjs:430-436`, override `providerServices.providerRetryDelaysMs`) — would absorb the 7/7 manual re-dispatches automatically. **Coordinate with #1** (after #1, break turns emit a terminal first, so #2 then only sees genuinely empty streams; without #1 it would retry legitimate breaks 5×). Blast radius: retry semantics.
3. **Largest — detector as recovery** (`agent-route-frame-plugin.mjs:500-514`): instead of an error turn, schedule the continuation/re-wake operators now perform by hand. Blast radius: turn lifecycle/UX. Owner decision — matches the live manual mitigation.

Fixes **not applied** anywhere: no config/model/restart/git change was made in this investigation.

## 6. Spec gap (measured)

- **Pinned (adjacent, not this branch):** `agent-route-frame-plugin-spec.mjs:2370` (mid-stream failure), `:2398` (silent turn), `:2426` (empty 500 → retried); `agent-interface-spec.mjs:1137` pins `StopAgent` break **without** prior output (control A).
- **Unhandled:** (1) break after phantom-only output — `phantom` in `agent-interface-spec.mjs` appears only before `end-turn`/finalize (:123-124), never before `stop`; (2) no test asserts retry on a *normal-return* empty completion (only thrown 500); (3) `grep yieldedOutput spec/` = **0 hits**.
- Required tests when a fix lands: phantom-then-break → `Done 'break'` (or retry), plus a normal-return-empty retry assertion.

## 7. Limits (labeled)

- The 7-occurrence count, per-occurrence recovery, and config-intact facts are **Zav's measurements, quoted** — not re-derived here; frame-level trigger attribution per occurrence is pending.
- Reproduction is loop-level (measured) + route-spec-level (measured); no live routed full-turn repro (read-only, config frozen).
- Mechanism citations re-read first-party at report time (HEAD `3867548c`); this write-up's env stamp is HEAD `4b8fb88a` — file:line anchors not re-derived line-by-line at the new HEAD (kanban-only movement between the two).
