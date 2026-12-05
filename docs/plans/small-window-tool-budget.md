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

Three importance levels, matching the vocabulary the owner already approved for
summaries, so "high/medium/low" means the same thing everywhere:

- **high** -- the protocol floor. Ending a turn, continuing a turn, reporting
  progress, stopping. A bot without these cannot participate in the turn
  contract at all; `end-turn` is how a turn legally ends, and `progress` is
  mandatory at a balanced cadence. Never dropped, at any window.
- **medium** -- the bot's own script machinery. `script-set`, `next-step`,
  `script-get`, `set-character`. Needed by a scripted agent, meaningless to one
  that is not. Dropped before anything in high.
- **low** -- conveniences: `help`, and `route`, which is already
  coordinator-gated. Dropped first.

Selection is by definition GROUP, oldest-and-least-important first, and it is
all-or-nothing per group so a bot never gets `next-step` without the ability to
have a script. Budget formula:

    toolSchemaBudgetTokens = max(TOOL_SCHEMA_FLOOR_TOKENS, floor(window / 4))

with `TOOL_SCHEMA_FLOOR_TOKENS = 3,500`. The floor exists so the budget exceeds
the full core inventory (3,216) on every healthy window: then no bot loses a
tool, which is the owner's "no capability lost" default. The window/4 term lets
a large window stop starving schemas. The floor is what makes this change safe
to ship: measured, 10,000 of a 40,000 window is the same 25% the trigger
reserves, and a big window keeps every tool.

An unknown or invalid window selects everything, matching
`selectCompactionLevels` -- when unsure, never strip.

## Phases

- **P1 -- pure selection module.** New `src/core/plugins/tool-exposure-budget.mjs`
  exporting `toolImportance`, `toolSchemaTokens`, `toolSchemaBudgetTokens`,
  `selectToolsWithinBudget`. No behaviour change to anything existing; the
  module is a leaf with no imports from `agent-loop-tools`, so no cycle. Red
  first, and one test proves the selection is by-group and that high survives a
  zero budget.
- **P2 -- wire it into exposure.** `shouldExposeLoopTool` and
  `createLoopToolDefinitions` accept a resolved window / explicit budget from
  context and drop what does not fit. Proven at both ends: a 32,768 context
  loses the low/medium groups, a 128,000 context loses nothing.
- **P3 -- count the schemas in the trigger.** `estimateRequestOverheadTokens`
  adds a caller-supplied `toolSchemaTokens` (keeping it pure and provider-free,
  which is what the current comment is protecting) and the route frame plugin
  supplies it from the same selection P2 uses, so the number the trigger sees is
  the number the model is sent. The existing parity test that compares the
  estimate against the real assembled request must still pass.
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
