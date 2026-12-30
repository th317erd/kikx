# Agent-loop state audit — turn/loop restart hazards — 2026-12-27

> **Current documentation — Kikx v3 (unreleased).** Read-only audit of
> `src/core/plugins/agent-loop-state.mjs` and its loop host `agent-interface.mjs`; no source
> or spec file was modified. Measured at HEAD `9bb03965`.

> Closes finding **S8** of [`2026-12-27-server-core-audit.md`](./2026-12-27-server-core-audit.md):
> the "streaming-turn restart hazards" question that went unaudited because the lane brief
> named a path that does not exist (`src/core/agents/agent-loop-state.mjs`).

**Lane:** `src/core/plugins/agent-loop-state.mjs` and its loop host `agent-interface.mjs`
**Auditor:** Marie (agent `0cab9505-0dfc-4c28-88c6-89a59bd744f5`)
**cwd:** `/home/wyatt/Projects/kikx-workspace/kikx`
**Checkout under audit:** `main` @ `d419671b`, `git status --porcelain` = 0 entries at 2026-12-27T13:06:33-07:00 and re-measured 0 at 13:09:06-07:00
**Mandate:** documentation and debugging only. No source file was modified. Every write was confined to `./docs/`. Probes were throwaway scripts executed in ephemeral `/tmp` directories (`exec-script` workspace), importing the real modules read-only.

**Status:** findings only. Nothing here is fixed. Every item carries file:line evidence plus an executable probe that produced the quoted output.

---

## Summary table (index-ready)

| ID | Severity | Kind | One-line | Location |
| --- | --- | --- | --- | --- |
| T1 | Medium (high impact) | silent notification loss | A permitted scripted end-turn (`reason: blocked` / `error`) queues a coordinator notice that is **never dispatched**, because dispatch sits inside the `finalFrame` branch | `src/core/plugins/agent-interface.mjs:221-228` + `src/core/agents/turn-completion.mjs:93,129` |
| T2 | Medium | frame-type contract | The script `finalize` step hardcodes `type: 'AgentMessage'`, so a scripted finalize carrying `turnReport: true` does not commit as `EndTurnToolFrame` and never reaches the client Update card | `src/core/plugins/agent-interface.mjs:169-176` vs `:172`, `agent-loop-state.mjs:141-143` |
| T3 | Low (latent) | unreachable guard | `!state.yieldedAgentMessage` guards the final-frame emit, but the only writer of that flag is on the path that already prevented finalization; the guard is inert for every reachable input today | `src/core/plugins/agent-interface.mjs:221,345` |
| T4 | Low | dead code | `isInternalStreamingOutput` is exported, imported into the loop host, and never called; its only call site was deleted in `0976ffe8`; the export and import themselves were later deleted in `78817105` (T4 closed by that commit) | `agent-loop-state.mjs:289-299` (export deleted in `78817105` — repo-wide symbol grep = 0) |
| T5 | — | **cleared** | The provider wait heartbeat cannot suppress an end-turn report: it emits `AgentThinking`, never `AgentMessage` | `src/core/agents/provider-wait-heartbeat.mjs:40` |
| T6 | — | **cleared** | end-turn + a later provider `AgentMessage` correctly keeps `EndTurnToolFrame` (the `f90789d9` fix holds on the provider path) | `agent-loop-state.mjs:218-235` |
| T7 | — | **cleared** | A provider stream ending with no output leaves no dangling placeholder in the loop; the route finalizes it as an error | `agent-route-frame-plugin.mjs:487-500` |

---

## T1 — A permitted scripted end-turn queues a coordinator notice that is never sent

**Severity:** Medium. **Impact:** high — this silently defeats the Inbox milestone path the project Vision depends on.

### What the code does

`end-turn` sets the notice unconditionally when a reason is present
(`src/core/plugins/agent-loop-tools.mjs:148-155`):

```js
if ((hasText && (summary !== '' || details !== '')) || reason !== '')
  state.endTurnNotice = { summary: ..., details: ..., ...(reason !== '' ? { reason } : {}) };
```

