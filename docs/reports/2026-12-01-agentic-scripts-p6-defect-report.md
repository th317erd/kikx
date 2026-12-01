# Agentic scripts (P6) — defect report from adversarial testing

**Date:** 2026-12-01
**Tested at:** `kikx2` @ `67f32d15` (feature work first measured at `c16fd5b7`)
**Re-verified at:** `8910ce62` — all four defects below were re-measured against the
current `main` and are unchanged (see "Re-verification at HEAD" at the end). The four
owner dispositions in this report are approvals to fix; they are not yet implemented.
**Author:** Zav (testing lane — not the author of the feature)
**Scope:** the Script-Driven / AGIS feature as shipped in P6: compiler, IR validator,
registry templates, `script-set` / `next-step`, the event layer, the stall guard,
and the HTTP surface that can mutate agent records.

This report exists because the owner asked for a written defect list to hand to the
feature's author rather than having the fixes made in the testing lane. Four defects
are open. Everything below was **measured**, not inferred from reading source:
each item names the probe and the observed output.

---

## Summary

| # | Defect | Severity | Status |
|---|--------|----------|--------|
| 1 | `script-set` with custom AGIS text stores it but never compiles it — the feature goes silently inert behind a success response | **High** | Open |
| 2 | `PATCH /api/v1/agents/:id` replaces `behaviorScript` without recompiling — stale IR and stale program counter persist | **High** (latent today) | Open |
| 3 | The stall guard measures cumulative completed todos, so after the first acceptance it can never fire | **Medium** | Open |
| 4 | The remediation that defect 1's error message names is unreachable from the tool surface (`script-set` has no `ir` parameter) | **Medium** | Open |

Defect 4 is really a facet of defect 1 but is listed separately because it means the
error message actively misleads: it tells the agent to supply an IR that the schema
forbids.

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
