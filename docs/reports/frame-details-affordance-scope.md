# Details affordance on expandable frames — what shipped, and what did not

**Status: current** — what the Details affordance covers as of 2026-12-11, and what remains deferred.

Merged to `main` as `537b36d2`.
Owner decision: inner content folds are **deferred by owner**, not missed.

## Owner's ask

> "I ONLY want the frame to expand on: 1. Message Titlebar click 2. The 'Expand'
> Quick-Action button on the side 3. Clicking on the 'Details' that should
> ALWAYS be present on ANY & ALL expandable frames (please go look, because
> this was missed on quite a number of them). And PLEASE use OOP programming.
> We should have an 'ExpandableFrame' type that other frames inherit from."

## In scope — delivered and measured

`ExpandableFrameElement` (`src/client/components/expandable-frame-element.mjs`)
is the base type. Inheritance:

| Frame | Chain |
|---|---|
| `MessageFrameElement` | → `ExpandableFrameElement` |
| `KikxUserMessageFrame` | → `ExpandableFrameElement` |
| `KikxQuestionFrame` | → `ExpandableFrameElement` |
| `KikxCoordinationFrame` | → `ExpandableFrameElement` |
| `KikxUpdateFrame` | → `MessageFrameElement` → `ExpandableFrameElement` |

Every compact frame row gets its `Details` marker from the base type via
`ensureControlInDisclosure()`. That is load-bearing, not decorative: compact
rows suppress the browser's native disclosure triangle, so without the marker
the row would have no visible way in at all.

Ways a frame expands — exactly the three the owner named, plus one exemption:

1. Titlebar press
2. The `Expand` quick-action button
3. The `Details` marker
4. **(exemption)** keyboard Enter/Space on a focused summary — `detail === 0`.
   Without it a compact frame could not be expanded without a mouse.

Closing off an unsanctioned fourth way in: a mouse press that reaches the
row's *own* summary is cancelled (`pressNeedsToggleCancel`). A press inside a
**nested** fold is not cancelled, so tool-card Arguments/Output still open
their own disclosure without also expanding the row.

Verified in a real browser (Chromium, `/opt/google/chrome/chrome`), not by
asserting a helper exists:

- `spec/ui/playwright/expandable-frame-marker-playwright.mjs` — all five frame
  types render a `Details` affordance that is visible **and** pressable.
  Coordination and User Message are asserted **exempt by kind** because they
  name their own affordance ("Show instruction", "View sent prompt"); appending
  `Details` there would render `Show instructionDetails`.
- `spec/ui/playwright/compact-nested-fold-playwright.mjs` — a real mouse press
  on a nested Arguments summary opens that fold, and a real press on the row's
  status text does not expand the row.

Both directions are pinned with negative controls that fail in opposite ways.

## Out of scope — deferred by the owner

Folds **inside** a card are not `ExpandableFrameElement` subclasses and carry no
`Details` marker. Each still renders its own visible `<summary>` text, so a way
in remains visible; they simply lack the shared marker.

| Disclosure | Source | Base |
|---|---|---|
| Tool-card Arguments | `tool-use-base.mjs` `renderArgumentsDetails` | `HTMLElement` |
| Tool-card Output | `tool-use-base.mjs` `renderResultDetails` | `HTMLElement` |
| Compaction card | `kikx-compaction-frame.mjs` | `HTMLElement` |
| Script tool | `script-tool-use.mjs` | `HTMLElement` |

Measured cause: their `<summary>` computes `display: flex`, which suppresses
the native marker; `summary::marker` never paints and nothing replaces it, so
the text gutter is 0.00 px against 18.55 px for an unstyled control. Provenance:
`git blame` puts that rule at `8be6c75d` (2026-11-02), pre-existing on main and
untouched by the frame work.

Owner's ruling: "If we decide in the future to update the _other_ expandable
elements to make them more visible, and more easily understood, we will. I am
okay taking this step-by-step with our updates."

If taken up later, the honest single point of change is
`.kikx-tool-card__details summary` in CSS — a `::before` marker or restoring
`list-item` — because the shared class already covers all four kinds. It is not
four separate renderer edits.

## Line cap

The merge left `kikx-question-frame.mjs` at 818 lines against AGENTS.md's
800-line hard limit, while no file under `src/client` on main exceeded it
(the frame sat at exactly 799). `537b36d2` moves the answer-phase state machine
into `kikx-question-phase.mjs`: frame 818 → 739, new module 139. The frame keeps
one delegating method per export, so `_setPhase`, `_showSent`,
`_removeAnswerForm`, `_answeredBlockNode` and `_defaultReceiptNode` remain the
names the submit paths and specs call.
