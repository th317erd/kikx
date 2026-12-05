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

## 5. The actual root cause: the same fixed cost is charged twice

`frame-context-builder.mjs:53` `hardLimit = contextWindowTokens - baseReserveTokens`
then `:59` `contextTokens = countFrameTokens + usageOverheadTokens`.

| @ W=32768 | value |
|---|---|
| hardLimit = 32768 − 8000 (reserve "for overhead") | 24,768 |
| contextTokens = frames + 4,854 (overhead charged again) | 8,231 |
| fixed cost counted twice | **12,854 = 39.2% of the window** |

At 16,384 the double-charge is 12,854 of 16,384 = **78% of the window before one history token**.
Removing the reserve fixes the 16k case (trigger 2,515 → 4,915, floor 4,854 now clears);
it does NOT fix 8,192, where overhead 4,854 > trigger 4,915−ish and no history can ever fit.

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
  un-built tool budget. The double-charge (8,000 reserve + 4,854 numerator) is the
  cheaper, real defect to fix first.
