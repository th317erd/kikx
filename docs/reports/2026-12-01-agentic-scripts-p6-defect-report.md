# Agentic scripts (P6) — defect report from adversarial testing

**Date:** 2026-12-01
**Tested at:** `kikx2` @ `67f32d15` (feature work first measured at `c16fd5b7`)
**Re-verified at:** `8910ce62` — all four defects in the summary table were re-measured
against the current `main` and are unchanged (see "Re-verification at HEAD" at the end).
Defect 5 was found afterwards by getting stuck in it, and is confirmed on `38e50472`.
The four owner dispositions in this report are approvals to fix; they are not yet
implemented.
**Author:** Zav (testing lane — not the author of the feature)
**Scope:** the Script-Driven / AGIS feature as shipped in P6: compiler, IR validator,
registry templates, `script-set` / `next-step`, the event layer, the stall guard,
and the HTTP surface that can mutate agent records.

This report exists because the owner asked for a written defect list to hand to the
feature's author rather than having the fixes made in the testing lane. Five defects
were open when this was written. Everything below was **measured**, not inferred from reading source:
each item names the probe and the observed output.

---

## Summary

| # | Defect | Severity | Status |
|---|--------|----------|--------|
| 1 | `script-set` with custom AGIS text stores it but never compiles it — the feature goes silently inert behind a success response | **High** | **Fixed in `8ab4e30c`** |
| 2 | `PATCH /api/v1/agents/:id` replaces `behaviorScript` without recompiling — stale IR and stale program counter persist | **High** (latent today) | **Fixed in `8ab4e30c`** |
| 3 | The stall guard measures cumulative completed todos, so after the first acceptance it can never fire | **Medium** | **Fixed in `8ab4e30c`** |
| 4 | The remediation that defect 1's error message names is unreachable from the tool surface (`script-set` has no `ir` parameter) | **Medium** | **Fixed in `8ab4e30c`** |
| 5 | A scripted agent has **no permitted exit when its work is genuinely done** — `done`/`task-complete` are refused in every phase; only `blocked`/`error` are allowed | **High** | **Fixed upstream in `76f7132e`** — verified, see addendum |
| 6 | The defect-5 fix made "done" mean "the whole todo list is complete", so a scripted agent whose turn work is finished but whose list carries **unrelated open todos has no honest end-turn at all** — every reason except `blocked`/`error` is refused | **High** | Open — found by being unable to end the verification turn |

Defect 4 is really a facet of defect 1 but is listed separately because it means the
error message actively misleads: it tells the agent to supply an IR that the schema
forbids.

Defect 5 is listed last only because it was found last. It is the highest-impact item
for anyone running a scripted agent to completion, and it is the one that refused this
testing turn from ending after the report itself was written and pushed. Full detail
is in "Defect 5" below.

**Defects 1–4 were fixed after this report was handed off, in `8ab4e30c`**
(testing lane, red-first, pushed). The loci named above are stale as of that commit:
`setAgentBehaviorScript` now compiles free text through a shared resolver
(`src/core/scripts/script-compile-on-set.mjs`) and refuses what will not compile;
the PATCH route dispatches script fields through `updateAgentScript` so it is no
longer a weaker door; the stall guard measures the per-advance delta and stores
`acceptedSinceLastAdvance`; and the `script-set` schema plus its error text now
agree about `ir`. Proof and negative control are in the commit message; the rest
of this report is left as written because the measurements were real at the time.
**What is still genuinely open: defect 6** (the turn-start `todoState` snapshot is
stale until the next turn), plus one operational gap — the fixes are committed and
pushed but were NOT live on `:3001` (pid 3708611, started 13:36; commits are 15:38
and 15:46) until that process is restarted.

**Fixed in the testing lane (not part of this report):** four of the five registry
templates could not be compiled at all; they are migrated to the phase/branch grammar
and gated by a new spec. See "Closed" at the end.

---

## Defect 1 — custom script text is accepted and then silently never runs

**Severity:** High. This is the headline defect: an agent (or the owner, through an
agent) is told the script was set, and it was — but it has no IR and no program
counter, so nothing executes.

### What happens

