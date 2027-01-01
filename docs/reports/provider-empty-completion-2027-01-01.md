---
title: "Provider empty completion: \"Agent provider finished without producing a response\" — break-after-phantom loop emits no terminal, so the dangling-placeholder detector fires outside the retry ladder"
status: current
doc_type: defect-writeup
date: 2027-01-01
severity: high
env: "2027-01-01T13:55:39-07:00 · HEAD 3867548cba282f9faf5f516d8160b8ff5923665b (== ls-remote origin main, re-measured by author) · kikx-plugin-ollama HEAD 3b1f3cfc68e7d7c01bf38ad1983ed1d3ef757d12 · staged 0"
---

**Current documentation — Kikx v3 (unreleased).** Status: current — root-cause write-up authored 2027-01-01; proposed fixes not yet applied.

# Provider empty completion — "Agent provider finished without producing a response"

## Observation

Verbatim failure class (cross-session hand-off from Zav, coordinator of session `11df1020-7814-4958-aa45-fe42a226a1ea`):

> "Agent provider finished without producing a response"

- **Scale (measured by the reporting coordinator, quoted here):** 7 occurrences in one work round on plugin `ollama-agent`, model `mimo`; affected agents Warden (`2bd59246-…`) and Zav (`763ec2c8-…`); every occurrence recovered by exactly one re-dispatch (receipt `skippedWake: []` each time), zero work lost. Config verified intact at each occurrence.
- **Journal corroboration (measured this session):** `journalctl --since today` shows 6 provider stalls today on `ollama-agent` — 5× `Ollama response exceeded the maximum duration of 600000ms` (00:06, 05:13, 07:43, 08:41, 11:25) + 1× `Ollama response timed out after 300000ms` (09:47) — each followed by `provider ollama-agent retry 2/5 in 1000ms`. Postgres logged a LIKE search for the error string against session `11df1020` at 13:07. (proc-ea13bef95c130b68)
- **Important separation:** the 6 timeouts are a *different, already-absorbed* class (they throw → retryable → retried, see §Retry policy). This report root-causes the empty-completion class: the provider run **ends normally with no terminal output**, the retry ladder never engages, and the post-loop detector raises the verbatim error.

## Diagnosis (measured file:line)

### Where the error is raised

`src/core/agents/agent-route-frame-plugin.mjs:500-514` — after the provider `for await` (:436-477) ends, if the pre-created response placeholder is still a hidden, undeleted `streaming`/`pending` AgentMessage (`hasDanglingResponsePlaceholder`, `:260-271`), core raises `new Error('Agent provider finished without producing a response')` (`:501`), finalizes the placeholder as a visible error, and marks `doneStatus = 'error'`. This is a **loop-fallthrough detector**, raised by Kikx *after* the provider finished — not by Ollama and not inside the retry boundary.

A turn avoids the detector only by: a `Done` whose status is cleanup-eligible (`forwarded`/`null-response`/`break`, `normalize.mjs:107-110`), a visible `AgentMessage` merge (`agent-route-frame-plugin-base.mjs:224-275`), or a blank-AgentMessage cleanup (`:234-238` via `shouldSuppressBlankAgentMessage`, `frame-content.mjs:84-91`).

### The terminal-less path (code-traced + repro-proven)

`AgentInterface.runAgentLoop` (`src/core/plugins/agent-interface.mjs:143-248`):

