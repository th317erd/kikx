# Importance grading & small-window stripping — what exists, what doesn't

Owner said (2026-12-05): *"The internal prompting currently already has 'grading' for the
importance of instructions. The compaction also groups information by importance. The reason:
so we can STRIP lower importance items for models with smaller context windows. Please go look.
It is all too possible that the _stripping_ part was never properly implemented."*

## 1. The grading and stripping ARE implemented (owner is right)

Plan: `docs/history/plans/completed/kikx-prompt-compression.md`
- **D6 (RATIFIED)** — summary prioritised into sections, stored as JSON, "so it can later be
  filtered to the most important sections for smaller bots (e.g. Gemma)".
- **P7** — `content.summaryJSON` with `{high,medium,low,unstructured}`;
  `selectCompactionLevels(window)` drops low/medium for small windows; providers pass the
  resolved window. Recorded STATUS: done.

Code path (all verified present and wired):
- `agent-compaction-template.mjs:20` — instructs exactly three sections, tagged `[high]`,
  `[medium]`, `[low]`, in that order.
- `compaction-summary.mjs:86` `selectCompactionLevels(window)` —
  `<16384` → `[high]` only; `<65536` → `[high,medium]`; else all three.
- `compaction-summary.mjs:59` `renderCompactionSections` renders only allowed levels.
- `frame-type-base.mjs:224` `_compactionTurn` renders the stripped projection.
- `agent-model-context.mjs:119` `selectCompactionLevels(resolveContextWindowTokens(params))`
  → passed per frame at `:147`.
- **Reachable in production**: `kikx-plugin-ollama/index.mjs:195`
  (`params = {...params, contextWindow: this.resolveContextWindow(params)}` then
  `buildModelMessages`) and `kikx-plugin-codex/index.mjs:224` do the same.

So "grading" + "strip for small windows" is real, not vapour.

## 2. Measured against the live corpus (119 complete passes)

`psql $ORG_AEOR_KIKX_DATABASE_URL`, `/kikx/sessions/.../CompactionFrame` documents:

| metric | value |
|---|---|
| total CompactionFrame docs | 124 |
| status = complete | 119 |
| tagged (structured sections) | 114 |
| untagged (`unstructured: true`) | 5 |
| with non-empty `[low]` | 111 |
| with non-empty `[medium]` | 111 |
| median summary chars (tagged) | 13,356 |
| median `[high]` chars | 9,024 |
| median `[medium]` chars | 2,560 |
| median `[low]` chars | 1,766 |

The summariser obeys the format 114/119 of the time, and 111 passes actually carry
strippable low/medium content. The grading is real in practice, not just in theory.

What stripping buys, measured through `frameToModelTurn` at the real median shape:

| window | levels kept | chars sent | chars charged by trigger |
|---|---|---|---|
| 8,192 | high | 9,086 | 13,630 |
| 32,768 | high+medium | 11,731 | 13,630 |
| 65,536 | high+medium+low | 13,542 | 13,630 |

→ **31.9% smaller at 8k, 12.7% smaller at 16k–48k, ~0% at 65k+.**

## 3. The gap the owner suspected — stripping is right, but it cannot do the job
### 3a. Tool schemas are never stripped or counted (this is the real "not implemented" part)

The owner's premise was about *lower-importance items* being stripped for small windows. Only
compaction-summary sections are graded. Measured:

| item | tokens | window-graded? |
|---|---|---|
| tool schemas (non-coordinator, 9 tools) | 2,974 | **no** |
| tool schemas (coordinator, 10 tools) | 3,217 | **no** |
| system invariants | 1,054 | no |
| communication contract | 623 | no |
| AGIS precepts | 374 | **no** |

`createLoopToolDefinitions` → `shouldExposeLoopTool` filters ONLY by `isCoordinator`
(route/session-control/session-merge). It has no window argument at all. Tool exposure is a
role decision, never a budget decision.

So on a 32k window a bot sends ~3.2k tokens of schema it may not be able to use, and the
system prompt is a further ~2k that is also never graded.

