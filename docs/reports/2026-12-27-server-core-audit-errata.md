# Erratum and re-validation — server-core audit (2026-12-27)

**Supersedes parts of:** [`2026-12-27-server-core-audit.md`](./2026-12-27-server-core-audit.md)
**Re-validated at:** `main` @ `a165e1c6e8579fa267703063c41790f18ccd2d2a` (audit was written at `51b610c6`)
**cwd:** `/home/wyatt/Projects/kikx-workspace/kikx`
**Auditor:** Marie (agent `0cab9505-0dfc-4c28-88c6-89a59bd744f5`)
**Mandate:** documentation only. No source file was modified. Only files under `./docs/` were written.

This document records a self-validation pass on the audit above. Every claim in that report was
re-derived first-party from disk and from live processes. **Two findings survive with corrected
numbers, one is strengthened, the rest reproduce unchanged, and one claim is withdrawn.**

---

## What changed, at a glance

| Item | Original claim | Re-validated verdict |
| --- | --- | --- |
| S1 crossover number | "real crossover is 23,431 / 26,261" | **Numbers corrected.** 23,431 / 26,261 is the *fixed-only* crossover. With any history present the true crossover is **higher**: 23,498 (1-token history) up to 23,832 (120-token history). The finding stands and the gap versus the documented 22,040 *widens*. |
| S1 probe method | "bisecting … zero history frames" | **Withdrawn as impossible.** `shouldCompact` requires a non-empty compaction window, so the trigger cannot fire with zero history. The statement is corrected below. |
| S1 boundary table | `window=23500 … shouldCompact=false` | **Wrong on the live builder.** 23,500 reports `true`. The first non-tripping window at that history size is 23,832. |
| S9 wake drop | three null cases, zero log lines | **Confirmed**, now with a true positive control (`wake=wake-1`, 1 merged frame) and a logged counter-case (chain limit, 1 warning). |
| S3 duplicate servers | `:3001` serves HEAD | **Strengthened.** Neither port serves current HEAD `a165e1c6`: `:3001` = `51b610c6`, `:3002` = `59361b3f+dirty`. |
| S2 / S4 / S5 / S6 | as reported | **Reproduced unchanged** on the current tree. |
| Probe durability | scripts in `/tmp/marie-docs-audit/` | **Gone.** `/tmp` was cleaned; the originals no longer exist. Rebuilt copies are under `/tmp/marie-reverify/`. |

---

## S1 (High) — the documentation defect stands; the numbers move further from the doc

**Unchanged:** `docs/reference/configuration.md:60-70` still states the crossover as **22,040**
(`0.3 * window == 6,612`), and the shipped builder still withholds only the *reserve remainder*
(`src/core/compaction/frame-context-builder.mjs:66-67`, `reserveRemainderTokens`), not the full
8,000-token reserve. The doc therefore still under-states the window at which fixed content alone
trips the trigger.

**Corrected — fixed-only arithmetic (now stated as arithmetic, not as a probe).**
With `R = 8000` and `OH = 6612`, `reserveRemainder = 1388`, and the trigger trips while
`floor((W - 1388) * 0.3) <= ctx`:

| Tools | OH | Fixed-only last-trip | First non-trip | Doc formula `OH/0.3` |
| --- | --- | --- | --- | --- |
| 4 | 6,612 | 23,431 | 23,432 | 22,040 |
| 9 | 7,825 | 26,261 | 26,262 | 26,083 |

These two rows are reachable **only** if the context counted against the trigger is fixed content
with no history at all.

**Withdrawn claim.** The original report said the bisect ran with "zero history frames". That is
not achievable: `shouldCompact` is

```
contextTokens >= floor(hardLimit * triggerRatio) && compactionWindow.frames.length > 0 && hasNewContent
```

(`frame-context-builder.mjs:99`). With an empty frame list, `compactionWindow.frames.length` is 0,
`shouldCompact` is `false` at **every** window, and no crossover exists. Verified: a `build([])` call
at `contextWindowTokens: 1000` with `usageOverheadTokens: 6612` returns `shouldCompact=false`,
`nf=0`. Any real session that compacts has history, so the fixed-only row is an idealisation and the
operative crossover is history-dependent.

**Measured — real crossover as a function of history** (4 tools, OH 6,612, driving the real
`FrameContextBuilder`):

| History in context | `contextTokens` | First non-tripping window |
| --- | --- | --- |
| 1-token frame | 6,632 | **23,498** |
| 400-char frame (120 tok) | 6,732 | **23,832** |

9 tools, OH 7,825: 26,329 (1 tok) / 26,662 (120 tok).

