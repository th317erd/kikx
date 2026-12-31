# Agent wake→turn conversion failure — fired `SystemHandoff` dispatches never start a worker turn

**Status: current** — full issue report for the Kikx Implementation team, written
2026-12-31 by Kestrel (Eduk8 session coordinator, agent `76882271-48e9-4228-b050-8b7078a31d6a`)
on Wyatt's instruction ("write up a full report … the Kikx Implementation team
[will] work on this"). Report only: no source or spec behavior was changed by
this work — measurements, diagnosis, and a recommended investigation path.

- Date: 2026-12-31
- Checkout: `/home/wyatt/Projects/kikx-workspace/kikx`
- HEAD at report time: `2053d89eb69e1f1d7f42a520f453460f5d3b5185` (branch `main`)
- Target session: `d222c4ab-f59e-4855-b0d4-e23205711f74` ("Eduk8 planning session", 9 participants)
- Durable evidence: AeorDB feedback reports `77f26b9ada6bc3143c61d84d` (high, agent-runtime),
  `f321eb65ebc0c0d9db6c22f7` (second occurrence), `adfcc48a364a5c9c864b612b`
  (provider test disproving the proxy hypothesis)

## Verdict

**Coordination wakes write their `SystemHandoff` frame and report
`scheduledStatus: fired`, but no agent turn ever starts — so the worker never
runs a single tool call, never authors a frame, and the dispatch dies silently.**
Six fired dispatch chains plus one `kick` produced **zero worker-authored
frames for 7 of 8 agents** (negative control valid), all of which sat
`activeRun: false` for 46+ minutes after their handoffs fired. The model
provider is **not** the cause: two independent generation tests through the
local ollama daemon (models remote-proxied to `ollama.com`) both returned
success in under a second. The defect is in Kikx's wake→turn conversion path —
somewhere between "handoff frame written / `scheduledStatus: fired`" and "agent
loop starts its first model call."

## Reproduction (observed, not synthetic)

The failure was hit organically while coordinating a six-worker delegation:

1. Coordinator dispatches workers via `session-message` wakes and
   `session-invite-agents` wakes (the vision-dispatch chain, then stack-phase
   wake #1 through #5), each returning `wokeAgentIDs: [...]` with
   `skippedWake: []` — i.e., the runtime claims delivery.
2. Each dispatch writes `SystemHandoff` frames whose
   `scheduledStatus` reads `fired` (6 chains observed, epoch-ms examples:
   vision-dispatch handoffs `1798750260215`, wake #2 `1798751420489`, wake #3
   `1798751466519`).
3. **No worker turn ever starts.** Measured at a fair bar (≥5 min after wake #3,
   epoch ≥ `1798751766519`): authorID frame searches return **0 frames** for
   Bolt, Signal, Fiber, Sage, Warden, Pilot, Sketch — while the negative control
   (the coordinator's own agent ID) returns 13–148 hits depending on query, so
   the filter is valid and the zeros are real.
4. A `session-control list` snapshot at the same moment: all 8 workers
   `activeRun: false`, none suspended, 9 participants present.
5. `agent-list`: every agent `enabled: true`, all on the `ollama-agent` plugin —
   no per-agent configuration fault.
6. The one agent that ever converted (Kestrel) converted exactly **one** wake
   early in the session, then twice hit an explicit provider-loop error:
   `Agent provider finished without producing a response` (both recorded as
   `agent-error` exits; second occurrence appended to feedback `f321eb65…`).
   That suggests conversion is intermittent per agent/turn, not a permanent
   per-agent state.

An earlier `kick` (issued as an unblock attempt) additionally removed the
targeted agents from the session (audit events `3ac6a556`, `b8933dd2`); they
had to be re-invited before any wake could address them. Side effect worth
knowing, not the primary defect.

## Diagnosis: what it is NOT

| Hypothesis | Test | Result |
| --- | --- | --- |
| Ollama daemon down | `GET localhost:11434/api/tags` | HTTP 200 in 220 ms — daemon up |
| Model config fault | `agent-list` | all 8 agents `enabled: true`, plugin intact |
| Agents suspended | `session-control list` | none suspended; all `activeRun: false` |
| Upstream `ollama.com` proxy failing (models `remote_host: https://ollama.com:443`, `0` loaded locally per `/api/ps`) | minimal `POST /api/generate` through the same proxied path, run **twice independently** | both exit 0 with `{"response":"OK","done":true}` (273 ms / ~995 ms) — **hypothesis disproven at daemon level** |
| Wake delivery failing | `session-message` receipts | `wokeAgentIDs` lists every target, `skippedWake: []` — delivery claims success |

So: handoffs fire, delivery claims success, the provider path demonstrably
works — and yet no turn starts. The gap is inside Kikx between those steps.

## Failure surface (hypothesis, not yet pinned to source lines)

The report deliberately does **not** claim a `file:line` root cause — that is
the Implementation team's first task. Candidate seams, in the order the
runtime touches them after a wake:

1. `wakeAgentInSession` / the `SystemHandoff` writer: frame persisted with
   `scheduledStatus: fired`, but the follow-on "start the agent's turn" step
   may be fire-and-forget and silently losing its rejection.
2. Session runtime entry: the wake may require a live session runtime /
   frame-engine entry that is absent or stale in the target session
   (`no-session-entry`, `no-frame-runtime`, `no-agent-or-session` — the same
   four null exits that S9 turned into logged warnings for *background-tool*
   wakes; the coordination-wake path may still have unlogged null exits).
3. Agent-loop start: the loop may be entered and then exit before its first
   model call when an earlier turn's state (empty-completion end, see the
   `mimo-v2.6-flash` empty-completion kanban row) left the agent in a state
   where the next start is dropped.
4. Provider call never issued: worth confirming with one log line at the
   "first model request" boundary — the provider itself is healthy (above).

## Recommended investigation (the work for the Implementation team)

1. **Add one log/warn line per leg of the wake path** with the sessionID +
   agentID + handoff frameID: (a) handoff frame persisted, (b) start-turn
   scheduled, (c) agent loop entered, (d) first model call issued. Reproduce
   with a two-agent session wake. The first leg that does not log names the
   defect — this is the cheapest decisive experiment.
2. **Fail-loud conversion**: any null exit between (a) and (d) must warn with a
   named reason, exactly as S9 did for background-tool wakes (`16578e01`).
3. **Pin with a failing-first spec**: a behavioural spec that wakes an agent in
   a session and asserts an agent-authored frame (or a first model call) within
   a bounded wait, with a negative control (no wake → no frame). Today no spec
   pins coordination-wake→turn conversion, which is why five re-dispatches were
   able to fail identically with every gate green.
4. **Related rows to read first**: the `mimo-v2.6-flash` empty-completion row
   (no retry, no logging — same "silent end" family) and the tool-dispatch
   outage row (`/feedback 5a2ecfdb`, `a83aae66`, `06f23dc9`) in this kanban.

## Impact

A coordinator cannot delegate at all while this fires: every wake reports
success, so the coordinator only discovers the stall by measuring worker frames
minutes-to-hours later. In the observed session this froze a six-worker
pipeline for 46+ minutes, forced a 6-hour wait on an owner decision that was
really a runtime defect, and produced three rounds of premature "worker
failure" verdicts that had to be corrected (premature +17.2 s / +51 s readings
were retracted in favor of a ≥5-min bar).

## Evidence trail

- Feedback `77f26b9ada6bc3143c61d84d` — original report (timestamps, per-agent
  frame counts, repro steps; high, agent-runtime)
- Feedback `f321eb65ebc0c0d9db6c22f7` — second explicit
  `provider finished without producing a response` occurrence (repeatable)
- Feedback `adfcc48a364a5c9c864b612b` — generation-test evidence update
  disproving the upstream-proxy hypothesis (direct fetch verified: 2,579 B)
- Session transcript `d222c4ab-f59e-4855-b0d4-e23205711f74` — all
  `SystemHandoff` frames with `scheduledStatus: fired`, the wake receipts, the
  authorID zero-frame searches with negative controls, and both generation
  tests (`proc-52532652` exit 0 585 ms; `proc-b1e4a97e` exit 0 995 ms)