but `finalFrame` is only set when there is text (`agent-loop-tools.mjs:142-147`):

```js
state.finalFrame = hasText ? { type: 'EndTurnToolFrame', content: normalized } : null;
```

and the dispatch site is nested inside the `finalFrame` branch
(`src/core/plugins/agent-interface.mjs:219-228`):

```js
if (state.suppressFinalFrame) {
  yield { type: 'SuppressFinalFrame' };
} else if (state.finalFrame && !state.yieldedAgentMessage) {   // :221
  state.finalFrame = await stampCoordinatorRoutedFrame(context, state.finalFrame);
  yield state.finalFrame;
  await dispatchEndTurnNotice(state, context);                  // :227
}
```

So when `finalFrame === null` the notice is queued and dropped. It is also left non-null on the
state object, i.e. nothing clears or reports it.

### Why it is reachable, not hypothetical

For a **scripted** agent, `reason: 'blocked'` and `reason: 'error'` are the two permitted exits
(`src/core/agents/turn-completion.mjs:93` — `PERMITTED_SCRIPT_END_REASONS = new Set(['blocked','error'])`,
permit at `:129`) and they carry **no** summary or details. That is exactly the `finalFrame === null`
case: the agent's most common legitimate stop is the one that never notifies the coordinator.

### Executable check

Probe driven through the real `AgentInterface.runAgentLoop` with a scripted agent calling the real
`end-turn` tool with `{ reason: 'blocked' }`:

```
[script-exec] end-turn-permitted {"agent":"a1","reason":"blocked"}
emitted = [{"t":"Done","status":"finalized"}]
EndTurnToolFrame emitted?      = false
```

Direct state inspection of the same tool call:

```
end-turn returned type       = LoopControl | action = finalize
state.finalized              = true
state.finalFrame             = null
state.endTurnNotice          = {"summary":"","details":"","reason":"blocked-on-upstream"}
dispatch condition (agent-interface.mjs:221):
  state.finalFrame && !state.yieldedAgentMessage  -> false
  So dispatchEndTurnNotice (line 227) is NOT reached.
  endTurnNotice stayed non-null: true
```

### Coverage gap

No spec asserts that a reason-only end-turn reaches the coordinator. `grep -rn "endTurnNotice"
spec/core/agent-interface-spec.mjs` returns **no matches**; `dispatchEndTurnNotice` is exercised by
no spec; `notifyCoordinatorOfEndTurn` is only unit-tested directly
(`spec/core/agents/end-turn-notification-spec.mjs`), never through the loop.

### Suggested fix direction (not applied)

Hoist the dispatch out of the `finalFrame` branch so it is reached whenever
`state.endTurnNotice !== null`, and clear the notice in both the dispatched and
`SuppressFinalFrame` paths so a later turn cannot read a stale notice. Keep the existing ordering
guarantee (frame yielded and committed before the notice) by dispatching after the frame branch
rather than inside it.

---

## T2 — Script `finalize` step hardcodes `AgentMessage`, bypassing the frame-type contract

**Severity:** Medium.

### Evidence

`src/core/plugins/agent-interface.mjs:169-176`:

```js
if (step.type === 'finalize') {
  state.finalized = true;
  state.finalFrame = {
    type: 'AgentMessage',              // :172 — hardcoded
    content: normalizeToolResponseContent(step.content),
  };
  break;
}
```

Both other finalize paths derive the type from content through `finalizeFrameType()`
(`agent-loop-state.mjs:141-143`, `:167-172`), whose comment records this exact bug class:

```js
// Hardcoding 'AgentMessage' here was root (2) of the missing-summary defect.
function finalizeFrameType(content) {
  return content?.turnReport === true ? 'EndTurnToolFrame' : 'AgentMessage';
}
```

Commit `f90789d9` ("fix: keep end-turn frame type so summary + Details render") touched only
`agent-loop-state.mjs` and its spec — the scripted path at `agent-interface.mjs:172` kept the
hardcode.

### Executable check

Two agents driven through the real loop with **identical report content**
(`{ text, summary: 'S', details: 'D', turnReport: true }`):

