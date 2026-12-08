# Question rework — final record (2026-12-08)

Status as of the last wake of 2026-12-08. This records what shipped for the owner's
Question-rework queue, what the estate proves, and the single item still open.

## 1. What was asked

Four numbered items plus two locked clarifications:

- **Q1** — a Question must not be a wall of text: a collapsed Summary with closed Details.
- **Q2** — caption "User Message" with the question-mark icon.
- **Q3 (rule 3)** — no Question may ever vanish instantly. Every close — an agent revoking it,
  an answer given in another tab, the X, the bottom Dismiss — rides the existing counting-down
  settle window at its current duration. Drafts die at **retirement**, never at the close, so
  typing survives.
- **Q4 (rule 4)** — answers are never editable, so re-posting is the only way to change one:
  the input pre-fills the last answer from **any** source (default, agent or user), the control
  reads `Answer` until an answer exists and `Resubmit` after, and a re-post is always allowed.
  The wrapper is one fixed prefix plus the unchanged question/answer — **no diff, no "what
  changed"**.
- **Clarification A** — the repost wrapper is exactly
  `The user has updated their response to the following question:` followed by the current
  question and the new answer, with no edited/updated split.
- **Clarification B** — "Updated" is used **always**: one consistent phrasing, never a more
  complex construction.

## 2. What shipped

| Commit | What it did |
| --- | --- |
| `954bddcb` | Q1 — Summary + closed Details, no wall of text |
| `5e48435b` | Q2 — "User Message" caption + question icon |
| `72e034b4` | Rule 3 + rule 4 client: graceful close, box always, `Answer` → `Resubmit`, prefill |
| `d161945f` | A close observed live counts down instead of vanishing (window stamped in `applyQuestionEvent`) |
| `d624c091` | Summary is bot-provided and required on the ask-user tool |
| `54fe00ba` | Rule 4 server: the answer route accepts re-posts with the fixed wrapper |
| `035c8359` | Estate: fixture servers load unsigned plugins under the dev signature mode |
| `5cf236c5` | Estate: the npm Browse spec opts into that mode (it installs at runtime) |
| `765f8414` | Estate: answer-feedback pinned rule 4 (the box survives a close) |
| `0d9ee6cb` | Doc: `filter-system` §1 no longer describes the removed reply/acknowledge UI |
| `034357b4` | Rule 3 close paths covered; **fixed** the X relabelling an answered row as dismissed |

## 3. Rule 3, path by path

| Close | Path | Behaviour |
| --- | --- | --- |
| Agent revoke | `question.updated` → `applyQuestionEvent` | terminal row entered into the window, draft kept |
| Answered elsewhere | `question.answered` → same | same |
| The X | `_dismiss` → `dismissQuestionAnswer` | optimistic settle at `SETTLE_WINDOW_MS`, draft kept; only for rows that were open |
| Bottom Dismiss | `onDismiss` → `dismissQuestion` → `applyLocalDismiss` | settles at `SETTLE_WINDOW_MS` |

Retirement is the only thing that removes a row, and it is what clears the draft
(`retireExpiredQuestionRows`, and the receipt's own expiry handler).

`spec/client/question-close-paths-spec.mjs` pins the two user-pressed paths; the two event
paths are pinned by `spec/client/question-graceful-close-spec.mjs`.

## 4. Verification

- **Unit lane**: green (`LANES_EXIT=0`).
- **`ui:playwright`**: 31/31 executed, PASS, exit 0.
- **Known flakiness, not a defect and not addressed**: the browser lane intermittently fails a
  *different* spec under parallel load (observed: `answer-feedback`, then
  `coordinator-stop-cascade`). Both pass solo in 1.4 s and 2.7 s, and the lane passes on a clean
  rerun. Recorded so nobody spends a wake chasing it.

## 5. Open item

**`docs/plans/filter-system.md` §17 changelog.** §1 is rewritten (`0d9ee6cb`); the changelog
entry is the last piece. It is blocked on one thing: the owner's 8-rule list, of which only
rules 3 and 4, the bot-summary rule and both clarifications are recorded anywhere on this
machine. Rules 1, 2, 5, 6, 7 and 8 are referenced by both HANDOFFs but never enumerated, so the
entry can be written either

- from the full list, once supplied, or
- from what is verifiable (rules 3 and 4, the summary rule, clarifications A and B), with a note
  that the remaining rules predate this plan.

The second option is honest but incomplete; the first is what the owner asked for.
