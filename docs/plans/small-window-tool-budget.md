# Small-window tool budget: grade tools so a small window can afford its own request

Status: active. Owner decision 2026-12-05: option 2, "ALSO GRADE THE TOOLS".
Predecessor: `2800a3f4` (option 1, stop double-charging fixed request cost).

## Why this plan exists

The owner's reading was that importance grading and stripping were already
implemented, and that the reason was to strip low-importance items for small
context windows. That reading is half right, and the half that is missing is the
half that matters for small windows.

Already built, verified:

- `selectCompactionLevels` (`compaction-summary.mjs:86`) grades the compaction
  summary by window: `[high]` below 16,384, `[high,medium]` below 65,536, all
  three above; an unknown window filters nothing.
- `renderCompactionSections` renders only the allowed levels, so small models
  really do receive a stripped summary. Both Ollama and Codex pass a resolved
  window into `buildModelMessages`.
- Measured on the live corpus: 114 of 119 completed passes properly tagged; 111
  carry strippable `[medium]`/`[low]` content; stripping saves 31.9% of a
  summary at 8k, 12.7% at 16k-48k, nothing at 65k+.
- The trim-older-history half: `agent-context-budget.mjs` computes an input
  budget from the window (`budgetForModel`, which subtracts serialized
  tool-schema chars) and `fitMessagesToBudget` drops the oldest non-protected
  messages. This is the mechanism the owner described as "TRIM the older part of
  the history until it fits".

Never built, verified by search:

- No plan in `docs/plans/` or `docs/history/plans/` covers selecting TOOLS by
  budget. `grep -rniE "tool.{0,30}(importance|graded|priority|budget)"` over
  `docs/` matches only the report written the same day.
- `shouldExposeLoopTool(toolName, context)` (`agent-loop-tools.mjs:202`) filters
  on `isCoordinator` alone. It takes no window and has no notion of cost.
- `estimateRequestOverheadTokens` deliberately EXCLUDES tool schemas, on the
  stated ground that they are "only known once a provider exists". That ground is
  wrong: the schemas for core tools come from `AGENT_TOOL_DEFINITIONS` and are
  built at `agent-interface.mjs:266` by `createLoopToolDefinitions(context)` in
  core, with no provider involved.

So on a small window the fixed material is ungraded and, until `2800a3f4`,
partly uncounted. `2800a3f4` fixed the double-charge; counting and budgeting the
schemas is this plan.

## Measured, not assumed

Tool schema cost, from the real `createLoopToolDefinitions` (chars/4, the same
estimator core uses):

| definition | tokens |
|---|---|
| `end-turn` | 867 |
| `script-set` | 480 |
| `progress` | 423 |
| `continue-turn` | 382 |
| `next-step` | 257 |
| `route` (coordinators only) | 243 |
| `set-character` | 225 |
| `script-get` | 148 |
| `help` | 103 |
| `stop` | 88 |
| **total, ordinary bot (9 tools)** | **2,973** |
| **total, coordinator (10 tools)** | **3,216** |

Non-history overhead already counted by `estimateRequestOverheadTokens`: system
prompt + invariants + communication contract + precepts + Brief A/B. Measured
production value for a coordinator turn: 4,852 tokens.

Consequence on a 32,768 window with trigger 0.3, after `2800a3f4`:

- trigger = floor(32,768 x 0.3) = 9,830 (the reserve remainder is 0, because
  measured overhead already exceeds the 8,000 reserve)
- fixed cost as counted TODAY = 4,852, which is 49.4% of the trigger
- fixed cost WITH schemas = 7,825, which is 79.6% of the trigger
- history headroom before a pass is legitimate: 9,830 - 7,825 = **~2,005
  tokens**

That last line is the point of the plan, and it is also its honest limit: even
complete tool budgeting leaves a 32k window with about 5,000 tokens of history
headroom (9,830 - 4,852), because the system prompt alone consumes half the
trigger. Grading tools closes the uncounted gap; it does not by itself make 30%
comfortable at 32k. The larger lever for small windows is the 4,852-token system
prompt, which is a separate piece of work and is named at the end of this plan
rather than smuggled in here.

## Design

> **Corrected 2026-12-05, after measuring the first draft.** Two choices in the
> original design were wrong, and both were caught by running the arithmetic
> rather than by reasoning about it. They are recorded here instead of being
> quietly replaced, because the same mistake is easy to re-make.

Three importance levels, matching the vocabulary already approved for summaries,
so "high/medium/low" means the same thing everywhere:

- **high** -- the turn-protocol floor: `end-turn`, `continue-turn`, `progress`,
  `stop` (1,760 tokens). A bot without these cannot participate in the turn
  contract at all. Never dropped, at any budget, including zero.
- **medium** -- capability the agent may already have: the script machinery
  (`script-set`, `next-step`, `script-get`, 885 tokens), the persona writer
  (`set-character`, 225), and `route` for a coordinator (243). 1,353 tokens.
- **low** -- `help` only (103 tokens). Dropped first.

### Correction 1: the budget cannot be a fixed floor

The first draft used `budget = max(3500, floor(window / 4))`, with a floor "just
above the full inventory" so that a healthy window would keep every tool. That
reasoning is circular: the full inventory is **2,973** tokens, so a floor of
3,500 exceeds it on *every* window, and the measured effect is **nothing dropped
anywhere, from 8k to 128k**. It would have shipped as decoration.