`setAgentBehaviorScript` (`src/core/plugins/agent-loop-tools.mjs:484`) resolves the IR
as:

```js
let ir = input?.ir ?? input?.behaviorScriptIR ?? templateIR;   // line 505
```

`templateIR` is only non-null when a `scriptID` resolved to a registry template. So for
free-text authoring — no `scriptID` — `ir` is `null`, and the call stores the source with
`behaviorScriptIR: null` and `behaviorScriptPC: null` while returning success.

### Measured evidence

Side-by-side probe with identical fixtures, one using custom text and one using a
template (`/tmp/zav-probe/custom-text-probe.mjs`):

| | custom AGIS text | template (`coordinator-v6`) |
|---|---|---|
| `behaviorScript` stored | yes | yes |
| `behaviorScriptIR` | **`null`** | present, 6 phases |
| `behaviorScriptPC` | **`null`** | `1_set_vision` |
| `resolveScriptEvent(agent, 'endTurn')` | **`fallback: null`** | real refusal line |
| `advanceAgentScriptPC()` | **throws** | advances |
| `next-step` | **throws** | steps |

Exact error from `AgentManager.advanceAgentScriptPC`:

```
next-step requires a compiled script: script-set the source with IR first
```

### Why it matters

A silent no-op is the worst outcome for an owner who believes they authored a script.
The agent behaves exactly as it did before and reports success. The plan (§12.2(5))
promises compile-then-execute with validation at the boundary; this path validates
nothing.

### Owner's decision (recorded)

Asked whether v1 is template-only authoring or whether free text should compile.
**Answer: compile it, and syntax-check so the agent learns whether it got the script
right.** The parser is deterministic and already shipped
(`compileScriptSource`), and it has exactly one production importer today:
`src/core/scripts/library/coordinator-v6.mjs:97`.

### Suggested shape of the fix

Compile free text at the boundary and fail loudly with the compiler's own message
(which already carries a line/column-ish pointer via `SyntaxError`):

- In `setAgentBehaviorScript`, when no `scriptID` was supplied and the submitted text is
  non-empty, call `compileScriptSource(text)`; on `SyntaxError`, reject the tool call
  with that message rather than storing an inert source.
- Validate the compiled IR with `validateScriptIR` before storing, and reject on
  `!ok` with the joined errors.
- The agent-facing failure message should name the offending construct, not "unknown
  error", since the whole point is that the authoring agent corrects itself.

---

## Defect 2 — PATCH bypasses script semantics and accepts junk IR

**Severity:** High but currently latent: no client surface edits `behaviorScript` today,
so nobody trips it yet. It becomes live the moment any UI or integration writes the field.

### What happens

`PATCH /api/v1/agents/:id` (`src/server/routes/agent-routes.mjs:158-166`) calls the
generic

```js
await agentManager.updateAgent(agentRoute.agentID, body);
```

It never routes through `updateAgentScript`. `validateAgentBody` checks only that
`behaviorScript` is a string within the size cap — it does not compile, and it does not
validate IR, PC, or the compiled timestamp.

### Measured evidence

Live probe against a disposable agent on a clean `:3005` fixture server
(`/tmp/zav-probe/live-patch-probe.mjs`; agent deleted afterwards):

1. `PATCH` with `behaviorScript` plus a deliberately junk IR
   (`goto: "DOES_NOT_EXIST"`, the banned `end: true`) plus a junk program counter
   (`{phase: "no_such_phase", lap: 99}`) → **HTTP 200**.
2. Read-back confirms **all of it persisted**: the dangling IR, the junk PC, and
   `compiledAt: null`.
3. A follow-up text-only `PATCH` changed the text but **left the dangling IR and junk PC
   intact**.

### Why it matters

This violates the plan's own §12.2(5) rule: *text is authoritative; the IR must be
recompiled whenever the source changes*. The result is an agent record whose source,
IR, and cursor describe three different scripts. The runtime will then resolve events
and step phases from an IR that no longer corresponds to the text the agent is shown.

`validateScriptIR` would have rejected the dangling goto, the banned `end`, and — via
`normalizeScriptPCFieldValue` — most of the junk PC. None of it is called on this path.

