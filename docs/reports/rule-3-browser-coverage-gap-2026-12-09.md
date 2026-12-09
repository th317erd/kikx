---
title: Rule 3 is not proven in a browser — coverage gap
status: current (gap CLOSED 2026-12-09: browser proof added and proven load-bearing)
doc_type: report
audience: [developers, maintainers]
---

# Rule 3 has no browser-level proof

> **Closed 2026-12-09.** The gap described below is fixed:
> `spec/ui/playwright/question-graceful-close-playwright.mjs` now drives the exact case
> — a `question.answered` delivered as a live runtime event while the user types into that
> same question — and asserts the row settles *and the typed text survives*. The seam was
> confirmed with a probe first (emitting through the fixture runtime reaches connected SSE
> clients via the real gateway: the card went `open` → `answered`), and the spec was proven
> load-bearing by restoring the pre-fix behaviour temporarily: it fails on
> "a close must not eat the draft the user was typing into that same question", and passes
> with the fix. The history below is kept as written.


Rule 3 ("no Question may vanish instantly") is proven at two levels and missing at the third.

## What exists

| level | spec | what it proves |
| --- | --- | --- |
| client model | `spec/client/question-graceful-close-spec.mjs` | a terminal event settles the row with a deadline; the draft survives until retirement |
| client model | `spec/client/question-close-paths-spec.mjs` | the X and the bottom Dismiss settle at the same window; drafts die at retirement |
| browser | `spec/ui/playwright/answer-feedback-playwright.mjs` | the *click* is acknowledged before the held POST returns; the row is `settled` and the box survives as `Resubmit` |
| browser | `spec/ui/playwright/inbox-draft-preservation-playwright.mjs` | a draft survives answering a **different** question |

## The hole

Nothing in a real browser proves the case the rule was written for: a `question.answered` event arriving
**from elsewhere** (another tab, an agent revoking, a dismissal) while the user is typing into that very
question. The existing browser draft spec deliberately types into `q-draft-a` while answering
`q-draft-b`, so a regression that cleared the *same* question's draft on a terminal event would pass
every browser gate.

## Why it is missing

The Playwright fixture serves questions through **route interception** (`**/api/v1/questions**`), which
is a snapshot, not a live channel. There is no way for a spec to say "now deliver a live event".

There *is* a seam to build on: the fixture's runtime exposes `emitEvent(type, payload)`
(`spec/ui/stagehand/stagehand-test-utils.mjs:829`), which emits on the runtime's own emitter, and the
real server's `RuntimeEventGateway` (`src/server/runtime-event-gateway.mjs`) is what fans events out to
connected SSE clients. The fixture already uses `emitEvent('frame.added', …)` in its frame merge path
(`:607`), so frame events demonstrably travel to the browser — the question path has simply never been
driven that way.

## Next step (in order)

1. Confirm the wiring end to end: in a scratch spec, `fixture.frameRuntime.emitEvent('question.answered', { question: { id, status: 'answered' } })` and assert the Inbox card's `data-question-status` changes without any route interception. If it does not, find which subscriber the gateway needs and wire the fixture's runtime to it.
2. Write the spec: serve one open question, type into **that** question, emit the terminal event, assert the row is still present with `data-question-settled="true"` **and the typed text is still in the box**, then let the window expire and assert both go.
3. Prove it fails against a deliberately broken source (revert the retire-time draft clearing for the run) — otherwise it is a test that cannot fail.

Step 3 is the part that matters: the client-model specs already assert the behaviour, so a browser test
that passes for the same reason adds nothing. It earns its place only if it catches the regression the
model specs would miss.