```
== A script-finalize with report content ==
  type=AgentMessage turnReport=true summary="S" status=null
  type=Done turnReport=undefined summary=null status="finalized"
== B end-turn tool finalize ==
  type=EndTurnToolFrame turnReport=true summary="- S" status=null
  type=Done turnReport=undefined summary=null status="finalized"

FINDING-A script-finalize frame type = "AgentMessage" | expected EndTurnToolFrame when turnReport=true -> MISMATCH
FINDING-B tool-finalize frame type  = "EndTurnToolFrame"
```

According to the contract recorded in `agent-loop-state.mjs:114-121` and
`kikx-frame-item-helpers.mjs:136`, an `AgentMessage` carrying `turnReport: true` renders through the
plain-markdown descriptor: no summary line, no Details expander. The frame type is the routing key.

### Reachability, stated precisely

`createAgentLoopScript` is overridden only by specs in this checkout —
`grep -rn "createAgentLoopScript" --include=*.mjs . --exclude-dir=node_modules` matches
`agent-interface.mjs` plus three spec classes. No shipped provider plugin overrides it today, so
T2 is **latent for in-tree code** and becomes live for any out-of-tree plugin that uses the
documented `finalize` step. It is a real contract hole, not a current-user-visible break; that
distinction is the reason it is Medium and not High.

A spec currently **encodes** the hardcode (`spec/core/agent-interface-spec.mjs:1273-1285` asserts
`type: 'AgentMessage'` for the script-finalize case), so a fix must update that assertion rather
than treat it as a regression.

### Suggested fix direction (not applied)

Route the script `finalize` branch through `finalizeFrameType(step.content)` exactly as the other two
branches do, and extend the spec at `:1273` with a `turnReport: true` case.

---

## T3 — `!state.yieldedAgentMessage` is an inert guard on every reachable path

**Severity:** Low (latent).

The flag has exactly one writer, `agent-interface.mjs:345`, on the branch that yields a
**phantom** `AgentMessage`:

```js
yieldedOutput = true;
if (output?.type === 'AgentMessage')
  state.yieldedAgentMessage = true;     // :345
```

A non-phantom `AgentMessage` never reaches `:345` — it is intercepted at `:336-341` (sets
`finalized` + `finalFrame`, `continue`). So the guard at `:221` can only be false-triggered by a
phantom `AgentMessage`, and today the only producer of `phantom: true` in `src/` is the wait
heartbeat, which emits `AgentThinking` (`provider-wait-heartbeat.mjs:40`). See T5 — that clears the
suppression *for the heartbeat*, but leaves the guard reachable for any future phantom
`AgentMessage` producer, in which case an end-turn report and its coordinator notice would be
dropped with no log line.

**Check:** `grep -rn "phantom: true" --include=*.mjs src/` returns exactly one hit
(`provider-wait-heartbeat.mjs:41`), and its `type` is `AgentThinking`.

**Suggested fix direction (not applied):** either delete the guard (it defends nothing reachable)
or log when it suppresses a final frame, so the loss is visible if a producer ever appears.

---

## T4 — `isInternalStreamingOutput` is dead code

**Severity:** Low.

`agent-loop-state.mjs:289-299` exported it and `agent-interface.mjs:28` imported it (both deleted in `78817105`); **no call site
exists anywhere**:

```
$ grep -rn "isInternalStreamingOutput(" --include=*.mjs src/ spec/
src/core/plugins/agent-loop-state.mjs:289:export function isInternalStreamingOutput(output) {
```

(Only the declaration matches — the pattern includes the call parenthesis.) History: commit
`0976ffe8` ("Remove the agent completion self-review pass") deleted its single call site while
leaving the import and the export behind; `git show 0976ffe8^:src/core/plugins/agent-interface.mjs`
contains the removed call at old line 300.

Risk is modest and it is **not** currently a behaviour bug — it is a stale guard whose absence
should be a deliberate decision, because the function's stated job (classifying
`AgentThinking` / `AgentMessageDelta` / `BeginTyping` / `EndTyping` as internal) is now done
elsewhere by `isSubstantiveProviderOutput` (`provider-retry.mjs:34-50`) with different semantics.

