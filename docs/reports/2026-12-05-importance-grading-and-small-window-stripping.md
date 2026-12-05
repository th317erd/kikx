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

## 9. IMPLEMENTED 2026-12-05 — (1) the double-charge, fixed

Owner ruling: *"1) Yes, 2) Yes"* — fix the double-charge now, then grade the tools.

Source of the defect is a contradiction inside the ratified plan itself
(`docs/history/plans/completed/kikx-compaction.md:162-163`), which states **both**
`hardLimit = smallestWindow - baseReserve` **and** "count the full projected request (system +
Brief A + tools + message + history)". Implemented literally together, the prompt is subtracted
from the window *and* added to the numerator.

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