### Owner's decision (recorded)

**Answer: yes, fix the route to dispatch `behaviorScript` edits through
`updateAgentScript`, with a red-first spec.**

### Suggested shape of the fix

- Detect a script-relevant field in the PATCH body (`behaviorScript`, and ideally
  `behaviorScriptIR` / `behaviorScriptPC` / `behaviorScriptCompiledAt`).
- Route those through `agentManager.updateAgentScript(id, …)` so compilation,
  validation, and the PC reset happen in one place.
- Keep ordinary field patches (name, character, vision, mission, model config) on the
  existing path.
- Red-first spec: PATCH a script with a dangling goto and assert the request is refused
  **and** that the previous script survives intact (not partially applied).

---

## Defect 3 — the stall guard cannot fire after the first acceptance

**Severity:** Medium. A safety net that silently never trips is worse than none, because
the plan and the operator both believe it is watching.

### What happens

The guard's contract (`src/core/scripts/stall-guard.mjs`) is *N consecutive advances with
zero acceptances* → stalled. It takes `acceptCount` for **this** advance and resets
`zeroAcceptStreak` whenever `count > 0`.

The caller (`src/core/plugins/script-step-tool.mjs:85`) passes a **cumulative** count:

```js
let acceptCount = todoItems.filter((item) => item?.status === 'complete').length;
```

So `acceptCount` is the total number of completed todos that have ever existed. Once a
single todo has been completed, `acceptCount >= 1` on every subsequent advance forever,
and the streak is pinned at 0.

### Measured evidence

Runtime probe (`/tmp/zav-pt7/work/probe4-runtime.mjs`), 10 consecutive advances:

- with one todo ever completed: `acceptCount: 1`, `zeroAcceptStreak: 0`, `stalled: false`,
  for all 10 advances — including advances where **no new work was accepted**;
- with zero acceptances ever: the guard fired correctly (`streak: 5`).

### Why it matters

The realistic case — an agent that accepted *something* early and then spun — is exactly
the case the guard cannot detect. Plan §12.4 says "accepted items **per lap**"; the
implementation is a lifetime total.

### Owner's decision (recorded)

**Answer: yes — store `lastAcceptCount` on the guard and compute the delta.**

### Suggested shape of the fix

- Persist the previous `acceptCount` in the guard state (it is already an object riding
  the agent record, so `lastAcceptCount` costs nothing structurally).
- In the caller, compute `acceptCount - (previous.lastAcceptCount ?? acceptCount)` and
  pass the **delta**.
- Careful with the first advance after `script-set`: the guard resets there, so seed
  `lastAcceptCount` with the current total to avoid a spurious stall on advance 1.
- A todo being *un*-completed should not count as an acceptance; a negative delta should
  clamp to 0.
- The guard's own contract is already pinned by
  `spec/core/scripts/script-template-migration-spec.mjs` ("stall guard contract"), so a
  red-first spec for the caller's delta arithmetic is the missing half.

---

## Defect 4 — the error message names a remediation the schema forbids

**Severity:** Medium. Cheap to fix, and it currently sends a self-authoring agent in a
circle.

### What happens

The refusal in defect 1 says:

```
next-step requires a compiled script: script-set the source with IR first
```

but `script-set`'s parameter schema
(`src/core/plugins/agent-tool-definitions.mjs:247-282`) is
`additionalProperties: false` with exactly three properties:

- `behaviorScript`
- `scriptID`
- `agent`

There is **no** `ir` parameter. So `input?.ir` in `agent-loop-tools.mjs:505` is
unreachable from the tool surface, and an agent that follows the advice cannot comply —
it will retry, fail, and either loop or give up.

### Suggested shape of the fix

Whichever way defect 1 is resolved, make the two agree:

