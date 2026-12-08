# Kikx UI lane — browser proof for the bot-provided summary, and a stale rule-4 assertion

Status: completed (historical browser-proof record, current for commit 30dcec32).

Date: 2026-12-08
Author: Zav (coordinator)
Checkout: `/home/wyatt/Projects/kikx-workspace/kikx` @ `30dcec32`
(ancestor check: `git merge-base --is-ancestor d624c091 HEAD` -> YES)
File changed: `spec/ui/playwright/inbox-question-playwright.mjs`
Diff: 1 file changed, 56 insertions(+), 3 deletions(-) — 357 -> 411 lines

## Why this work existed

Two separate gaps, both closed by measurement.

### Gap 1 — the required bot summary had no browser proof

`d624c091` made `summary` BOT-PROVIDED and REQUIRED on the ask-user tool.
The client renders it at `src/client/components/kikx-question-frame.mjs:398-403`
(`.kikx-update__summary`), normalises it at
`src/client/state/questions-state.mjs:126-129`, and the server enforces it at
`src/server/tools/ask-user-tool.mjs:48-52,82` and `:194-199`.

But before this change, the only specs asserting `.kikx-update__summary` were
mini-DOM ones: `spec/client/question-summary-spec.mjs:50,76` and
`spec/client/update-frame-spec.mjs:59,64`. The playwright lane's own header says
why that is not enough:

> "mini-DOM render specs are not browser proof"

So the summary was proven in a fake DOM and never in a browser.

### Gap 2 — a stale assertion that the lane was hiding

Running the lane for the first time at HEAD produced a failure nobody had seen:

```
✖ the Inbox lists open questions in the browser and posts a free-form answer
  AssertionError: a settled row offers no answer box
  1 !== 0    at inbox-question-playwright.mjs:257
```

Cause, read from the diff rather than inferred — `72e034b4`
("graceful close (rule 3) + always-allowed re-posting (rule 4)") replaced:

```
-    let editable = (!answered || revisable) && !settledFor;
```
with
```
+    let editable = true;   // EVERY state — answers are never editable,
+                           // so posting again is the only way to change one
```

The spec still asserted the deleted rule. The spec file had not been touched
since `0029186d`, so the assertion simply did not follow the product decision.

## Negative controls (run, not reasoned about)

Control worktree: `/home/wyatt/.cache/kikx-wt-negctl`, checked out at `30dcec32`
so the ONLY difference from the real tree is the mutation applied.

| # | Tree / mutation | Spec | Result |
|---|---|---|---|
| 1 | `72e034b4^` + ORIGINAL spec | old assertion | **PASS** — the old assertion tracked the old product rule |
| 2 | HEAD + ORIGINAL spec | old assertion | **FAIL** `1 !== 0` — flipped by `72e034b4` alone |
| 3 | HEAD + NEW spec, client unmodified | new spec | **PASS** 1/1 |
| 4 | HEAD + NEW spec, client made to ignore `question.summary` (line 398 -> `false && ...`) | summary assertion | **FAIL** — `actual: 'Ship the Inbox as-is, or split the card renderer first?'` vs `expected: 'Decide: ship the Inbox as-is, or split the renderer first?'` |
| 5 | HEAD + NEW spec, client reverted to `let editable = !settledFor;` | rule-4 assertion | **FAIL** — `a settled row still offers its box: re-posting is always allowed (rule 4)` `actual: 0, expected: 1` |

Controls 1+2 and 4+5 are the discriminating pairs: each assertion fails on the
tree it is meant to reject and passes on the tree it is meant to accept. A test
that passed both ways would not have been evidence.

## What the spec now asserts where it used to assert the opposite

Fixture `q-1` gained a `summary` that is deliberately NOT the first line of its
`text`, so a client-side truncation cannot satisfy the assertion:

- the card shows the summary the BOT wrote, not a truncation (`q-1`)
- a legacy question with no `summary` falls back to its first line (`q-2`)
- the full text stays behind a closed/collapsible `.kikx-update__details`
- a settled row STILL offers its box, labelled `Resubmit` (rule 4)
- and re-posting actually POSTs: a second `POST /questions/q-1/answer` arrives
  carrying the newly typed text (proven behaviourally, not just the affordance)

The re-post block is deliberately LAST in the spec: it posts a second answer,
and every assertion above it measures the state after the first one only.

## Honest limits of this evidence

- Chrome used was whatever `findChromeExecutable()` resolves on this host; the
  spec `t.skip()`s when absent. It was present — all runs above were real Chrome,
  not skipped.
- This proves the SUMMARY renders correctly in a browser at `30dcec32`. It does
  not prove anything about the two running servers (`:3001`, `:3002`), neither of
  which has loaded `d624c091`. Nothing here was deployed.
- The spec is not part of `npm test` — the lane is opt-in (`test:ui:playwright`),
  which is exactly why the stale assertion survived unnoticed. Making the lane
  part of CI is a separate decision not taken here.

## Reproduction

```
cd /home/wyatt/Projects/kikx-workspace/kikx
node --test --test-timeout=120000 spec/ui/playwright/inbox-question-playwright.mjs
```

## Full-lane result and one pre-existing failure (attributed, not assumed)

Running the whole browser lane — `spec/ui/playwright/*-playwright.mjs`, 20 files:

```
ℹ tests 31
ℹ pass 30
ℹ fail 1
ℹ skipped 0
✖ the click is acknowledged at once, before the server replies
```

That failure is **not mine**. Its owner is `spec/ui/playwright/answer-feedback-playwright.mjs`,
a file this change never touches, and it fails the same way on the pristine
`30dcec32` control worktree with zero edits applied:

```
CONTROL (pristine 30dcec32, answer-feedback-playwright.mjs alone)
✖ the click is acknowledged at once, before the server replies (895ms)
✔ a failed answer reports the error and keeps the typed text (778ms)
ℹ tests 2 / pass 1 / fail 1
```

So the lane was red before this work and is red after it, at the same count, in a
different file. This change does not fix it and does not claim to. It is a live,
unclaimed gap: an open defect in the "click is acknowledged at once" (optimistic
feedback) behaviour, or a stale expectation in that spec, not yet diagnosed.
