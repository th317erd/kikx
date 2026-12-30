# Server-core read-only audit — 2026-12-27

> **Partially superseded (2026-12-27).** A first-party re-validation found errors in the S1
> crossover arithmetic and its stated probe method, an over-strong S3 framing, and missing
> probe durability. Read [`2026-12-27-server-core-audit-errata.md`](./2026-12-27-server-core-audit-errata.md)
> for the corrected numbers before acting on S1.

**Lane:** `src/server/**`, turn lifecycle, tool lifecycle, compaction trigger arithmetic
**Auditor:** Marie (agent `0cab9505-0dfc-4c28-88c6-89a59bd744f5`)
**cwd:** `/home/wyatt/Projects/kikx-workspace/kikx`
**Checkout under audit:** `main` @ `51b610c6c9a33c083ba8a977a694ea219f7538d6`, porcelain clean at audit start
**Mandate:** documentation and debugging only. No source file was modified, created or deleted by this audit. Every write was confined to `./docs/`. All probes were throwaway scripts under `/tmp/marie-docs-audit/`.

**Status of this document:** findings only. Nothing here is fixed. Each item carries the file:line evidence and a reproduction or a measured probe. Items investigated and found *not* to be defects are recorded as cleared, per the lane's definition of done.

---

## Summary table (index-ready)

| ID | Severity | Kind | One-line | Location |
| --- | --- | --- | --- | --- |
| S1 | High | docs defect | Compaction crossover stated as 22,040; the shipped trigger's real crossover is 23,431 — 1,391 tokens higher | `docs/reference/configuration.md:67` vs `src/core/compaction/frame-context-builder.mjs:66,67,99` |
| S2 | Medium | diagnosability | `readBoundedJsonBody` collapses empty / malformed / oversized / stream-error into a single `null`; callers cannot tell them apart and answer "missing field" | `src/server/routes/bounded-json-body.mjs:8-18` |
| S3 | High (verification integrity) | environment | Two servers bound to this checkout serve **different commits**; the older serves pre-HEAD tool execution | `:3002` PID 273784 (`59361b3f+dirty`), `:3001` PID 302056 (`51b610c6`) |
| S4 | Low | stale artifact | `server.pid` names PID 274558, long dead; nothing reads it | `./server.pid` |
| S5 | Low | diagnosability | A startup failure is reported as `uncaughtException`, not a startup error | `src/server/index.mjs:28-36,67` |
| S6 | Medium | policy / AGENTS.md | `plugin-registry.mjs` is exactly 800 lines — at the documented hard cap, so the next edit must refactor first | `src/core/plugins/plugin-registry.mjs` |
| S7 | — | **cleared** | Request-body errors *do* reach the client; router has no `try/catch` by design and is wrapped | `src/server/http-helpers.mjs:9-31`, `src/server/create-server.mjs:747-765` |
| S8 | — | plan correction | The lane brief names `src/core/agents/agent-loop-state.mjs` (does not exist) and treats `src/server/index.mjs` as the agent loop (it is a 203-line boot/shutdown shim) | see §S8 |
| S9 | Medium | silent stall | A backgrounded tool's completion wake is dropped with **no log line** when agent or session identity is missing — the agent is never told the tool finished | `src/core/tools/tool-background.mjs:88-89` |
| S10 | — | **cleared** | The detached completion inside the timeout branch is *not* an unhandled rejection — both handlers are supplied | `src/core/tools/tool-execution-service.mjs:171-176` |

---

## S1 — Compaction crossover documented 1,391 tokens too low

**Severity:** high (documentation defect that misleads operators and misroutes diagnosis)
**Kind:** doc does not describe the shipped code

### The claim

`docs/reference/configuration.md:67`, in the section *"The trigger ratio cannot be satisfied on small windows"*:

> Since `0.3 * window == 6,612` at window **22,040**, any window below roughly
> 22k is permanently above the trigger on fixed content alone: compaction fires
> on every turn and can never reach 30% fill.

### What the code actually does

`src/core/compaction/frame-context-builder.mjs`:

- `:66` `let reserveRemainderTokens = Math.max(0, baseReserveTokens - usageOverheadTokens);`
- `:67` `let hardLimit = Math.max(1, contextWindowTokens - reserveRemainderTokens);`
- `:70` `let contextTokens = this.countFrameTokens(contextFrames) + usageOverheadTokens;`
- `:99` `shouldCompact: contextTokens >= Math.floor(hardLimit * triggerRatio) && …`

So the reserve (`baseReserveTokens`, default **8000**, from `src/server/create-server.mjs:130`) is *not* subtracted from the window in full: only the part the measured overhead does not already cover is withheld. The comment at `:56-67` records this as the owner's 2026-12-05 "fix the double-charge" ruling.

The doc's arithmetic models the *pre-ruling* behaviour (window − full reserve). Under the shipped arithmetic:

```
fixed-only overshoot  <=>  OH >= 0.3 * (W - max(0, R - OH))
                      <=>  W  >=  OH/0.3 + max(0, R - OH)
```

With `R = 8000`, `OH = 6,612` (the doc's own four-tool figure): `22,040 + (8000 - 6612) = 22,040 + 1,388 = 23,428`.

### Measured

Probe: `/tmp/marie-docs-audit/probe-floor.mjs`, driving the real `FrameContextBuilder` (not a re-implementation), bisecting on the smallest window at which fixed content alone reaches the trigger, zero history frames:

```
4 tools (fixed 6,612)    measured floor=23432   old formula 6612/0.3=22040   deficit=1392   reserveRemainder=1388
9 tools (fixed 7,825)    measured floor=26262   old formula 7825/0.3=26084   deficit=178    reserveRemainder=175
```

`floorFor()` returns the first window on which the condition is **false**, so the true crossover is bracketed as **23,431 trips / 23,432 does not** (the ~3-token difference from the closed form is `Math.floor` granularity on `hardLimit * 0.3`). Same probe with a history frame present, confirming behaviour either side of the boundary:

```
window=23000  overhead=6612  hardLimit=21612  ctx=6732  trigger@=6483  shouldCompact=true
window=23428  overhead=6612  hardLimit=22040  ctx=6732  trigger@=6612  shouldCompact=true
window=23500  overhead=6612  hardLimit=22112  ctx=6732  trigger@=6633  shouldCompact=false
window=26000  overhead=6612  hardLimit=24612  ctx=6732  trigger@=7383  shouldCompact=false
```

### Why it matters

An operator who trusts the doc will treat a 23,000-token window as safe ("well above 22k"). On the shipped code that window *is* permanently compacting — the exact failure the section warns about, one to one-and-a-half thousand tokens higher than documented. The error direction is the dangerous one: the doc under-states the floor, so real breakage looks like it contradicts the documentation.

### Limit of this finding

`OH = 6,612` is taken from the doc itself; this audit did not re-measure the live system prompt + tool-schema token counts. The finding does not depend on that number being right — it depends on `R > OH`, i.e. on any non-zero reserve remainder, which is the shipped default (`8000` reserve against a 6.6–7.8k overhead). The 9-tool row shows the same effect at smaller magnitude (deficit 178), so the mechanism is confirmed independently of the four-tool figure.

### Suggested remediation (for the implementing agent)

Update the crossover figures and the derivation in `docs/reference/configuration.md:60-70` to the single-charge form `W* = OH/0.3 + max(0, R - OH)`, cite `frame-context-builder.mjs:66-67` and the 8000 default, and state the measured brackets 23,431 / 26,261. Optionally pin it: there is currently **no spec** asserting the crossover (`grep -rn "22040\|22,040" spec/` returns nothing), which is why the doc could drift from the code silently.

---

## S2 — `readBoundedJsonBody` destroys the reason a body was rejected

**Severity:** medium (error attribution / diagnosability; not a security hole — the request is still rejected)
**File:** `src/server/routes/bounded-json-body.mjs:8-18`

```js
export async function readBoundedJsonBody(request, limit = 4096) {
  try {
    const chunks = []; let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > limit) throw new Error('payload too large');
      chunks.push(chunk);
    }
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
  } catch (_e) { return null; }
}
```

Four distinct outcomes are reported as `null`: empty body, malformed JSON, oversized payload (`Error('payload too large')`), and any stream error during iteration.

### Repro

`/tmp/marie-docs-audit/probe-bounded.mjs`, importing the real module:

```
empty body         -> null
valid small        -> {"path":"/tmp/x"}
malformed          -> null
oversized 6000B    -> null
```

### Consequence at the call sites

`grep -rn "readBoundedJsonBody" src/` — four call sites, all in the plugin route family:

- `src/server/routes/plugin-install-routes.mjs:55` then `:67-68` answers `400 "install requires a path"` with a hint to send `{path}` / `{npm}`. A 6 KB body or a truncated JSON body is therefore reported as a **missing field**.
- `src/server/routes/plugin-routes.mjs:393-397` answers `400 "unload requires a plugin name"` for the same reasons.
- `src/server/routes/plugin-routes.mjs:227`, `plugin-lifecycle-routes.mjs:90,184` — same pattern.

The module's own header comment claims the caller "decides what a missing body means for its route". In practice the caller *cannot* decide, because the discriminator is destroyed before it gets there. The comment describes an intent the signature does not support.

### Coverage

`grep -rln "bounded-json-body\|readBoundedJsonBody" spec/` -> **no spec covers this module.**

### Suggested remediation

Return a discriminated result (`{ ok: true, value }` / `{ ok: false, reason: 'empty'|'malformed'|'too-large'|'stream-error' }`), or throw `httpError(413|400)` as `src/server/http-helpers.mjs:9-31` already does — the outer handler at `create-server.mjs:747-765` already maps `error.status` correctly (see S7). Add a spec over the four cases; the probe above is already the four-case table.

---

## S3 — Two live servers on this one checkout serve different commits

**Severity:** high — verification integrity. Any browser/HTTP check run against `:3002` today measures pre-HEAD code.
**Kind:** environment / measurement identity, not a source defect.

### Measured

```
LISTEN 127.0.0.1:3002  users:(("MainThread",pid=273784,fd=28))
LISTEN 127.0.0.1:3001  users:(("MainThread",pid=302056,fd=28))

PID     PPID    ELAPSED  CMD
273784  273765  34:29    /home/wyatt/.config/nvm/versions/node/v24.21.0/bin/node src/server/index.mjs
302056  302036  31:12    /home/wyatt/.local/share/mise/installs/node/24.24.0/bin/node src/server/index.mjs

/proc/302056/cwd -> /home/wyatt/Projects/kikx-workspace/kikx
/proc/273784/cwd -> /home/wyatt/Projects/kikx-workspace/kikx
```

Both are this checkout. Their `/health` reports disagree:

```
:3001  {"ok":true,"ready":true,"version":"51b610c6", ...}
:3002  {"ok":true,"ready":true,"version":"59361b3f+dirty", ...}
```

`git rev-parse HEAD` = `51b610c6…`; `git log -1 51b610c6^` = `59361b3f`. So `:3002` is serving **HEAD's parent**. Start times vs the commit time make the sequence explicit:

```
HEAD committed: 2026-12-27 12:16:24 -0700
273784 (port 3002) started: Sun Dec 27 12:13:31 2026   -> booted before HEAD existed
302056 (port 3001) started: Sun Dec 27 12:16:48 2026   -> booted 24 s after HEAD
```

### What the stale process is missing

`git show --stat 51b610c6` — the commit that `:3002` never loaded:

```
src/core/tools/tool-execution-service.mjs        | 199 ++++++++-------
src/core/tools/tool-background.mjs               | 221 +++++++++++++++++
src/core/tools/tool-input-sanitization.mjs       |  65 +++++
src/core/tools/database-tools.mjs                |  20 +-
src/core/plugins/plugin-interface.mjs            |  31 +--
spec/core/tools/tool-background-timeout-spec.mjs | 269 +++++++++++++++++++++
11 files changed, 707 insertions(+), 114 deletions(-)
```

That is the tool-execution rewrite: backgrounding long-running tool calls after the shell grace, input sanitisation, and database-search pagination. A tool-lifecycle observation made against `:3002` describes the **old** path.

### Secondary signal

`:3002` reports `+dirty` while the working tree has been clean throughout this audit. `version.mjs:44-52` computes the suffix once per boot from `git status --porcelain`, so the suffix records the tree state at **12:13:31**, not now. Two readings: a restart happened mid-edit, or the tree was dirty at boot for another reason. Either way, `+dirty` in `/health` is a boot-time snapshot and must not be read as "the tree is dirty now" — worth stating in the docs for whoever reads `/health` to decide what is running.

### Suggested remediation

Operational, for the coordinator/owner: retire one of the two listeners so exactly one process serves this checkout. This audit did not kill either process — that is a destructive action on a serving system and was not authorized. Note for the implementing agent: `server.pid` (S4) is *not* a reliable way to tell which is which.

---

## S4 — `server.pid` points at a dead process, and nothing reads it

**Severity:** low
**File:** `./server.pid`, 7 bytes, mtime 2026-06-18

```
$ cat server.pid
274558
$ ps -p 274558
pid 274558 NOT RUNNING
```

No consumer exists:

- `grep -rn "server\.pid" --include=*.mjs --include=*.sh --include=*.json --include=*.md .` (excluding `node_modules`) -> **no matches**.
- Not tracked: `git ls-files --error-unmatch server.pid` -> *"pathspec did not match any file(s) known to git"*.
- Ignored: `git check-ignore -v server.pid` -> `.gitignore:27:*.pid  server.pid`.

So it cannot break anything automatically — the finding is that it is misleading **evidence** in a debugging repository: a stale PID file next to a live server is exactly the artifact someone reaches for when asking "which process is serving this checkout", and it answers wrong (S3 shows the real answer is not even one process).

### Suggested remediation

Delete the file locally, or leave it and add one line to the operations documentation stating that `server.pid` is not maintained and `/health`'s `version` field is the authoritative identity probe. Do not commit it.

---

## S5 — A startup failure is logged as `uncaughtException`

**Severity:** low (behaviour is fail-closed and correct; the *label* misroutes diagnosis)
**Files:** `src/server/index.mjs:25-37`, `:52-67`

`index.mjs:67` is a bare top-level `await main();`. `main()` (`:52-65`) can throw from `createConfigStore`, `createServer`, or `listen`. The installed policy (`process-error-policy.mjs:29-42`) treats that as `uncaughtException`, logs `Kikx process uncaughtException`, calls `onFatal`, and exits 1.

### Repro

`/tmp/marie-docs-audit/startup/boot-fail.mjs` — the real `installProcessErrorPolicy` plus the same top-level-await shape as `index.mjs`:

```
$ node boot-fail.mjs; echo "EXIT_CODE=$?"
Kikx process uncaughtException Error: simulated createServer failure (database unreachable)
    at main (…/boot-fail.mjs:15:9)
    …
EXIT_CODE=1
```

Exit code is non-zero, as it must be. The defect is only the diagnostic surface: a database or configuration failure at boot is reported as a programming error (`uncaughtException`), and there is no `Kikx failed to start:` line naming the stage. An operator reading a log cannot tell "bad DB URL" from "a stray bug".

### Coverage

`grep -rln "server/index\.mjs" spec/` -> only `spec/scripts/dev-watch-spec.mjs` (which watches the file, not its startup path). The entry point's own failure path is untested. `spec/server/shutdown-spec.mjs` and `process-error-policy-spec.mjs` cover the *helpers*, not the wiring.

### Suggested remediation

Wrap the top-level call (`main().catch(error => { console.error('Kikx failed to start:', error); shutdown('startup', 1); })`) so startup failures are named as such, and add a spec that drives a `main()`-shaped function whose `createServer` rejects, asserting the message and exit path.

---

## S6 — `plugin-registry.mjs` sits exactly on the documented hard line cap

**Severity:** medium (project policy, not a runtime bug)
**Rule:** `AGENTS.md` — *"500 lines is a soft limit … 800 lines is a hard limit — at this point refactoring is mandatory before adding more code."*

Measured (`wc -l`, `src/` only, `node_modules` excluded):

```
800 src/core/plugins/plugin-registry.mjs      <- at the hard cap
795 src/core/plugins/plugin-loader.mjs
789 src/core/runtime/frame-runtime.mjs
783 src/server/create-server.mjs
781 src/core/compaction/compaction-service.mjs
778 src/core/questions/questions-store.mjs
776 src/core/agents/agent-manager.mjs
756 src/core/tools/tool-execution-service.mjs
```

`create-server.mjs` at 783 already carries a comment (`:710`) citing the cap as the reason a block was extracted into `boot-repair.mjs`, so the rule is live in practice. `plugin-registry.mjs` is *at* 800 — the next edit to it violates the project's own rule.

### Suggested remediation

For the implementing agent: split `plugin-registry.mjs` by responsibility (registration lookup vs. service construction vs. lifecycle bookkeeping) before any further change lands there, keeping the unit lane plus `spec/core/plugins/*` (30 spec files) green.

---

## S7 — Cleared: request-body errors do reach the client

Investigated because `router.mjs:21-66` has no `try/catch` and `http-helpers.mjs` throws. **Not a defect.**

- `src/server/http-helpers.mjs:9-31` throws `httpError(413, 'Request body is too large')` / `httpError(400, 'Request body must be valid JSON')`, both carrying `.status`.
- `src/server/create-server.mjs:747-765` wraps `routeRequest` in `try/catch`, and maps `error.status || 500` into a JSON body.
- The `headersSent` branch (`:755-758`) destroys the response rather than corrupting an SSE stream, with the reconnect rationale documented in place.

Cleared. `spec/server/shutdown-spec.mjs` and `spec/server/process-error-policy-spec.mjs` exist for the surrounding machinery.

---

## S8 — Plan correction: the lane brief names a file that is not where it says

Not a code defect; recorded so the audit trail stays accurate and the next agent does not hunt a phantom.

1. `src/core/agents/agent-loop-state.mjs` **does not exist**. The file is `src/core/plugins/agent-loop-state.mjs` (`find . -name 'agent-loop-state.mjs' -not -path '*/node_modules/*'` -> exactly one hit, under `src/core/plugins/`).
2. `src/server/index.mjs` is **203 lines** of boot and shutdown wiring — config, `createServer`, `listen`, signal handlers, drain ordering. It is not "the in-process agent loop", and it has no streaming-turn code. The turn lifecycle lives in `src/core/plugins/agent-loop-state.mjs`, `src/core/agents/turn-completion.mjs` (224 lines), `src/core/agents/end-turn-notification.mjs` (288 lines), and `src/core/agents/agent-manager.mjs` (776 lines).

The "streaming-turn restart hazards" question therefore remains **open and unaudited** — it belongs to `src/core/plugins/agent-loop-state.mjs`, and that file was not in this lane's delivered scope. Flagged for the coordinator to route.

---

## S9 — A backgrounded tool's completion wake is dropped silently

**Severity:** medium — silent stall. The work is not lost, but the agent is never told it finished and nothing is logged.
**Files:** `src/core/tools/tool-background.mjs:80-96`, reached from `src/core/tools/tool-execution-service.mjs:177-215`

`51b610c6` (2026-12-27) made every tool call race a 2.5 s foreground grace (`tool-background.mjs:16,31-52`; `DEFAULT_EXEC_GRACE_MS = 2500` at `process-manager-constants.mjs:10`). On timeout the call returns a pending result, the real completion is recorded later, and `scheduleToolBackgroundWake` is supposed to wake the agent.

That function has four distinct early-return-`null` paths. One of them logs; the other three do not:

```js
:80  let frameRuntime = resolveFrameRuntime(context);
:81  if (!frameRuntime?.ensureSessionEntry)   return null;   // silent
:88  if (!sessionID || !agentID)              return null;   // silent
:93  if (exceedsChainLimit(depth)) { logger?.warn?.(…) ; return null; }   // LOGS
:100   if (!entry?.frameEngine)               return null;   // silent
```

### Measured

Probe: `/tmp/marie-docs-audit/probe-wake-drop.mjs`, importing the real module with a `frameRuntime` stub that satisfies the guard — so `sessionID`/`agentID` is the only variable:

```
no agent, no session       => NULL — no wake scheduled   logger.warn calls = 0
session only, no agent     => NULL — no wake scheduled   logger.warn calls = 0
agent only, no session     => NULL — no wake scheduled   logger.warn calls = 0
both present               => wake-1                     logger.warn calls = 0
```

### Why it matters

The result frame *is* written before the wake is attempted (`finishSuccess` / `finishError` at `tool-execution-service.mjs:176,208` precede the `scheduleToolBackgroundWake` calls at `:177,190,207`), so no data is lost. The defect is that the agent's turn never resumes and **the log says nothing**. The one condition that a reader could diagnose from the log — the 64-step autonomous-chain cap (`MAX_AUTONOMOUS_CHAIN_STEPS = 64`, `autonomous-chain.mjs:13,83-85`) — is exactly the one that warns, while the identity failures, which are the more likely degraded cases under load or after a session/target change, are invisible.

For a system whose stated goal is that "a mind that forgets at the right moment is the goal; one that forgets at an arbitrary moment is just lossy", a completion that is recorded and then never announced is the arbitrary case: the agent holds a pending result, believes it will be woken, and parks. The turn ends and nothing in the record explains why.

### Suggested remediation

Route all four exits through one `logger?.warn?.()` naming the reason (`no-frame-runtime` / `no-agent-or-session` / `chain-limit` / `no-session-entry`), so a stall is diagnosable from the log alone. Consider, for the identity-missing case only, appending the completion to the agent's durable queue instead of dropping it — but that is a behaviour decision for the owner, not a mechanical fix.

---

## S10 — Cleared: the detached completion is not an unhandled rejection

Investigated because `raceToolExecution` (`tool-background.mjs:31-52`) resolves on timeout and leaves `executionPromise` running, after which the service detaches it with `void executionPromise.then(…)` (`tool-execution-service.mjs:171`). A bare `void p.then(onFulfilled)` would surface a late rejection as an unhandled rejection — and `process-error-policy.mjs:44-53` logs those without terminating, so it would be a silent-ish log stream, not a crash.

**Not a defect:** the detach supplies *both* handlers — `:172` `async (result) => {…}` and `:203` `async (error) => {…}` — so the promise is fully handled. Cleared.

Also verified, because the feature is eight minutes older than this audit: the behaviour **is** documented. `51b610c6` updated `docs/reference/tools.md:29` to describe the shared 2.5 s foreground grace, the pending result, the kept-running call frame, the completion wake, and the `managesOwnAsync` exemption. The commit also states the unit lane result: *"4634 executed / 4668 registered / 34 skipped / 0 failed"* — a claim I did **not** re-run, so it is quoted as the commit's own statement, not as my measurement.


---

## Method and limits

- **Read-only.** No file outside `docs/` was written. `git status --porcelain` was empty at audit start and at every measurement point. Probe scripts live in `/tmp/marie-docs-audit/` only.
- **Probes drove real modules**, not copies: `FrameContextBuilder` from `src/core/compaction/frame-context-builder.mjs`, `readBoundedJsonBody` from `src/server/routes/bounded-json-body.mjs`, `installProcessErrorPolicy` from `src/server/process-error-policy.mjs`.
- **S3 was measured against live processes**, naming PID, port, cwd and served `/health` payload — not inferred from a checkout path.
- **Baseline green, measured:** `node --test spec/server/shutdown-spec.mjs spec/server/process-error-policy-spec.mjs spec/server/server-version-spec.mjs` -> tests 14, pass 14, fail 0, RC=0. So S3/S4 are environment findings against green helper specs, not symptoms of failing code.
- **Second pass (tool lifecycle, same report):** `tool-background.mjs` read in full; `tool-execution-service.mjs:140-215` read; `tool-background-timeout-spec.mjs` titles inspected (5 tests). The spec's 5 titles do not include a wake-suppression case, so S9 is uncovered — consistent with it existing.
- **Not done, therefore not claimed:** the full unit lane was not run (broader than this lane's scope); the agent-loop/turn-lifecycle sources named in S8 were read only at file-size and import level, not audited; the doc's 4,852 / 6,612 / 7,825 token figures were taken as given rather than re-measured; no browser verification was performed, which is precisely why S3 matters to whoever does.

---

*Reported by Marie. Findings only — no remediation was applied.*