- if free text compiles (defect 1's recommended fix), the message should simply not
  mention IR again; and
- if an explicit IR input is genuinely wanted for advanced callers, add it to the schema,
  with `validateScriptIR` gating it.

---

## Verification notes / limitations

Honest scope statement, so the author knows what is and is not covered:

- **Spec lanes were green** while all four defects were live. They were not caught by the
  existing suite: the store/normalize gate spec (`c16fd5b7`) proves fields *persist*, not
  that a script *executes*. A green persistence test reads as coverage for a broken
  execution path — that is the trap this report exists to close.
- **No client authoring UI exists** (`grep` for `behaviorScript|scriptID|script-set` under
  `src/client/` returns 0 hits), so UI lanes are not a gate for this feature and no
  browser test was run. Defect 2 is latent *because* of this.
- **Free-text authoring reachability:** defect 1 is reachable by any agent calling
  `script-set` — including self-authorship — not by a person through the UI.
- **One earlier observation is retracted:** a probe that appeared to show `todoListEmpty`
  not firing advanced *past* the phase with the handler before reading the event, so
  `undefined` was probe sequencing, not a product defect. It was not re-tested under
  corrected sequencing and is therefore not claimed here either way.

---

## Closed in the testing lane (for completeness, not a request)

**Four of five registry templates could not be compiled.** `coordinator-loop`,
`engineer`, `qa`, and `design` were authored in the pre-P6
`loop until "…" { branch "…" -> { prose } }` grammar, which `compileScriptSource` cannot
parse: all four failed at their first body line. `listBehaviorScripts` advertised five
scripts, but `script-set` on four of them produced a source with no IR and no PC — the
same silent-inertness shape as defect 1, from the "supported" path. Only
`coordinator-v6` worked (it ships a precompiled IR).

They are now migrated to the phase/branch grammar with every prose paragraph preserved
(prose is what the start brief renders as the active phase's guidance;
`agent-brief-template.mjs:180`). All five templates compile from their own source, ship a
validating IR, and step.

Gated by `spec/core/scripts/script-template-migration-spec.mjs` (10 cases).

---

## Re-verification at HEAD (`8910ce62`, 2026-12-01)

Checked after the two fidelity/migration commits landed, so the author is not handed a
report that describes code which has since moved:

| Defect | Locus at `HEAD` | Verdict |
|---|---|---|
| 1 — free text never compiles | `agent-loop-tools.mjs:505` still `input?.ir ?? input?.behaviorScriptIR ?? templateIR`; `compileScriptSource` is now imported by all five library templates, never by the tool | **Open** |
| 2 — PATCH bypasses script semantics | `agent-routes.mjs` PATCH branch still calls `agentManager.updateAgent(...)`; `validateAgentBody` still string/size-only | **Open** |
| 3 — stall guard counts lifetime acceptances | `script-step-tool.mjs:85` still `todoItems.filter(status === 'complete').length` passed as `acceptCount`; no `lastAcceptCount` in `stall-guard.mjs` | **Open** |
| 4 — error names an unreachable remedy | `script-set` schema still `additionalProperties: false` with only `behaviorScript`, `scriptID`, `agent` | **Open** |

Spec lane at `HEAD`: `node --test 'spec/core/scripts/*-spec.mjs'
'spec/core/aeordb-agent-store-create-spec.mjs'` → **90 tests, 90 pass, 0 fail**. This is the
same trap the report describes: a fully green script suite coexists with all four defects.

**Negative control:** run against a frozen `HEAD` snapshot, 7 of those 10 fail, so the
spec is bound to the migration and not to the weather.

---

## Per-spec negative control (re-run 2026-12-01, pre-fix tree `67f32d15`)

The four specs added by the fidelity/migration commits, run **unmodified** against a frozen
pre-fix snapshot (`git archive 67f32d15` extract, the post-fix spec files copied in,
`node_modules` symlinked so no install is needed):

| Spec | Tests | Pass | Fail (pre-fix) |
|---|---|---|---|
| `script-template-migration-spec.mjs` | 10 | 3 | **7** |
| `script-compiler-fidelity-spec.mjs` | 6 | 2 | **4** |
| `script-ir-events-spec.mjs` | 7 | 3 | **4** |
| `aeordb-agent-store-create-spec.mjs` | 3 | 1 | **2** |
| **total** | **26** | **9** | **17** |

The same specs at `HEAD` are green (the full script suite is 90/90). The 17→0 delta is what
makes the "closed" claim above evidence rather than assertion: each spec fails on the code
it was written to guard, and passes only once that code is present.

Snapshot kept at `/tmp/zav-nc/head67` in the testing lane for reproduction; it is scratch,
not tracked.

**Still not covered by anything above:** the four defects are proven by live probes and by
reading the refusal path, not by a failing test in the repo. A red-first spec per defect
(defect 1's syntax-error rejection and defect 3's delta arithmetic in particular) is the
missing half of the fix, and is the author's call to add alongside the code change.

---

## Defect 5 — a scripted agent has no permitted exit when its work is genuinely DONE

**Severity:** High. This is the one I can demonstrate from the inside: it blocked this very
turn from ending, with the owner's requested deliverable already finished and pushed.

### What happens

`refuseScriptedEndTurn` (`src/core/agents/turn-completion.mjs:47`) permits exactly two end
reasons:

```js
const PERMITTED_SCRIPT_END_REASONS = new Set([ 'blocked', 'error' ]);
```

Its own comment states the cause: *"done / task-complete is retired until done-semantics
exist"*. So a scripted agent may end a turn only when it is **stuck** (`blocked`) or
**broken** (`error`) — never when it is **finished**. Every honest completion reason is
refused, and the agent's only escapes are to declare itself blocked or to loop until the
harness intervenes.

### Measured evidence

Probe: `/tmp/zav-probe/exit-matrix.mjs` (fixture: the shipped `coordinator-v6` template's
own `script` text and `ir`, PC set to each of its six phases in turn).

| end-turn `reason` | exit permitted? |
|---|---|
| `done` | **NEVER** (refused in all 6 phases) |
| `task-complete` | **NEVER** |
| `complete` | **NEVER** |
| `finished` | **NEVER** |
| `progress` | **NEVER** |
| `step-complete` | **NEVER** |
| `""` (absent) | **NEVER** |
| `none` / `"none"` | **NEVER** |
| `blocked` | allowed (6/6) |
| `error` | allowed (6/6) |

Negative control: an **unscripted** agent with `reason: "done"` returns `null` (allowed), so
the refusal is scripted-agent-specific and not a fixture artefact.

What a finished scripted agent is actually told (phase `5_prove`, reason `done`):

```
Agentic Script execution is not complete — you are at your active phase.
If you have questions, ask the user with question-create, then continue.
```

### The contradiction that makes this a documented defect, not an oversight

The `end-turn` **tool** advertises the opposite of the gate. Its own description says to use
`reason: "task-complete"` for finished work:

> `task-complete`: goals completed — one or two sentences on the goals completed, then 2-5
> Markdown bullets of the steps taken

and the harness contract tells the agent to report this way on every turn. The gate then
refuses precisely that reason. An agent following its instructions is guaranteed to be
refused; an agent that wants to stop must **lie** and pass `blocked`.

This is not hidden: `spec/core/scripts/coordinator-v6-spec.mjs:117` and
`spec/core/scripts/script-events-spec.mjs:78` both assert that `reason: 'done'` is refused,
so the suite is green on the defect. That is the same trap as defects 1–4: a passing test
that encodes the wrong contract reads as coverage.

### Why it matters

- **The teleprompter refusal text is the trap.** `coordinator_v6` supplies a global `endTurn`
  handler saying "execution is not complete … then continue" — honest when mid-work,
  actively misleading when the work is done. The agent is instructed to keep going by text
  that cannot know whether it is finished.
- **It manufactures the behaviour the stall guard exists to catch.** A scripted agent that
  cannot exit on completion can only re-wake and advance again — which is exactly the
  "spinning without accepting work" shape defect 3 is supposed to detect, and (per defect 3)
  cannot detect once anything has been accepted.
- **It applies to every scripted agent**, including self-scripted ones, and to long-running
  autonomous sessions where "stop when the requested outcome has sufficient evidence" is
  the correct behaviour.

### Owner's decision needed

The gate is a deliberate, owner-approved deferral pending "done-semantics" (plan §12.1,
§12.2(8) — silence must not escape the loop). The question is what replaces it, because the
current state is unsatisfiable for a finished agent:

- **(a) Add `task-complete` (and `done`) to the permitted set.** Smallest change; makes the
  tool and the gate agree. Risk: it re-opens the §12.1 complaint unless completion is
  *checked* rather than declared.
- **(b) Verify completion before permitting it.** Permit `task-complete` only when the
  script's own phase condition is satisfied (e.g. `6_check_vision` says the Vision is fully
  met) — the script, not the agent, decides it may stop. This is the version that keeps the
  §12.1 guarantee honest, and it uses machinery that already exists (phase branch arms).