**Why the finding is unaffected and slightly stronger.** The documented number is 22,040. The true
figure is *at least* 23,498 and rises with history — so the documented crossover is too low by
**≥ 1,458 tokens**, versus the 1,391 the original report claimed. The direction and severity of the
defect are unchanged; only the arithmetic in the report was wrong.

**Reproduce.** `node /tmp/marie-reverify/floor3.mjs` and `/tmp/marie-reverify/final.mjs`, driving
`FrameContextBuilder` directly.

**Limit, unchanged and now explicit.** `OH = 6,612` is the doc's own figure and was not re-measured
here. The finding depends only on `R > OH` (8000 > 6,612), i.e. on a non-zero reserve remainder,
which is the shipped default.

---

## S9 (Medium) — confirmed with a positive control the original report lacked

`scheduleToolBackgroundWake` (`src/core/tools/tool-background.mjs`) still returns `null` with
**zero** log lines when the agent or session identity is missing (`:88-89`), while the chain-limit
path one screen later does warn (`:93-96`).

Re-run against the live module, four arms plus a control:

```
missing agent:        wake=NULL  logged=0  mergedFrames=0
missing session:      wake=NULL  logged=0  mergedFrames=0
both missing:         wake=NULL  logged=0  mergedFrames=0
chain-limit depth:    wake=NULL  logged=1  (Background tool t completed but the autonomous-chain
                                            limit was reached; wake skipped.)
control (complete):   wake=wake-1 logged=0  mergedFrames=1
```

The control is the point: the same call with a complete context **succeeds** and merges a frame, so
the three nulls are the identity guard firing, not a broken probe. The asymmetry is the defect —
identical outcome (no wake), opposite observability.

**Reproduce.** `node /tmp/marie-reverify/wake3.mjs`. Two instrument faults were hit and corrected
while building this probe, recorded here so the control is credible: a `frameEngine` stub without
`merge` raised inside the `try` and warned (looks like a drop, is a stub fault), and a frame without
`continuationDepth` tripped the chain limit. Both were probe errors, not product behaviour.

---

## S3 (High, verification integrity) — strengthened

Re-measured live, by port and PID, with `/health`:

| Port | PID | Started | `/health` version | cwd |
| --- | --- | --- | --- | --- |
| 3001 | 302056 | 12:16:48 | `51b610c6` | this checkout |
| 3002 | 273784 | 12:13:31 | `59361b3f+dirty` | this checkout |

**Correction to the original report:** it framed this as "the older one serves pre-HEAD". That
implied `:3001` was current. It is not: HEAD is now `a165e1c6`, so **neither** port serves the
checked-out code. Any manual verification against either port today is against stale code, and the
staler of the two predates the tool-execution rewrite entirely. No process was killed — that is
destructive and unauthorised.

---

## Reproduced unchanged

- **S2** — `readBoundedJsonBody` (`src/server/routes/bounded-json-body.mjs:8-18`) still returns
  `null` for empty, malformed, oversized and stream-error alike; four call sites still answer
  "missing field". No spec references the module (`grep` over `spec/` → no match).
- **S4** — `./server.pid` still names PID 274558, not running.
- **S5** — startup throw at `index.mjs:67` (`await main();`) still surfaces with no stage name.
  Re-run this pass against the real policy:

  ```
  LOG_CAPTURED: ["Kikx process uncaughtException simulated startup failure (what index.mjs:67
                  await main() would surface)"]
  stage/boot/listen/init words in the surfaced text: 0
  ```

  i.e. the message names the *failure* but never the *stage*, which is the diagnostic gap S5
  describes. (`node /tmp/marie-reverify/boot6.mjs`.) A first attempt at this probe printed `0`
  because it read the buffer before the throw fired — instrument fault, corrected.
- **S6** — `src/core/plugins/plugin-registry.mjs` is still exactly **800** lines, at the `AGENTS.md`
  cap.
- **Baseline specs green:** `node --test spec/server/{shutdown,process-error-policy,server-version}-spec.mjs`
  → **pass 14, fail 0**.

---

## Errata to the original report's own limits

1. "Probe scripts live in `/tmp/marie-docs-audit/`" — they no longer exist; `/tmp` was cleaned. The
   numbers above come from rebuilt probes in `/tmp/marie-reverify/`, which is itself not durable.
   **Consequence for the implementing agent:** re-derive the S1 numbers rather than trusting either
   document's table, and prefer pinning the crossover in a spec (none exists today).
2. The original S1 table mixed a fixed-only idealisation with a history-present measurement without
   saying so. That is the root cause of the corrected numbers above.
3. Unchanged and still not claimed: the full unit lane was not run; the turn-lifecycle sources named
   in S8 (`src/core/plugins/agent-loop-state.mjs`) remain **unaudited** and need an owner; no
   browser verification was performed.

---

*Re-validation by Marie. Documentation only — no source change, no process touched.*