### 3b. The trigger charges the FULL summary regardless of window

`serializeFrameForContext(cmp)` takes no `levels` and returns `content.summary` verbatim.
`countFrameTokens` therefore charges 13,630 chars even when the provider will only be sent
9,086. **The estimator and the provider disagree by up to 449 tokens per pass.**

Consequence: stripping reduces what is *sent* but never reduces what the trigger *believes*.
It cannot by itself make a small window fall back under 30%.

## 4. Correction to my own earlier numbers (the question I asked was wrong)

I asked the owner with "11,268 tokens of tool schema" and "trigger permanently true up to ~71k".
Both assumed a 60-tool agent and assumed schemas are counted. Production counts neither.

Actual production values:
- `estimateRequestOverheadTokens` = **4,854** tokens (system + Brief B; excludes schemas).
- `KIKX_CONTEXT_PROMPT_RESERVE_TOKENS` default = **8,000**, no override in env or config store.
- **Permanent-trigger band ends at W = 35,328, not ~71k.**

## 5. CORRECTED — there is no double-charge; the real defect is an under-count

This section previously claimed "the same fixed cost is charged twice". **That was wrong** and
is retracted here rather than deleted, per this lane's rule.

`hardLimit = window - baseReserveTokens` puts the 8,000 reserve in the **denominator only**.
`contextTokens = frames + usageOverheadTokens` puts the 4,852 overhead in the **numerator
only**. The two do not overlap: the invariant enforced is

    frames + overhead + reserve <= window

which is correct, and is exactly the headroom a request needs. Nothing is counted twice. My
arithmetic ("12,854 = 39.2% of a 32k window") added a numerator to a denominator and called
the sum a cost.

**The genuine defects, measured:**

| # | defect | direction | measured |
|---|---|---|---|
| A | tool schemas counted in neither term | trigger fires **late** | 2,974 tokens (9 tools) / 3,217 (10) absent from the 4,852 |
| B | a pass can re-trigger on its own unchanged summary | unbounded churn | fixed in the working tree |

Standing instruction content is **not** a separate ungraded cost: `SYSTEM_INVARIANT_LINES`
(1,048) + `COMMUNICATION_CONTRACT_LINES` (614) are spliced into `DEFAULT_SESSION_SYSTEM_PROMPT`
(`agent-model-context.mjs:32-34`), and `AGIS_PRECEPTS_LINES` (369) + `STANDARD_TOOL_NOTES_LINES`
(788) + `STANDARD_BEHAVIOR_LINES` (188) are spliced into Brief A
(`agent-brief-template.mjs:115,213,215`). All 3,007 tokens are therefore already inside the
4,852 overhead. They are ungraded, but they are not uncounted.

## 6. Defect B (unchanged, already fixed in the working tree)

`selectCompactionWindow` returned the previous summary as its only candidate for ever.
Fix in the working tree: `hasNewContent` guard + `shouldCompact` requires it. 138/138 in
`spec/core/compaction/*-spec.mjs`. Uncommitted, red-first proven with a negative control.

## 7. Honest position

- Grading: **built and working** (114/119 tagged, 111 with strippable content).
- Stripping for small windows: **built and reachable**, saves 12.7% at 32k / 31.9% at 8k.
- Stripping tools and system prompt by importance/affordability: **NOT built**, and it is the
  part that actually decides whether a small window can get under 30%.
- My earlier Defect A framing overstated the band (71k → 35,328) by assuming an
  un-built tool budget. The "double-charge" I substituted for it **does not exist**
  (section 5). The real defect is the opposite: tool schemas are un-counted, so the
  trigger fires late on tool-heavy agents.
- Not built, and the only part that blocks 30% on a small window: **graded/affordable
  tool exposure**. `AGENT_TOOL_DEFINITIONS` entries carry no `level` field, and
  `shouldExposeLoopTool` takes no window.

## 9. IMPLEMENTED 2026-12-05 — (1) the reserve and the overhead no longer budget the same material