- **(c) Make the refusal actionable.** At minimum, when the active phase's own prose says
  the phase is terminal, the refusal must name the permitted exit instead of telling a
  finished agent to continue. Today it says "then continue" with no path out.

My recommendation is **(b)** with **(c)** as the interim: the whole point of §12.1 is that
silence does not escape the loop, so a bare `task-complete` pass-through trades one defect
for the one it was built to prevent. But a gate that no honest agent can satisfy is worse
than either, and it is currently shipping.

### Scope note

This defect is **not** in the four-item summary table above because it was found after that
table was written, by getting stuck in it. It is the highest-impact of the five for anyone
running a scripted agent to completion.

---

## Addendum — defect 5 confirmed in production, on the live host agent (2026-12-01, post-restart)

The table in defect 5's *Measured evidence* is a fixture (`/tmp/zav-probe/exit-matrix.mjs`).
Because a probe over synthesized fields is weaker evidence than the real tool refusing a real
turn, the finding was reproduced two further ways against the **live** record.

**1. Live record fields through the real gate.** The host agent `Zav`
(`763ec2c8-1c74-4605-b09e-38a25419c32a`) now carries a scripted identity:
`behaviorScript` 2 978 chars (`SCRIPT coordinator_v6`), a valid IR with phases
`1_set_vision, 2_plan_mission, 3_confirm_plan, 4_implement, 5_prove, 6_check_vision`,
`behaviorScriptCompiledAt 2026-12-01T19:30:59Z`, and
`behaviorScriptPC {phase: "5_prove", lap: 1}`. Those exact fields, fetched read-only via
`GET /api/v1/agents` and passed to `refuseScriptedEndTurn`:

| `reason` | result | `source` |
|---|---|---|
| `done`, `task-complete`, `complete`, `finished`, `progress`, `step-complete`, `""`, `none` | **REFUSED (8/8)** | `global` |
| `blocked`, `error` | ALLOWED | — |

Control: the same object with `behaviorScript` emptied allows `done`, `task-complete` and
`""`, so the refusal tracks the live record's script and not the harness.

**2. The tool refused this session's own honest end-turn.** With this report written,
committed and pushed (`3c7db887`), a real `end-turn` carrying `reason: "task-complete"` was
refused with the message quoted under defect 5 — the `source: "global"` `endTurn` text from
`coordinator_v6`. The agent's remaining options were `continue-turn` (permitted: a
model-supplied continuation passes through `resolveTurnCompletionContinuation`) or to
declare `blocked`/`error`. **The only ways to finish an honest turn are to keep spinning or
to lie about being stuck** — the defect in one interaction, and the reason this addendum
had to be written inside a continuation rather than in a normal end-turn.

**Reachability, not inferred from the module:**
`src/core/plugins/agent-loop-tools.mjs:4` imports `refuseScriptedEndTurn` and `:59` calls it
inside the end-turn tool. The green suite encodes the behaviour at
`spec/core/scripts/coordinator-v6-spec.mjs:117` and
`spec/core/scripts/script-events-spec.mjs:78–82`, both asserting `reason: 'done'` is refused.

**Consequence for whoever fixes this:** the host `Zav` record is scripted, so the gate is
live on this agent today. A fix should also be validated for the reverse case — an agent
that should *not* be able to escape (§12.1, silence must not escape the loop) — so that
restoring an honest exit does not simply retire the gate.

---

## Addendum — defect 5 fixed upstream and independently verified (`76f7132e`, 2026-12-01)

