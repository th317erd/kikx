# Issue: QuestionFrame answer submit fails with "Can not send answer. Operation timed out."

- **status: current**
- **Filed:** 2026-12-31 (owner report, user ask 2026-12-31T05:03Z)
- **Severity:** high — the primary owner↔agent answer channel appears broken; the user cannot tell whether their answer landed.
- **Environment stamp:** `date -Is` = `2026-12-30T23:25:34-07:00`; repo HEAD = `bafaee564fd1bcc79fbc47cc51ca58dc47f9f7c2`; staged files = 0; porcelain = 3 known foreign entries (`spike-results.json` M, `MEMORY-2026-12-28.md` ??, `docs/plans/kikx-zoho-smtp-walkthrough.md` ??) — untouched by this investigation (repo READ-ONLY).
- **Landing path recommendation:** `docs/reports/questionframe-answer-timeout-2026-12-31.md` + `docs/README.md` `./reports/` index line.

## Verbatim user report

> "I keep getting an error message 'Can not send answer. Operation timed out.' when I attempt to answer in QuestionFrame in Kikx."

## 1. Exact-string grep verdict (measured)

The literal string **"Can not send answer" does not exist anywhere** in this checkout or its reachable history:

- `grep -rn "Can not send answer"` over the whole workspace (`/home/wyatt/Projects/kikx-workspace/`, excluding `node_modules`/`.git`): **RC=1, zero matches**.
- `grep -rni "can not send"` over the repo: zero matches. `git log -S "Can not send answer" --all`: empty. `git log -S "Operation timed out"`: empty.

The **actual renderer** of the first clause is `"Could not send the answer"`:

- `src/client/components/kikx-question-frame.mjs:636` — `_setPhase('error', result.message || 'Could not send the answer.')` (rejected-result path).
- `src/client/components/kikx-question-frame.mjs:645-646` — rejection path composes `` `Could not send the answer: ${error.message}` `` or falls back to `'Could not send the answer.'`. **This is the QuestionFrame renderer.**
- Sibling surfaces: `src/client/components/kikx-inbox-view.mjs:502-503` (Inbox answer path, same template), `src/client/components/kikx-question-card.mjs:48` (`SUBMIT_FAILED_HINT = 'Could not send the answer.'`).

So the UI text the owner saw is almost certainly `Could not send the answer: Operation timed out` (user paraphrased the first clause). The tail `Operation timed out` is **not a repo-authored string either** (zero matches repo-wide) — it arrives verbatim through `error.message`, i.e. it is produced below the app (browser/network layer; wording matches OS/proxy connection-timeout text). That attribution is **inference** (§6); the composition point is measured: no wrapping occurs between `fetch` and the renderer — `postJSON` → `readResponse` (`kikx-app-helpers.mjs:3`) only builds errors for non-2xx HTTP bodies, while an aborted `fetch` throws before `readResponse` runs.

## 2. Trace UI → fetch → endpoint → handler, and the exact deadline that fired (measured)

1. **UI submit:** `kikx-question-frame.mjs:598` `_submit()` → line 620/621 picks `handler(...)` or `app._submitQuestionAnswer(...)`; `kikx-app.mjs:441` wires `_submitQuestionAnswer = (…) => submitQuestionAnswer(this, …)`; the Inbox plumbing (`kikx-inbox-view.mjs:390`) resolves to `app._postJSON` (`kikx-app.mjs:357`) → `postJSON`.
2. **Client deadline — THE fired deadline:** `src/client/components/kikx-json-api.mjs:12` `DEFAULT_REQUEST_TIMEOUT_MS = 15000`; `:14-19` `timeoutSignal()` builds `AbortSignal.timeout(timeoutMs)`; `:27-28` `requestJSON` defaults `timeoutMs = 15000` and attaches the signal; `:64` `postJSON` is the POST used by the answer path. **After 15 s the fetch is aborted client-side**, `fetch` rejects, and `kikx-question-frame.mjs:645` renders `` `Could not send the answer: ${error.message}` `` → the reported message.
3. **Endpoint:** `POST /api/v1/questions/:id/answer` — matcher `src/server/routes/route-matchers.mjs:194` (`/^\/api\/v1\/questions\/([^/]+)\/answer$/`), handled in `src/server/routes/question-routes.mjs:101` (route match) with the work at `:203` `await answerService.submitAnswer(...)`.
4. **Server handler — all awaited BEFORE the 200:** `src/core/questions/question-wake.mjs:72` `submitAnswer()` awaits, in order: `:77` `questionsStore.answerQuestion` (store write: `question-answering.mjs:75` `aeordb.putFile` + `:76` `writeIndexes`, under `withLock`), `:97` `cancelQuestionSchedule`, `:105` `patchQuestionFrameContent` (frame-runtime patch), `:139` `deliverAnswer` (the wake to the asking agent; `:142` failure path adds `markUndeliverable` + a second frame patch at `:148`). Only then does `question-routes.mjs:~240` write the 200.
5. **No server-side request timeout exists to cap this:** `grep -rn "timeout" src/server/index.mjs` → zero hits. So the only deadline in the loop is the **client's 15 s AbortSignal**; if any server leg (typically `deliverAnswer`, or a contended store lock) runs past it, the client shows the timeout error **while the server keeps processing and may still store the answer.**

## 3. Awaited slow work that can exceed 15 s (cited; latency itself unmeasured)