Owner ruling: *"1) Yes, 2) Yes"* — fix the accounting now, then grade the tools.

**Read this with section 5, which retracts the "double-charge" label and stands.** The two
sections described one measurement from two directions and are reconciled here rather than
left looking contradictory:

- **Section 5 is right about the arithmetic.** `frames + overhead + reserve <= window` was
  self-consistent; nothing was literally subtracted twice, and the "12,854 = 39.2%" figure
  did add a numerator to a denominator.
- **This section is right about the budget.** The reserve's own comment
  (`frame-context-builder.mjs:24-26`) names what it covers — "system prompt, start brief,
  tool-schema headroom and the output reserve" — and `estimateRequestOverheadTokens`
  measures the first two. So the same material was budgeted twice *by intent*, and the
  window paid for the system prompt and brief whether or not they had already been measured.
  On a 32k window that withheld 12,854 tokens of the 32,768 before a single frame of
  history.

What landed is therefore not a bug fix for a subtraction error but a simplification of two
budgets into one floor on total fixed cost. The defect name in the commit subject
("count fixed request cost once, not twice") describes the behaviour, not a proven
double-subtraction; section 5's retraction of the stronger claim is the accurate one.

Where the two budgets came from is a contradiction inside the ratified plan itself
(`docs/history/plans/completed/kikx-compaction.md:162-163`), which states **both**
`hardLimit = smallestWindow - baseReserve` **and** "count the full projected request (system +
Brief A + tools + message + history)". The first sentence prices the prompt by subtraction and
the second prices it by addition, and each was implemented where it was written. That is the
origin of the double budgeting — two instructions, one charge each — not a single arithmetic
slip.

The fix, in `frame-context-builder.mjs` `build()`:

    reserveRemainderTokens = max(0, baseReserveTokens - usageOverheadTokens)
    hardLimit              = contextWindowTokens - reserveRemainderTokens

The reserve is now a **floor on total fixed cost**, not an addition to measured cost: a measured
overhead consumes it, and only the unmeasured remainder (output room, and tool schemas while
still uncounted) is withheld from the window. With no overhead supplied the full 8,000 applies,
so no caller loses its safety margin.

**Proof — red first, negative control, then lane:**
- New `spec/core/compaction/overhead-double-charge-spec.mjs`, 6 tests.
- With the fix: **6/6 pass**. With only the source hunk reverted (spec kept): **5 fail / 1 pass**.
  The one that stays green is the deliberate control "a genuinely full history still compacts",
  which proves the change suppresses a false trigger rather than suppressing compaction.
- Full compaction lane: **144/144 pass** (`node --test spec/core/compaction/*-spec.mjs`).

**Five pre-existing specs had to be re-based, and why** — each was calibrated on the retired
arithmetic, not on behaviour that changed:
| spec | old fixture | why it broke | new fixture |
|---|---|---|---|
| `compaction-resilience-spec` mixed fleet | `availableTokens === 32768-8000` while passing 20,000 overhead | with the fix the overhead consumes the reserve, so the line is the full window | `=== 32768` |
| `compaction-resilience-spec` (x2), `-failure-spec` (x2) hard-limit trims | 30,000 overhead on a 32k window | 30,010 < 32,768 now fits, so the trim path was no longer reached | 40,000 (above the window) |
| `frame-context-builder-spec` overhead-toward-trigger | 120-token window, 20-token reserve | reserve alone was the whole budget, so "no-overhead" compaction compared against an unreachable 70 | 1,000-token window; 660 crosses, 20 stays inside the reserve |

Note the old hard-limit fixtures were **unsatisfiable by construction**: a 24,768 budget against
a 30,000-token request can never be met by trimming, so raising the overhead is strictly more
honest, not a weakening.

**Not yet verified:** the full unit lane, and any real-model observation of the new trigger line.

## 10. IMPLEMENTED 2026-12-05 — (2) the tools are graded and counted

