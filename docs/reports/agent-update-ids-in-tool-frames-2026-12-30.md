---
title: Issue — agent-update tool frames show raw agent UUIDs instead of agent names
status: current
doc_type: report
date: 2026-12-30
---

# Issue: `agent-update` tool frames show raw agent UUIDs instead of agent names

- **Severity:** Medium — UI-only display defect, owner-flagged as one of "Two major problems" in the annotated screenshot.
- **Filed from:** screenshot `session-2026-12-30-21-05-23.425.png` (owner-annotated), OCR first-party.
- **Environment stamp:** `date -Is` = `2026-12-30T15:11:23-07:00`, HEAD `973e1c3d` (checkout `/home/wyatt/Projects/kikx-workspace/kikx`), docs porcelain EMPTY, staged 0 at stamp time.
- **Serving surface:** `http://127.0.0.1:3002/?...session=abf8742e-...&bottom=1` (Kikx web UI, `Agent runner`).

## Observation (quoted OCR evidence)

The screenshot shows a red-outlined 3×3 grid of "Agent Update" tool-frame cards whose
summary lines interpolate the agent's raw UUID. Verbatim from the OCR pass (Bot-OCR,
`ollama/inkling-2-small:cloud`, exit 0, 40.3 s):

```
Zav | Agent Update | Edit agent 0cab9505-0dfc-4c28-88c6-8... | DETAILS
Zav | Agent Update | Edit agent 21b0e87a-5096-4e6c-80ef-0... | DETAILS
Zav | Agent Update | Edit agent 2f625251-239f-484b-b8a3-f3... | DETAILS
Zav | Agent Update | Edit agent 3da524a7-624c-436d-811a-3... | DETAILS
Zav | Agent Update | Edit agent 45481f3d-e9ca-4633-b5ca-9... | DETAILS
Zav | Agent Update | Edit agent 49137663-0454-40de-9c32-f... | DETAILS
Zav | Agent Update | Edit agent 76882271-48e9-4228-b050-... | DETAILS
Zav | Agent Update | Edit agent f346fe85-8e8c-42d4-8988-5... | DETAILS
Zav | Agent Update | Edit agent f61c00b7-8784-4c83-b752-b... | DETAILS
```

The owner's red annotation box states the problem directly:

> "If the agent is attempting to modify agents OUTSIDE its realm, then I _would
> not know_, because instead of seeing agent names in the message, I see
> _confusing agent ids that mean nothing to a human_. This is the second problem:
> We should ALWAYS be displaying NAMES on references, NOT IDs."

Neighbouring cards that *do* resolve a human label prove the display is capable of
names: `Zav | Find session Kikx Deb... | Find session Kikx Debugging | DETAILS`
and `Zav | Search sessions for 6... | Search sessions for 6d973e61 | DETAILS`.

## Diagnosis (measured, file:line at HEAD `973e1c3d`)

- `src/client/components/tool-frame-summary.mjs:382-383` — the `agent-update` case of
  `toolDescription(...)` (function defined `:339`) interpolates the input field raw:
  ```js
  case 'agent-update':
    return inputField(input, 'agent') ? `Edit agent ${inputField(input, 'agent')}` : 'Edit agent';
  ```
  The `agent` field legitimately accepts "an ID or exact name" (server help,
  `src/core/tools/agent-tools.mjs:286`), so when callers pass an ID the rendered
  card summary is a UUID. Nine such frames are visible in the screenshot.
- `tool-frame-summary.mjs:608` — `genericToolDescription()` has the same raw
  fallback (`|| inputField(input, 'agent')`), affecting any other tool with an
  `agent` field that lacks its own case.
- Contrast 1 (works): `:380-381` — `agent-create` uses the `name` input, which is a
  human name by construction.
- Contrast 2 (works): `:708-712` — result rendering already resolves the display
  name: `let agentName = text(data.agentName);` → `"... joined this session."`
  So the result side resolves names; only the *input summary* side does not.
- The module is intentionally DOM-free and stateless ("Kept DOM-free so the
  wording, icon and status rules can be unit-tested without a browser", `:3-4`), so
  it cannot reach an agent registry itself — nothing in it imports agent data
  (`grep agentName|agentsById|findAgent` → only the `:708` result-data usage).
- Server side already resolves references: `findAgentByIDOrName`
  (`src/core/aeordb/aeordb-agent-store.mjs:139`), and the authority gate for the
  owner's separate "problem 1" lives at `agent-tools.mjs:289`
  (`assertFirstGenerationDelegation('agent-update')`) — out of scope for this
  display issue, noted for linkage only.

## Expected vs actual

- **Expected:** an `agent-update` frame summary reads `Edit agent Marie` (the
  resolved display name), matching how the same file already renders
  `agent-create` names and result-side `agentName`, and matching the owner's rule
  that references always display NAMES.
- **Actual:** nine frames read `Edit agent 0cab9505-0dfc-4c28-88c6-8…` — raw
  UUIDs, meaningless to a human scanning the timeline (quoted above).

## Reproduction

1. In a session, run `agent-update` with `agent` set to a raw agent UUID.
2. Open `http://127.0.0.1:3002/?session=<sid>#bottom=1`; the tool frame's summary
   line reads `Edit agent <uuid>` (the screenshot captures nine such frames).
3. Run `agent-create <name>` for contrast: its summary shows the name.

## Suggested fix / next step

- Keep `tool-frame-summary.mjs` DOM-free: inject an optional id→name resolver
  (e.g. `toolDescription(toolName, input, status, frame, resolveAgentName)` or a
  module-level `setAgentNameResolver(app)` hook) and render
  `Edit agent ${resolve(id) || id}` — fall back to the raw id when unresolved so
  nothing is lost. The caller that already holds app state
  (`kikx-frame-item.mjs` / `compact-frame-view.mjs` importers) supplies the map.
- Apply the same resolver to `genericToolDescription()` `:608` and consider the
  sibling raw-ID summaries in the same function (`session-invite-agents`,
  `session-message`, `session-get` render raw `sessionID`s at `:388-397`).
- Add a unit test beside the existing DOM-free wording tests asserting an
  `agent-update` input of `0cab9505-…` resolves to the display name when a
  resolver is registered, and degrades to the id when it is not.

## Provenance

Drafted by Rook (`/tmp/rook-shot02/ISSUE-agent-update-ids-display.md`, md5
`7fd7016d54aff719235a637eeb5adb5d`, 108 lines). Coordinator landing pass
re-measured every load-bearing citation first-party at HEAD `973e1c3d` and
corrected four drifted line numbers (`:338`→`:339`, case cite →`:382-383`,
contrast `:382`→`:380-381`, header `:4`→`:3-4`, sibling range `:394-404`→`:388-397`)
and replaced one non-OCR neighbouring-card fragment with two cards verbatim from
OCR output `E26320EC7C7F92CA`. Diagnosis greps by Rook:
`proc-ceffbdd272e8f404` / `proc-91e27f33e42f72e5` / `proc-8342aa63d42b4a26` /
`proc-9beae62fe0eaa5b5` / `proc-d73a59dc4abe1db2`.

## Hygiene

Zero repo file edits by the drafting lane; staged 0; docs porcelain EMPTY at
stamp; no git commands run by the lane. This file is the coordinator's
explicit-path landing write.