- `question-wake.mjs:139` `deliverAnswer(...)` — wake/routing delivery to the asking agent; the largest and least bounded await (network/agent-manager dependent).
- `question-wake.mjs:105` + `:148` `patchQuestionFrameContent(...)` — frame-runtime writes on both success and undeliverable paths.
- `question-wake.mjs:97` `cancelQuestionSchedule(...)` — caught and logged on failure, but awaited.
- `question-answering.mjs:24` `store.withLock(id, …)` + `:75-76` `putFile`/`writeIndexes` — serialized per question; a held lock (concurrent revise/second answer) queues the submit.
- Client side also retries once after a 401 refresh (`kikx-json-api.mjs:34-41`), each attempt with a fresh 15 s budget — not the primary path but it doubles the ceiling on auth flaps.

**Measured:** these awaits sit on the request path before the response. **Not measured:** actual wall-clock durations — see §4.

## 4. Server logs (first-party access verdict)

**Not accessible as a file from this agent — stated, not invented.** The live dev server (PID `180444`, `node src/server/index.mjs`, spawned by `scripts/start-kikx-dev.mjs:44`) has `fd/1`/`fd/2` → `socket:[56903981]` (pipe into the supervisor), not a readable log file; no `*.log` exists in the repo root, and `/tmp/kikx-*.log` are Dec-29 unit-test runs, unrelated to answer requests. No timestamped server evidence for the reported failures could be quoted.

## 5. Spec grep verdicts (pinned vs unhandled)

Pinned:
- `spec/client/client-boot-performance-spec.mjs:14,29-30` — asserts an `AbortSignal` timeout is attached and `DEFAULT_REQUEST_TIMEOUT_MS > 0` (**only positivity, not the 15 000 value or its relation to server latency**).
- `spec/client/answer-feedback-spec.mjs:155,204,247`, `spec/client/question-frame-spec.mjs:391`, `spec/client/question-default-answer-revision-spec.mjs:414` — pin the `'Could not send the answer…'` **message rendering** on mocked `{ok:false}` results.

Unhandled (no spec found):
- No spec exercises an **abort/timeout during `POST /questions/:id/answer`** (nothing asserts the UI state, draft retention, or row revert when `fetch` rejects with a timeout — the specs mock the rejection, they never let the 15 s deadline fire).
- No spec ties the client timeout to the server's `submitAnswer` duration (no end-to-end deadline contract).
- `Operation timed out` / `Can not send` appear in **zero** specs.

## 6. Edge cases — inference vs measurement, explicitly labeled

- **Measurement:** the abort does not cancel server work — `AbortSignal.timeout` aborts only the client's `fetch`; the server handler at `question-routes.mjs:203` has no cancellation link to it. *(measured from code structure: no request-scoped abort propagation exists in `src/server`.)*
- **Inference:** the answer likely lands anyway whenever the slowness is in `deliverAnswer` — i.e. the error can be a **false failure**: agent woken, UI red. This is the worst case, because the user retries → a second POST, which owner rule 4 explicitly allows (`question-answering.mjs:33-40`, `answerPostCount` increments and "each post … re-wakes the agent") → duplicate wakes are possible.
- **Inference:** intermittency tracks wake-delivery latency (agent busy/provider slow) and store-lock contention; expected to correlate with the same conditions that already delay wakes — unverified without logs (§4).
- **Measurement:** on error the Inbox reopens the row (`kikx-inbox-view.mjs:514` `revertLocalSettlement`) and QuestionFrame keeps the draft (draft is cleared only on success, `kikx-question-frame.mjs:642` area — `clearAnswerDraft` runs in the `ok` branch only), so no user text is lost.
- **Inference:** the `Operation timed out` wording being absent from the repo suggests an OS/proxy-layer message surfaced raw; if it is a proxy timeout below 15 s, the abort signal may not even be the fired deadline — distinguishing the two needs the browser devtools/network timing, which this agent could not read. Both remain plausible; only the 15 s `AbortSignal` is code-visible.

## Expected vs actual

- **Expected:** submitting an answer either completes within the deadline and shows "Answer sent.", or the failure states plainly whether the answer was stored (`Answer saved…` states already exist for the delivered/pending split at `kikx-inbox-view.mjs:~477`), never surfacing a raw transport string.
- **Actual:** after ~15 s the frame renders `Could not send the answer: Operation timed out` while the server may still be processing; the user cannot distinguish "not sent" from "sent late", and retrying can double-send.

## Reproduction (inferred from the measured path — not executed here)

1. Run the dev server; open a session containing an open Question.
2. Make the answer POST slow >15 s (e.g. throttle/block the agent wake path, or add an artificial delay in `deliverAnswer`), submit an answer in the QuestionFrame.
3. Observe the red error phase at ~15 s (`AbortSignal.timeout(15000)`), then check the question store afterwards — the answer is stored despite the error.

## Suggested fix directions (not implemented — coordinator owns repo writes)

1. Decouple durability from delivery: have the route respond 200 as soon as the answer is stored + frame patched, with `deliverAnswer` completing in the background (the `pending` third state at `question-routes.mjs:~236` already models "stored, wake queued" — widen its use so wake latency can never exceed the client deadline).
2. Raise/parameterize `DEFAULT_REQUEST_TIMEOUT_MS` for the answer POST specifically (pass `timeoutMs` through `postJSON`), keeping 15 s for cheap reads.
3. Render a faithful message on `TimeoutError`/abort: "The answer may still be saving — check before retrying" instead of the raw `error.message`.
4. Add the missing spec: an aborted answer POST must keep the draft, show the ambiguity-aware message, and a retry must be safe/idempotent against `answerPostCount`.