Owner ruling: *"1) Yes, 2) Yes"*. Section 3 named the gap: only the compaction summary was
graded; tool schemas were neither graded nor counted, so `shouldExposeLoopTool` filtered on
`isCoordinator` alone and a small window could not shed them.

**Measured inventory** (from the real `createLoopToolDefinitions`, chars/4 — the estimator core
already uses for messages):

| definition | tokens | grade |
|---|---|---|
| `end-turn` | 867 | high |
| `script-set` | 480 | medium |
| `progress` | 423 | high |
| `continue-turn` | 382 | high |
| `next-step` | 257 | medium |
| `route` (coordinator only) | 243 | medium |
| `set-character` | 225 | medium |
| `script-get` | 148 | medium |
| `help` | 103 | low |
| `stop` | 88 | high |
| **ordinary bot, 9 tools** | **2,973** | 1,760 high / 1,110 medium / 103 low |
| **coordinator, 10 tools** | **3,216** | 1,760 high / 1,353 medium / 103 low |

**What selection actually does**, measured through the production `createLoopToolDefinitions`
on 2026-12-05 — a selection table, not a restatement of the formula:

| window | budget (5%) | kept | schema tokens | dropped |
|---|---|---|---|---|
| 4,096 | 204 | 4 / 9 | 1,760 | `help`, `set-character`, `script-get`, `next-step`, `script-set` |
| 8,192 | 409 | 4 / 9 | 1,760 | same |
| 16,384 | 819 | 4 / 9 | 1,760 | same |
| 32,768 | 1,638 | 4 / 9 | 1,760 | same |
| 65,536 | 3,276 | 9 / 9 | 2,973 | none |
| 131,072 | 6,553 | 9 / 9 | 2,973 | none |

The kept set **exceeds** its budget at every window below 64k, and that is the design, not a
bug: `high` is kept whole and unconditionally, because a bot without `end-turn` cannot end a
turn — worse than an oversized schema set. The budget can therefore only trim `medium` and
`low`, which is exactly the 1,213 tokens (41% of the inventory) an agent under 64k gives up.
The 5% figure is a target for the optional groups; the compaction trigger above this layer is
what actually bounds the request.


**Two design errors, found by measuring rather than reasoning** — recorded because the same
mistake is easy to re-make:

1. A **fixed** schema reserve cannot work. The first draft used `max(3500, window/4)` with a
   floor "just above the inventory". The inventory is 2,973, so the floor exceeded it on every
   window from 8k to 128k: measured, it dropped **nothing, anywhere**. The budget is now
   `floor(window x 0.05)`, tied to the same quantity the trigger reasons in. At 32k that is 1,638
   tokens — less than the inventory, so selection actually binds; at 64k and above it keeps
   everything, so no bot loses capability in the normal case.
2. **Window-only grading traps a scripted agent.** `refuseScriptedEndTurn` permits `end-turn`
   only for `blocked` or `error`, so a scripted agent mid-lap must hold `next-step` to advance
   and `stop` to halt. Dropping those is not a smaller toolset, it is a bot that can neither
   legally end its turn nor continue it. Selection therefore keeps a **capability floor** first
   (`script-set`, `next-step`, `script-get`, `stop` for a scripted agent; `route` for a
   coordinator), regardless of budget. `route` also moved from `low` to `medium`: a coordinator
   without it has a team it cannot address.

**What 5% buys, per window** (real inventory):

| window | budget | result |
|---|---|---|
| 8,192 | 409 | protocol floor only (forced past budget) |
| 16,384 | 819 | protocol floor only |
| 32,768 | 1,638 | protocol floor only |
| 65,536 | 3,276 | everything (2,973) |
| 131,072 | 6,553 | everything |

**Residual defect this also closes.** The ungraded inventory is 2,973 tokens = **30% of the
9,830-token trigger on a 32k window**, so a fixed cost alone could hold the trigger true on a
session that had received no messages. Capped at 5% of the window, schemas stay near a sixth of
the trigger and cannot do that.

