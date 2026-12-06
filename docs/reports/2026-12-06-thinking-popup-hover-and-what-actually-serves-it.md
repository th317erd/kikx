---
title: The thinking popup closed under the pointer — root cause, fix, and what actually serves it
status: current
doc_type: report
audience: [maintainers, developers]
applies_to: development-v3
---

# The thinking popup closed under the pointer, and what actually serves the fix

2026-12-06. Owner report, root cause, the mutation, the negative controls, and the
serving identity of every surface, measured rather than inferred.

## 1. The defect, in the owner's words

> "Hovering over the thinking popup container doesn't prevent it from closing... making it
> *incredibly difficult* to get to the 'STOP' button."

The window opened upward and dismissed itself while the pointer was resting on it, so the
STOP hexagon was effectively unreachable by mouse.

## 2. Root cause (read from bytes, not inferred)

`src/client/styles/app-agents-teams.css` declared `.kikx-thinking-tip { pointer-events: none; }`
**unconditionally**. `src/client/components/kikx-thinking-panel.mjs:144-145` keeps the window
open from `mouseenter`/`mouseleave` **on that element**. An element that does not accept the
pointer is never a hover target, so those listeners could never fire and the 260 ms
`HOVER_GRACE_MS` always won the race.

The STOP hexagon was the only descendant that re-enabled events, which is why the UI lane
stayed green: `brain-stop-playwright.mjs` crosses the gap and hovers **the hexagon**, never
the popup body. The gesture the owner reported had no spec.

## 3. The mutation

Pointer events are now scoped by **state**, not absolutely:

```css
.kikx-thinking-tip        { pointer-events: auto; }
.kikx-thinking-tip[hidden] { pointer-events: none; }
```

An open window accepts the pointer, so hovering holds it open. A hidden window is
`display: none` and additionally inert, so it cannot swallow clicks over the transcript it
floats above. Both halves are required; either one alone is wrong.

Commit `bac11f4d`. Rebased onto `59e0a4d8`.

## 4. Proof, with the negative control that makes it mean something

| check | fixed tree | pre-fix tree (same spec) |
|---|---|---|
| `spec/client/thinking-brain-stop-spec.mjs` | 12 pass / 0 fail | 11 pass / **1 fail** — "the window claims the pointer only while it is open" |
| `spec/ui/playwright/thinking-hover-body-playwright.mjs` | **2 pass / 0 fail** | **0 pass / 2 fail** |

The decisive line from the browser spec on the fixed tree:

```
BODY_POINT {"x":689,"y":473,"rect":{"x":299,"y":459,"width":520,"height":160},
            "pointerEvents":"auto","hitsPopup":true,"hitClass":"kikx-thinking-tip__head"}
```

The hit-test resolves to the popup's own head. On the pre-fix tree the same gesture resolves
to `kikx-thread__empty` — the transcript *underneath* the popup — with
`computedPointerEvents: none`. That is the owner's symptom reproduced, and it is why the fix
is load-bearing rather than incidental.

The spec `brain-stop-playwright.mjs` previously pinned `tipPointerEvents === 'none'` — it
asserted the retired behaviour and went red on the fix. It was **corrected to the state
contract**, not deleted.

## 5. Serving identity: which bytes the browser actually gets

Source files are not evidence. Measured:

| surface | CSS bytes | sha256 | verdict |
|---|---|---|---|
| on disk, `kikx-workspace/kikx` | 14,467 | `0780a473…` | fixed |
| `http://127.0.0.1:3001` (pid 1831886) | 14,467 | `0780a473…` | fixed |
| `http://127.0.0.1:3002` (pid 531702) | 14,467 | `0780a473…` | fixed |
| `https://kikx3.taraani.org` | 11,722 | `806d3bd4…` | **NOT fixed** |

kikx3 carries 3 `pointer-events` occurrences and **none near the tip block**, confirming it
predates the fix.

### Correction to an earlier claim in this session

I previously recorded that kikx3 "cannot be verified from this seat" because there is no
container and `:3098` does not answer. The second half is true and the conclusion was wrong:
`https://kikx3.taraani.org/client/styles/app-agents-teams.css` answers 200, so the deployed
bytes **are** measurable remotely. What is absent locally is the *serving path*
(`docker ps` shows `kikx/kikx:62644c9` exited; nothing listens on `:3098`), not the evidence.

kikx3 remaining stale is **the owner's decision**, not a missing authorisation: question
`4db7a62f`, answered — "I'd prefer to wait until everything is done."

## 6. Clone topology, and the trap that looks like divergence

Two checkouts, both fetching `git@github.com:th317erd/kikx`:

- `kikx-workspace/kikx` — the tree the dev servers serve from.
- `kikx-workspace/kikx2` — the tree I edit.

`git status -sb` compares against the **local remote-tracking ref**, which goes stale. This
turn kikx2 reported `## main...origin/main` with *zero* ahead/behind while actually being 8
commits behind the real tip. Only `git fetch` resolves it:

```
21d53900..c4cbe8e5  main -> origin/main
left-right (origin/main...HEAD) = 8  0
```

So: `git fetch` before any claim about being current, and `curl | sha256sum` before any claim
about being live.

## 7. Still true

- The fix is on `origin/main` (`c4cbe8e5`) and served on `:3001`/`:3002`.
- kikx3 will keep showing the old panel until it is re-imaged, by owner choice.