1. `executeAskStep` (`:287-373`) consumes provider outputs. Phantom outputs (`phantom === true` — Ollama's `BeginTyping`/thinking/delta previews, plugin `index.mjs:259-268` etc.) are **yielded and set `yieldedOutput = true`** (`:356`) — the flag does not distinguish phantom from substantive.
2. A `LoopControl` with `action: 'break'` (emitted by the `stop` tool, `agent-loop-tools.mjs:186-188`, registered at `:199`; or any unrecognized control, hard-stopped at `:336-339`) sets `state.break = true` and is `continue`d — never yielded (`:327-331`).
3. Back in `runAgentLoop`, the `break` terminal is only emitted by the guard `if (!yieldedOutput && state.break)` (`:364-369`) → `Done {status:'break'}`. **Because phantoms already set `yieldedOutput = true`, this guard does not fire.**
4. After `executeAskStep` returns, the script loop hits `if (state.break …) break` (`:159`); `state` is neither `nullResponse` (`:184`), `forwarded` (`:192`), nor `finalized` (`:200`) — `break` sets none of them (`agent-loop-state.mjs:189-192`) — so `runAgentLoop` **falls off the end without yielding any terminal**.
5. The route's `for await` saw only phantom thinking frames (merged as separate frames, placeholder untouched); `runProviderWithRetry` returned *normally* (`provider-retry.mjs:97-100`) — no throw, **no retry**; the detector at `:501` fires.

**Reproduction (measured, `/tmp/mimo-empty-completion/repro.mjs`, proc-803b18ecd044f795):**

```
[BUG-phantom-then-break]   outputs=[AgentThinking phantom]  hasDone=false visible=false => ROUTE_DANGLING=true
[CTRL-A-break-no-output]   outputs=[Done status=break]                            => ROUTE_DANGLING=false
[CTRL-B-visible-then-break]outputs=[AgentMessage complete, Done finalized]        => ROUTE_DANGLING=false
```

Negative controls prove causality: with **no** prior output the existing guard emits `Done 'break'` (control A); with a visible message first the loop finalizes (control B); only **phantom-then-break** ends terminal-less.

For `ollama-agent` specifically, `ask()` always opens with a `BeginTyping` phantom when `responseFrameID` is set (`plugin index.mjs:257-268`), so *any* scripted turn that reaches the `stop` control in that ask step carries `yieldedOutput = true` and takes this path. [code-traced]

### Why retry cannot absorb it

`src/core/agents/provider-retry.mjs`:

- Retry engages only in `catch` (`:101-115`): `canRetry = !substantiveOutput && … && isRetryable(error)`. A normal generator return (`:97-100`) exits the ladder immediately — **an empty-but-successful completion structurally cannot be retried** at this layer.
- `isSubstantiveProviderOutput` (`:31-49`) already excludes phantoms — the retry layer knows phantoms are not content, but `executeAskStep`'s `yieldedOutput` (`agent-interface.mjs:356`) does not apply the same rule. The two notions of "output" disagree; that disagreement is the bug.

## Retry / timeout policy (what exists, measured)

- Ladder: `DEFAULT_PROVIDER_RETRY_DELAYS_MS = [1000, 2000, 3000, 4000]` (`provider-retry.mjs:9`) → 5 attempts; wired at `agent-route-frame-plugin.mjs:430-436`, per-agent override `providerServices.providerRetryDelaysMs` (`:432`); heartbeat cadence `providerServices.providerWaitHeartbeatMs` (`:436`).
- Classification: `isRetryableProviderError` (`:51-75`) — `retryable:true` flag, 429/5xx status, network codes, `HTTP (429|5xx)` / transient-5xx message.
- **Timeouts are retryable and are absorbed:** plugin `index.mjs:1066-1071` marks timeout errors `retryable: true` (fix `8a3d812`, 2026-12-09, "make timeouts retryable and split idle from total budget"); journal shows `retry 2/5` firing for all 6 stalls today. Timeout knobs (config/env, `index.mjs:917-935`): idle `ollamaRequestTimeoutMs`/`requestTimeoutMs`/`KIKX_OLLAMA_REQUEST_TIMEOUT_MS` (default 300000), total `ollamaMaxRequestDurationMs`/`KIKX_OLLAMA_MAX_REQUEST_DURATION_MS` (default 600000).
- **Empty completion vs timeout at that layer:** timeout = *thrown* error → classified → retried. Empty completion = *normal return* → no error object exists → `isRetryable` never called. The detector that finally notices (`:501`) sits **after** the retry boundary, so it can only fail the turn, never retry it.

## Expected vs actual

- **Expected:** a provider run that ends without any visible content (only phantom previews, then a `stop`/break) either (a) emits `Done {status:'break'}` so the placeholder is cleanup-finalized as a quiet break, or (b) counts as an empty completion and enters the existing retry ladder.
- **Actual:** no terminal is emitted; the hidden streaming placeholder dangles; core raises "Agent provider finished without producing a response" as a visible error turn; recovery is manual re-dispatch (7/7 so far).

## Reproduction

1. `/tmp/mimo-empty-completion/repro.mjs` (read-only; imports the checkout's `agent-interface.mjs`): an `AgentInterface` whose `ask` yields one phantom `AgentThinking` then `{type:'LoopControl', action:'break'}` → collected outputs contain **no** `Done` and no visible `AgentMessage` (`ROUTE_DANGLING=true`); both controls above are `false`. Run: `node /tmp/mimo-empty-completion/repro.mjs`.
2. Route-level confirmation that the detector fires: `node --test --test-name-pattern "dangling|empty provider" spec/core/agents/agent-route-frame-plugin-spec.mjs` → 3/3 pass (proc-2ad4a3ac22c3422c) — the existing tests exercise the *silent* and *mid-stream-failure* cases, not the phantom-then-break case.

**Cannot reproduce live read-only:** forcing a real Warden `mimo` turn to call `stop` mid-ask would touch runtime behaviour; not attempted (rails: read-only, config frozen). Frame-level attribution of each of the 7 occurrences (which exact trigger each took) is pending a background `session-search` over session `11df1020` — labeled unverified until that returns.

## Regression history (measured)

| Commit | Date | Relevance |
|---|---|---|
| `a53c6c0e` | 2026-06-05 | Introduced the base agent loop and `yieldedOutput` — the guard `!yieldedOutput && state.break` has existed since, phantom-blind from day one (`git log -S yieldedOutput`). |
| `3a4abab9` | 2026-10-01 | Introduced the error string `finished without producing a response` (`git log -S`, sole hit) — the detector. |
| `d1e8c1b8` | 2026-10-30 | Bounded loop-control terminals (`finalize/respond/break/route/null-response`, `agent-loop-state.mjs:82-88`) — `break` still sets no state that yields a terminal when `yieldedOutput` is true. |
| `5eddbc4c` | 2026-12-14 | Added phantom wait-beats (`provider-wait-heartbeat.mjs`) — widens phantom presence in provider streams (route-level; does not itself set `yieldedOutput`, labeled inference as exposure-increase only). |
| `8a3d812` (plugin) | 2026-12-09 | Made *timeouts* retryable — proves the ladder works for thrown errors; explicitly does not cover normal-return-empty. |

No prior commit fixes this gap: this is the first write-up of the phantom-then-break terminal hole.

## Spec coverage (measured)

- **Pinned:** route recovery for *other* endings — `spec/core/agents/agent-route-frame-plugin-spec.mjs:2370` (mid-stream failure → placeholder finalized as error), `:2398` (silent turn → no dangling), `:2426` (empty provider 500 → retried). `spec/core/agent-interface-spec.mjs:1137` pins `StopAgent` break **with no prior output** (control A) → `Done 'break'`.
- **Unhandled:** (1) `break` after phantom-only output — grep for `phantom` in `agent-interface-spec.mjs` shows phantoms only preceding `end-turn`/finalize (`:123-124`), never `stop`; (2) no test asserts retry on a *normal-return* empty completion (only thrown 500, `:2426`). `grep yieldedOutput spec/` = 0 hits.

## Suggested fix (ranked by blast radius — proposed, NOT applied)

1. **Smallest — make `yieldedOutput` substantive-aware** (`agent-interface.mjs:356`, guard `:364`): don't count `output.phantom === true` (reuse the rule already defined at `provider-retry.mjs:31-49`). Phantom-then-`stop` then emits `Done 'break'` → cleanup-finalized, no error. Client-of-loop change only; controls A/B behaviour unchanged. Blast radius: agent loop.
2. **Medium — teach the retry ladder about empty returns** (`provider-retry.mjs:97-100`): on normal return with zero substantive output, throw a `retryable: true` error (e.g. `code: 'EMPTY_COMPLETION'`) *if* `substantiveOutput === false`. Converts the class into the existing 5-attempt ladder. Care: must exclude legitimate `break`-with-no-content turns or they retry 5× — coordinate with fix 1 (fix 1 makes break emit a terminal first, so fix 2 then only sees genuinely empty streams). Blast radius: retry semantics.
3. **Largest — detector as recovery** (`agent-route-frame-plugin.mjs:500-514`): instead of an error turn, schedule the continuation/re-wake that operators currently perform manually. Blast radius: turn lifecycle/UX; owner decision (matches the live 7/7 manual mitigation).

## Landing recommendation

`docs/reports/provider-empty-completion-2027-01-01.md` + one `docs/README.md` index line (proven convention; no `docs/issues/` exists). Kestrel owns the house-format check and the repo write.

## Stated limits

- The 7-occurrence count, per-occurrence recovery, and config-intact claims are the reporting coordinator's first-party measurements, quoted; the frame-level trigger of each occurrence is **not yet attributed** (background session-search pending).
- No browser/runtime repro of a full routed Warden turn; loop-level repro only.
- Model config FROZEN — no config/model/restart/git change was made anywhere in this investigation (read-only; staged 0).