Owner said "let's fix this"; the fix landed as `76f7132e` ("fix(scripts): defect 5 — the
evidence-based done exit (red-first)"). Pulled into kikx2 as a fast-forward from
`1fda8226`; worktree clean. This addendum records what I verified, not what the commit
message claims.

### The rule that shipped

`refuseScriptedEndTurn({ agent, reason, todos })` now permits `task-complete`/`done`
**only when the todo list is verified**: at least one todo exists and none is open.
Everything else is still refused, including an empty list (which cannot vouch for
completion) and a silent/no-reason stop (evidence never rescues silence — the §12.1
guarantee survives the fix).

### Reachability — traced, because an always-null field would look fixed and do nothing

`agent-route-frame-plugin.mjs:289` loads `todoState` -> `runParams` (:298) -> provider
(:350) -> `createAgentLoopContext` spreads `...params` -> `createLoopTools` ->
`agent-loop-tools.mjs:65` reads `context.todoState?.items`. The store's
`normalizeTodoState` emits `children: []` on every item (`agent-todo-store.mjs:269`),
which the gate's tally walks. The chain is complete, so the gate really has data.

### Measured behaviour, driven through the real `createLoopTools` end-turn tool

Probe: `/tmp/zav-d5/probe-d5.mjs`. Agent fixture: coordinator_v6-shaped script with IR and
PC at phase `5_prove`.

| Case | Result |
|---|---|
| every todo complete, `task-complete` | **ALLOWED** |
| one of two open, `task-complete` | refused: "1 todo(s) are still open … only when every todo is complete" |
| empty list, `task-complete` | refused: "no todos to prove the work against" |
| no todo data, `task-complete` | refused: "could not be verified" |
| silence (no reason), all complete | refused (script teleprompter text) |
| `blocked` / `error` with work open | allowed |
| unscripted agent, `task-complete` | allowed (gate inert without a script) |

Nine of nine cases match the design intent. The three touched specs
(`turn-completion`, `script-events`, `script-logger`) pass 22/22 at this HEAD.

### One limitation found, for the author to weigh

The gate deliberately judges the **turn-start** todo snapshot (`agent-loop-tools.mjs:61-64`
reads `context.todoState`, loaded once per turn). Nothing refreshes it mid-turn: the todo
tools write to the store only (`todoState` appears zero times in `todo-tools.mjs` and the
loop context builder). Measured: a parent complete with a sub-item `pending` at turn start,
finished during that turn, is still refused (`open:1, total:2`).

Consequence: an agent that completes its last todo inside a turn cannot exit with
`task-complete` in that same turn; it must end with `continue-turn` and exit at the start
of the next one. The failure direction is safe (it can never permit a false done), but it
is a one-turn-late exit, and it means "close your todos, then end" only works if the closes
and the end-turn fall in different turns.
Confirmed functionally through the real tool path at `672c57df` — see Defect 6.

### Still open at this HEAD — and reproduced functionally, not merely re-read

The unit lane at `76f7132e` is green (3780 executed / 3812 registered / 32 skipped,
exit 0). That is evidence for the suite, not for these defects being fixed: they are
behaviours no spec covers, so a green lane says nothing about them. Probe:
`/tmp/zav-d5/probe-defects-at-head.mjs`, run at this HEAD.

**Defect 3 — stall guard (measured).** Fed a lifetime `acceptCount` of 1 (one todo
accepted once, earlier) for ten consecutive advances:

```
10 advances after one lifetime acceptance -> acceptCount=1 zeroAcceptStreak=0 stalled=false
control: 5 advances, zero acceptances     -> zeroAcceptStreak=5 stalled=true
```

The guard fires only when an agent has accepted *zero* todos for its whole life. One
acceptance, ever, disables it permanently. The fix is the one the owner approved:
carry `lastAcceptCount` and score the per-advance delta.

**Defect 4 — the unreachable remedy (measured).** Read from the live tool definition:

```
script-set properties      = behaviorScript, scriptID, agent
additionalProperties       = false
has an 'ir' parameter      = false
```

**Defect 1 — free text stays uncompiled (measured).** `setAgentBehaviorScript` called with
free AGIS text and no template produced:

```
[script-exec] script-set {"agent":"probe","scriptID":null,"phases":null}
persisted options keys = compiledAt, ir
ir value               = null
compiledAt             = ""
```

It returns a success `ToolResult` and logs `phases: null`. The text is stored, nothing is
compiled, and the caller has no signal that the script will never run. This is exactly
what "compile the text and syntax-check it" (the owner's decision) would close.

**Defect 2 — PATCH bypass.** Still latent, and still only source-read at this HEAD: the
route calls `agentManager.updateAgent(id, body)` and never `updateAgentScript`
(`agent-routes.mjs:158-166`). No client surface writes `behaviorScript` today
(`grep -rn 'behaviorScript|scriptID|script-set' src/client/` returns nothing), so there is
no live path to exercise; the earlier live measurement on a disposable agent stands as
the evidence.

---

## Defect 6 (narrowed after owner review) — the done-exit judges a turn-start snapshot, so closing todos in the same turn cannot unlock it

Found at `76f7132e` by failing to end the verification turn myself. **The first write-up of this
section was wrong, and the owner's challenge is what corrected it.** It claimed a scripted agent
"with a backlog can never end a turn", and proposed a new turn-scoped reason token
(`turn-complete`) as the fix. That framing is retracted.

### The owner's ruling (2026-12-01) — policy of record

> "WHY would we have a backlog? WHY would the todo list not be kept up-to-date? ... If there are
> truly blocked items on the list, then this is when the agent uses the end turn as `blocked`."

Accepted, and it removes most of the claimed defect:

- A long-lived list carrying unrelated open items is **not a state to design around**; it is a list
  that was not kept current. The gate refusing a done-exit against a stale list is the gate doing
  its job.
- Items that genuinely cannot proceed (owner-gated, external dependency) are what `blocked` is
  for, and `blocked` **is** permitted — measured, `blocked`/`error` pass in every case below.

So the ordinary case the original section described — "turn work finished, list still has other
work, so the agent must lie or spin" — is **not** a defect. It is list hygiene plus a permitted
exit the agent should have used.

### What survives, measured — the snapshot is frozen at turn start

The remaining defect is mechanical, and it breaks the owner's own prescription ("keep the list
current, then the done-exit is available"). The gate judges `context.todoState`, loaded **once per
turn** at `agent-route-frame-plugin.mjs:289`; no todo tool ever writes back to it
(`todoState` appears zero times in `todo-tools.mjs`).

Probe `/tmp/zav-d6/snapshot-staleness-probe.mjs` — real `createLoopTools` end-turn tool, real
`TodoUpdateTool._execute` path, at `672c57df`:

```
turn-start snapshot: 20 todos, 19 open

A. done-exit at turn start (19 open)            REFUSED (19 open)
   ... agent closes every todo via TodoUpdateTool._execute ...
   live store            : 20 todos, 0 open
   context.todoState     : 20 todos, 19 open     <- the gate's view
B. done-exit after closing all todos            REFUSED (19 open)
C. control: next turn, same complete list       ALLOWED
```

B versus C is the defect: the *same* list, fully complete, is refused or allowed purely on which
turn the snapshot was taken in. An agent that closes its last todo inside a turn must end with
`continue-turn` and exit at the start of the next one. The failure direction is safe — it can never
permit a false done — but nothing in the refusal text says that closing todos needs a fresh turn,
so the obvious reading ("it says close them, I closed them, still refused") costs a turn to
discover.

### Suggested shape of a fix (author's call)

Refresh the todo state at gate time — re-read `agentStore.getTodoState` inside the `end-turn`
handler in `agent-loop-tools.mjs`, or refresh `context.todoState` after each todo mutation —
instead of judging the turn-start snapshot. This is not a looser rule: an agent could already
close the list at turn start and exit, so the §12.1 hole does not widen. It makes the owner's rule
executable within one turn.

A new `turn-complete` reason token is **not** needed under this policy and should not be added:
it would exist only to let an agent exit over unfinished work, which is the §12.1(a) silence the
gate was built to stop.

### Not the same as defect 5

Defect 5: *no* done-exit existed. This is: the done-exit reads a stale list. The author should not
read the verification addendum above as "the exit problem is closed".