**Suggested fix direction (not applied):** delete the export and the import, or wire it where the
classification is now duplicated.

---

## T5 — CLEARED: the wait heartbeat cannot suppress an end-turn report

I suspected `provider-wait-heartbeat` could set `yieldedAgentMessage` and thereby drop the end-turn
frame plus its notice. Measured false: `buildProviderWaitBeat` returns
`type: 'AgentThinking'` (`provider-wait-heartbeat.mjs:39-47`). It is also `RETRY_SAFE`/non-substantive
(`provider-retry.mjs:45`) and never becomes a `finalFrame`. Not a defect.

---

## T6 — CLEARED: end-turn followed by a provider message keeps `EndTurnToolFrame`

The `f90789d9` fix holds on the provider path. Probe: tool finalize, then the provider yields its
own non-phantom `AgentMessage`, then `Done`:

```
== 2 end-turn + provider AgentMessage ==
  emitted = [{"t":"EndTurnToolFrame","summary":"- Finished.","turnReport":true},
             {"t":"Done","status":"finalized"}]
```

The provider frame is merged into the final frame with `finalFrame.type` winning
(`agent-loop-state.mjs:218-235`). Not a defect. Note this is the *provider* path only — the scripted
path is T2 and does not merge through this code.

---

## T7 — CLEARED: a silent provider stream does not strand the turn in the loop

A provider yielding nothing produces no loop output at all (probe: `emitted = []`), and a pure
`LoopControl` break produces `Done{status:'break'}`. The dangling-placeholder recovery lives in the
route, not the loop: `agent-route-frame-plugin.mjs:487-500` detects
`hasDanglingResponsePlaceholder(responseFrameID)` and finalizes it as a visible error with a
coordinator notification. Restart hazard named and closed: nothing is silently lost, and the failure
surfaces. Not a defect.

---

## Environment note: HEAD drift during this lane (measured, not inferred)

Zav flagged an external writer dirtying this checkout. Measured resolution:

- At audit start (`2026-12-27T13:06:33-07:00`): `HEAD = d419671b`, porcelain **0 entries**.
- The earlier 16-to-19 file dirty set belongs to commit `d419671b`
  ("fix(todos): scope agent todo lists per session instead of per agent", 20 files,
  +227/−131) — that writer committed, and the tree is clean again.
- No S-finding from the server-core audit is invalidated: `d419671b` touches none of
  `bounded-json-body.mjs`, `plugin-registry.mjs`, `tool-background.mjs`, `create-server.mjs`,
  `server/index.mjs`, `docs/reference/configuration.md`, `frame-context-builder.mjs`, or the
  plugin route files. The one apparent match (`plugins/todo-focus-index/index.mjs`) came from a
  loose `index.mjs` alternative in my grep, not from a cited finding.
- S6 was re-measured at this HEAD: `plugin-registry.mjs` is still exactly **800** lines.

Audit identity for this report: porcelain 0 at both `13:06:33-07:00` and `13:09:06-07:00`, HEAD
`d419671b` throughout. `agent-loop-state.mjs` = 10,416 B / 300 lines (`fbd01b0a…`),
`agent-interface.mjs` = 20,207 B / 563 lines (`4a73aa94…`).

---

## What this report does NOT claim

- No browser or live-server verification was performed. `:3001` and `:3002` both serve commits
  older than this HEAD (audit S3), so no live behaviour was treated as evidence of current code.
- T1 was proven at the **loop** boundary (emitted frames + state), not by watching a real
  coordinator Inbox receive or fail to receive a notice.
- T2's user-visible consequence (Update card missing summary/Details) is taken from the contract
  recorded in `agent-loop-state.mjs:114-121` and `kikx-frame-item-helpers.mjs:136`; I did not
  render the frame in a browser.
- Not audited here: compaction interaction with turn restart, and the tool-execution seam, both
  covered by the server-core audit (S1–S10). This report adds only the loop-state surface that
  S8 left open.