The budget is now derived from the same quantity the rest of the system reasons
in -- the window:

    toolSchemaBudgetTokens = floor(window * TOOL_SCHEMA_BUDGET_RATIO)   // 0.05

Why 5%: the trigger fires at `0.3 x hardLimit`. Spending 5% of the window on
schemas keeps them near a sixth of the trigger, so fixed cost can never make the
trigger permanently true. Measured, the ungraded inventory *can*: 2,973 tokens of
schemas are 30% of the 9,830-token trigger on a 32k window, so a session that had
never received a single message would be pushed into a compaction pass. That is
the defect this ratio exists to prevent, and it is a defect the first draft
would have left in place.

What 5% buys, measured on the real inventory:

| window | budget | kept | dropped |
|---|---|---|---|
| 8,192 | 409 | floor only (forced) | help, route, script-set, next-step, script-get, set-character |
| 16,384 | 819 | floor only (forced) | same |
| 32,768 | 1,638 | floor only (forced) | same |
| 65,536 | 3,276 | everything (2,973) | none |
| 131,072 | 6,553 | everything | none |

So the change is inert from 64k up and binding below it -- exactly the band it
was written for, and the opposite of what the floor produced.

### Correction 2: a scripted agent must not lose its script machinery

The first draft graded `next-step`/`script-set`/`script-get` as droppable
"medium" and said a bot never receives `next-step` "while missing the rest of
the script machinery". That is still a trap, for a reason found by reading the
exit gate: `refuseScriptedEndTurn` permits `end-turn` only for `blocked` or
`error`, and a scripted agent is not done, so it **must** hold `next-step` to
advance and `stop` to halt. Take those away and it can neither legally end its
turn nor continue it.

Selection therefore takes a capability floor:

    requiredToolNamesFor({ hasScript, isCoordinator })
      -> hasScript    ? script-set, next-step, script-get, stop
      -> isCoordinator ? route

Those names are kept first, regardless of budget. Capability outranks cost:
exceeding a schema budget costs tokens, trapping the agent costs the turn. The
same reasoning promotes `route` from `low` to `medium` -- a coordinator without
it has a team it cannot address, which is not convenience.

An unknown or invalid window selects everything, matching
`selectCompactionLevels`: when unsure, never strip.

## Phases

- **P1 -- pure selection module. DONE.** `src/core/plugins/tool-exposure-budget.mjs`
  exports `toolImportance`, `toolDefinitionTokens`, `toolDefinitionsTokens`,
  `toolSchemaBudgetTokens`, `requiredToolNamesFor`, `selectToolsWithinBudget`.
  Leaf module, no import from `agent-loop-tools`, so no cycle.
  `spec/core/plugins/tool-exposure-budget-spec.mjs`, **9/9**. Negative control:
  with `TOOL_SCHEMA_BUDGET_RATIO` raised to 0.25 (non-binding, the old draft's
  effect) **3 of 9 fail**, including the scripted-agent protection; restored,
  9/9.
- **P2 -- wire it into exposure. DONE.** `createLoopToolDefinitions` applies one
  shared `selectLoopToolDefinitionsWithinBudget(context)`, and `createLoopTools`
  then deletes any handler whose name was not exposed, so the definition list and
  the dispatcher cannot disagree. `AgentInterface.executeAskStep` resolves the
  window through the provider's own `resolveContextWindow` and puts it on the
  loop context. `spec/core/plugins/tool-exposure-wiring-spec.mjs`, **5/5**.
  Negative control: with only the selection call removed, **1 of 5 fails**
  ("a small window really does narrow the toolset"); restored, 5/5. Existing
  `agent-tool-exposure-spec` still 7/7; plugins lane 217/217.
- **P3 -- count the schemas in the trigger. DONE.** `estimateRequestOverheadTokens`
  takes a caller-supplied `toolSchemaTokens` and adds it *outside* the chars
  accumulation, because schemas are JSON priced in tokens by the same
  `estimateTokens` exposure used to select them -- folding them into prompt chars
  would price them by a different rule. The route frame plugin supplies the cost
  of **the selected set** via `resolveEffectiveContextWindow` +
  `selectLoopToolDefinitionsWithinBudget`, so the trigger is charged for the
  request that actually goes out, not for tools a small model was never shown.
  Pricing failure degrades to 0 (the previous behaviour) rather than failing a
  turn. `spec/core/compaction/tool-schema-overhead-spec.mjs`, **3/3**; compaction
  lane **147/147**.
- **P4 -- prove reachability, not just unit green.** Name the production path
  (route frame plugin -> prepareAgentContext -> usageOverheadTokens ->
  FrameContextBuilder), run a 32k bot turn end to end and show the request now
  carries fewer tools and the trigger is no longer permanently true. A new
  module with only its own spec is not delivered.
- **P5 -- record the residual.** Update the compaction report with the measured
  post-change numbers and the remaining 4,852-token system-prompt cost.

## What this deliberately does not do

- It does not grade plugin-registered tools. They are not in core's inventory
  and their importance is a plugin author's call; they stay as they are, and
  P1's API takes a level map so a plugin can declare one later.
- It does not touch the system prompt. That is the next lever and is recorded,
  not claimed.
- It does not change the compaction trigger ratio, which remains 0.3 and remains
  authoritative (`d6da111e`, `docs/reference/configuration.md:57`).