**Counting is now at parity with exposure.** `estimateRequestOverheadTokens` takes a
caller-supplied `toolSchemaTokens`, added outside the chars accumulation because schemas are JSON
priced in tokens by the same estimator selection used. The route frame plugin supplies the cost
of the **selected set**, not the full inventory, so a small model is not billed for tools it was
never shown — the same class of error as the double-charge in section 5.

**Proof**
- `spec/core/plugins/tool-exposure-budget-spec.mjs` — **9/9**. Negative control: with
  `TOOL_SCHEMA_BUDGET_RATIO` set to 0.25 (non-binding, the old draft's effect) **3 of 9 fail**,
  including the scripted-agent protection; restored 9/9.
- `spec/core/plugins/tool-exposure-wiring-spec.mjs` — **5/5**, calling the production entry
  points (`createLoopToolDefinitions`, `createLoopTools`). It also pins that the handler map
  equals the definition list exactly, at 32k / 128k / unresolved, coordinator and bot — the two
  gates had already drifted once (`isCoordinator` checked in two places).
  Negative control: with only the selection call removed, **1 of 5 fails**; restored 5/5.
- `spec/core/compaction/tool-schema-overhead-spec.mjs` — **3/3**.
- Lanes: compaction **147/147**, plugins **217/217**, agents **218/218**.

**Not verified:** no real-model turn has been observed yet with the narrowed toolset; the
reachability evidence is the production call path (`executeAskStep` resolves the window via the
provider's `resolveContextWindow`, and the route frame plugin prices the same selection), not a
live provider request.

**A hazard checked, not assumed.** Adding schema cost to the trigger's numerator would
double-charge if the provider's own request budget also subtracted it. It does not, so there is
no second double-charge: `buildModelMessages` never calls `budgetForModel` /
`fitMessagesToBudget` -- those stay static wrappers on the interface, used by provider plugins
outside this repository. The compaction trigger (`frames + overhead + schemas` vs
`0.3 x window`) and a provider's fit-to-window budget are two separate budgets on two separate
decisions.

**A refactor this change forced, stated because it touched other workers' surface.**
The tool-budget work pushed `agent-loop-tools.mjs` from 776 to 816 lines, over the 800-line hard
cap in AGENTS.md. The five self-record handlers moved to `src/core/plugins/agent-self-tools.mjs`
(289 lines); the loop protocol, registry and `formatToolHelp` stayed (566 lines).
`formatToolHelp` stayed deliberately -- it calls `createLoopToolDefinitions`, so moving it would
have created a real import cycle. `agent-loop-tools.mjs` re-exports the four moved names because
four specs import `setAgentBehaviorScript` from that path; a split must not break its callers.
Verified behaviour-neutral: plugins 217/217, scripts lane, architecture 22/22.

## 11. A coverage gap that the tool-budget work exposed

While splitting `agent-loop-tools.mjs` I broke three identifiers. Two of them passed the
plugins lane at 217/217 and only failed in the wider unit lane, which is the interesting part:

| identifier | used by | caught by the plugins lane? |
|---|---|---|
| `listAgentBehaviorScript` | `script-get` | **yes** |
| `resolveFrameEngine` | `recordAgentProgress` (`progress`) | **no** |
| `resolveClock` | `recordAgentProgress` (`progress`) | **no** |

Measured cause: `spec/core/plugins/*-spec.mjs` builds loop tools in about a dozen places, but
`progress`, `set-character` and `script-set` were never INVOKED there -- constructed, graded,
advertised to the model, never called. `script-get` was covered (four invocations). A handler that
is only ever constructed is untested, however many times it is listed.

Closed with invocation tests in `agent-loop-tools-spec.mjs`, each asserting an observable effect
rather than "did not throw":
- `progress` writes an `AgentProgress` frame **through `frameEngine.merge`** (type, text, mood,
  moodWord, sessionID, authorID, `hidden: false`, the frame id echoed back, and the merge meta).
- `progress` degrades to `content.visible === false` with no frame engine, and invents no frame id.
- `set-character` reaches `agentManager.updateAgentCharacter` with the exact three arguments.
- `script-set` compiles and persists through `agentManager.updateAgentScript` (fixture reused from
  `script-set-compile-spec.mjs`; hand-written AGIS was rejected by the compiler, correctly --
  `goto` lives inside a `branch`).
- Unhappy paths: over-long compressed persona, missing script text, invalid AGIS source, and
  missing progress text all throw.

**Negative control, targeting the exact regression:** with `resolveFrameEngine`/`resolveClock`
removed from `agent-self-tools.mjs`, 2 of these fail in the plugins lane. Restored: 23/23.

Two of my own test mistakes are worth recording because they are the same failure mode as the code
bug: I asserted against an **unawaited** promise (the handlers are `async`), and I assumed
argument shapes instead of reading them. Both produced assertions that could not fail.

## 12. VERIFIED 2026-12-05 — history really is bounded, in three layers

Owner's rule, stated verbatim: *"history always equals `last_compaction_frame + all
following frames`, NOT all history for all time. In any case, in the situation where the
history is longer than the context window size, then we TRIM the older part of the history
until it fits."*

That is implemented, and it is implemented more than once. Checked by reading the
producers and their callers, not by trusting a name:

| layer | where | what it bounds | reachable from |
|---|---|---|---|
| **frame selection** | `frame-context-builder.mjs` `buildContextFramesAfterCompaction` | projection is exactly `[latestCompaction, ...frames after its boundaryOrder]` — never all history | every agent turn via `context()` / `prepareAgentContext` |
| **frame trim** | `frame-context-builder.mjs:128` `trimToFit`, called at `compaction-service.mjs:129` | drops the OLDEST non-preserved frames until `contextTokens <= hardLimit`; preserves the trigger frame and the latest summary | `prepareAgentContext`, the turn path |
| **message trim** | `kikx-plugin-ollama/context-budget.mjs` via `AgentInterface.fitMessagesToBudget`, called at `kikx-plugin-ollama/index.mjs:198-200` and `:273`; same in `kikx-plugin-codex/context-budget.mjs:47-67` | drops the oldest non-protected messages until the request fits the model window; keeps `system`, the start brief, the newest user trigger and the last N turns | both provider plugins, per request |

`fitMessagesToBudget`/`budgetForModel` have **no caller inside kikx2** — the first grep
looked like dead code. That impression was wrong: the codex and ollama plugins are separate
checkouts that reach them through `AgentInterface`. Recording it because "no caller in this
repo" is not the same claim as "unreachable", and only reading the sibling repos separates
the two.

**Negative control on the frame trim** (the layer kikx2 owns). The spec fixture is
discriminating by construction: `estimateTokens: () => 5`, `contextWindowTokens: 11`,
`promptReserveTokens: 1`, `hardLimitRatio: 1`, three 5-token frames, and the assertion
`deepEqual(frames.map(id), ['msg_2','msg_3'])` — the oldest frame is gone and the newest
kept.

- baseline: `compaction-service-spec.mjs` → 12 tests, 12 pass, 0 fail
- gate disabled (`if (false && result.contextTokens >= result.hardLimit)` at `:124`) →
  11 pass, **1 fail**, `contextTrimmed: actual false, expected true`
- restored from a `/tmp` copy → 12 pass, 0 fail, and `git status` shows only this report
  modified

So the trim is load-bearing, not decoration: removing the call makes an existing test fail,
and no other test covers for it.

### The honest limit of the frame trim

`trimToFit` fires on `contextTokens >= hardLimit`, where `hardLimit = window -
baseReserveTokens`. It is the *escape hatch* for the hard limit, not the routine path: in
normal operation compaction keeps the projection well below the limit and trim never runs.
That is the intended design ("never wait at the hard limit"), but it means the trim is a
last resort whose real-world firing rate is not measured. The provider message trim is the
one that actually runs on every request.

One consequence worth stating plainly: because the frame trim preserves the trigger and the
latest summary unconditionally, a request whose *fixed* content alone exceeds `hardLimit`
cannot be brought under it by trimming — the loop stops when only preserved frames remain.
Tools are now graded and budgeted (section 10), which shrinks that fixed content, but it
does not make the preserved set arbitrarily small.

### Full lane on the final tree

Two unit-lane greens exist, and the newer one is larger:

| run | log | written | result |
|---|---|---|---|
| tree `09f5781d` | `/tmp/zav-unit-final7.log` | 14:50:36 MST, 83 s after that commit | **4,029 registered, 3,997 executed, 0 fail, 32 skipped**, `LANES_EXIT=0` |
| tree `274f4db2` (current `origin/main`) | `/tmp/zav-unit-274f4db2.log` | 16:21:49 MST, 4 min after that commit | **4,046 registered, 4,014 executed, 0 fail, 32 skipped**, `LANES_EXIT=0` |

The `09f5781d` content is delivered on `origin/main` as `5fc41f43` (identical patch-id
`5e42a298f1bcfefd95bd87c7004f1e8c2d590801`); `09f5781d` itself is duplicate-lineage,
reachable only from the recovery branch `zav-dup-b4628157`. `tool-exposure-budget.mjs` is
byte-identical between `09f5781d` and `HEAD` (`git diff` empty), so the 4,046-test run
exercises the same tool-budget code this section describes.

**Correction, 2026-12-05 23:23Z.** An earlier version of this section cited runs
`proc-44553975ae55d5a1` and `proc-d4c91aedd9095c25`. Both are now dropped as evidence.
The later one started at 21:48:52.906Z while `09f5781d` landed at 21:49:13Z, so the tree
moved underneath it — it cannot be a verdict about any committed tree. A sibling claim
that a run printed `HEAD_START = HEAD_END = 274f4db2` and `PORCELAIN = 0` is also
**false**: neither log contains those guard strings at all (`grep` exits 1). So **neither**
green records its tree; the attribution in the table above is inferred from log mtime
versus commit time, which is why it is stated as a tree *label* and not a proof. A
guarded re-run (`HEAD_START`/`HEAD_END`/`PORCELAIN` captured around the lane) is the way
to close it; until then treat both as "green on a tree consistent with its timestamp".

The skipped 32 are the lanes' pre-existing skips, and the live-service lanes
(`ui:playwright`, `ui:stagehand`, `ui:puppeteer`, `proof:live-boot`) were **not
selected**, so nothing here proves UI behaviour.

## 13. MEASURED 2026-12-05 — the trigger now lands on 30%, and the mission note is stale

The Mission still says the trigger fires at "27.2% / 24.4% / 24.1%" and that "the remaining
gap is not in the estimator". Both statements were true when written and are now false. Two
later changes moved the number, and nobody re-measured:

1. `2800a3f4` made the reserve a **floor** on total fixed cost rather than an addition to it,
   so `hardLimit = window - max(0, reserve - overhead)` and the denominator stops shrinking.
2. `agent-route-frame-plugin.mjs` now prices the **selected** tool schemas
   (`toolDefinitionsTokens(selectLoopToolDefinitionsWithinBudget(createLoopToolDefinitions(...)))`),
   so the mission's "tool schemas are not in the estimate" is no longer accurate either.

Measured by growing real history until `shouldCompact` flips, using the production
`FrameContextBuilder`, `estimateRequestOverheadTokens`, `createLoopToolDefinitions` and
`selectLoopToolDefinitionsWithinBudget`:

| window | base + schema = overhead | tools kept | hardLimit | frames | contextTok | fill % of window | fill % of hardLimit |
|---|---|---|---|---|---|---|---|
| 16,384 | 4,852+1,760=6,612 | 4/4 | 14,996 | 1 | 6,789 | 41.4 | 45.3 |
| 32,768 | 4,852+1,760=6,612 | 4/4 | 31,380 | 16 | 9,455 | 28.9 | 30.1 |
| 49,152 | 4,852+1,863=6,715 | 5/5 | 47,867 | 43 | 14,364 | 29.2 | 30.0 |
| 65,536 | 4,852+2,973=7,825 | 9/9 | 65,361 | 67 | 19,746 | 30.1 | 30.2 |
| 131,072 | 4,852+2,973=7,825 | 9/9 | 130,897 | 177 | 39,364 | 30.0 | 30.1 |
| 1,048,576 | 4,852+2,973=7,825 | 9/9 | 1,048,401 | 1,717 | 314,613 | 30.0 | 30.0 |

So for every window from 32k up the trigger fires at **30.0–30.2%**, which is the requested
value. The old 24% undershoot is gone.

**The 16k row is the honest failing case, and it is arithmetic, not a bug.** Fixed content is
6,612 tokens, and 30% of 16,384 is 4,915 — the request is already over the line before any
history exists. Solving for the crossover, `6,612 / 0.3 = 22,040`: **below a ~22k window the
trigger is permanently true on fixed content alone**, so compaction can never bring such a bot
under 30%. That number replaces both earlier estimates I published — "~71k" (from a
hypothetical 60-tool agent whose 11,268-token schema set does not exist in production) and
"35,328". Only the 22,040 figure is measured against the shipped inventory.

The tools budget (`52ed1bf9`) shrinks fixed content but cannot fix this: `high` is kept whole
by design, so the floor is 1,760 tokens of schema, and the system prompt and briefs are not
gradeable per-request at all. A bot on a 16k window therefore runs permanently over 30% — the
context-rot band the ratio exists to avoid. The only remaining levers are operational (do not
run agents on windows below ~22k) or a change to what `high` means, and neither is mine to pick.

### One known over-count remains, and it errs safe

`countFrameTokens` prices a compaction frame from `serializeFrameForContext`, which returns the
**full** `content.summary`. A small-window model is actually sent
`renderCompactionSections(content.summaryJSON, { levels: selectCompactionLevels(window) })`,
which drops `[medium]` and `[low]` below 64k. So the numerator is charged for text the provider
never receives.

Direction is known and benign: the trigger counts *more* than is sent, so it fires **early**
rather than late. Magnitude at 32k, from the corpus figures in section 2 (median summary 9,024
high / 2,560 medium / 1,766 low): the agent is sent `high` only, so the over-count is
2,560+1,766 = 4,326 chars ≈ 1,082 tokens against a 9,830-token trigger — about 2.7% of
hardLimit, i.e. the flip point is near 27% of *true* fill rather than 30%.

Recorded, not fixed, and deliberately so: it is the conservative direction, every fix here
touches a shared serialisation function, and the measured 30.0% above is real because of it,
not despite it. If it is ever fixed, the trigger will fire materially later on small windows
and this section's numbers should be re-measured rather than assumed to improve linearly.

### 14. Owner decision on the sub-22k window (2026-12-06): ACCEPT IT (option c)

I put three options to the owner and the answer was option (c):

> "Let's accept it for now. We might adjust how we want it to behave better later."

What that settles, exactly:

- **No operational floor is imposed.** Nothing in the code or in the deployment guidance
  forbids running an agent on a window below ~22k. Option (a) is explicitly not taken.
- **`high` keeps its meaning.** It is still material that must not be compressed or dropped,
  so a bot always has its end-turn and its invariants. Option (b) is explicitly not taken,
  and the 1,760-token schema floor stands.
- **The ratio stays honest for every window that can satisfy it.** Above ~22k the trigger
  fires at 30.0-30.2% (section 13). Below ~22k the trigger is permanently true on fixed
  content alone, and that is now a *documented, accepted* property rather than an
  undocumented violation.

The consequence to state plainly, because it is the part that costs something: on a window
smaller than ~22k, compaction will run but can never bring the request under 30%. Those bots
sit in the context-rot band the 0.3 ratio exists to avoid, for their whole life. The owner
knows this and chose to accept it while keeping the option to revisit.

Revisit trigger, so this does not silently become permanent: if the fleet ever needs a model
whose window is below ~22k, this decision is the thing to reopen — not the ratio constant.
