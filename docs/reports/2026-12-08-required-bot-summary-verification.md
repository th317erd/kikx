# Bot-provided required question summary — verification record

Status: completed (historical verification record, current for commit d624c091+).

Measured 2026-12-08T21:19–21:21Z by Zav. Every claim below is from a tool frame produced
this turn; nothing is carried over from a prior summary.

## What is being verified

Commit `d624c091` "feat(questions): summary is BOT-PROVIDED and REQUIRED on the ask-user
tool", 9 files, +94/−18.

**Provenance, stated plainly:** this commit was authored *and committed* by
`Wyatt Greenway <th317erd@gmail.com>` at 2026-12-08T14:19:19−07:00 (21:19:19Z), i.e. the
owner committed it himself, roughly 21 seconds before my first measurement this turn.
I did not author it. I am verifying it, not claiming it.

The todo item that tracks this work
(`Kikx: land the bot-provided required question summary`) still described the set as
"uncommitted at 72e034b4" and "6 files". Both were stale; the notes have been corrected.

## Verification 1 — the code does what the commit message says

Read by `grep` against committed bytes at `d624c091`, not against the message.

| Layer | Location | What is there |
|---|---|---|
| Schema | `src/core/tools/ask-user-tool.mjs:48-52` | `summary` string, `minLength: 1`, `maxLength: 160` |
| Required | `src/core/tools/ask-user-tool.mjs:82` | `required: [ 'text', 'summary' ]` |
| Execution | `src/core/tools/ask-user-tool.mjs:194-199` | empty → throws `summary is required`; >160 → throws with the length; trimmed copy written back |
| Persistence | `src/core/questions/questions-store.mjs:138` | `summary: entry.summary \|\| null` |
| Frame echoes | `ask-user-tool.mjs:255, :274, :355` | summary carried on the emitted `Question` frame and both result echoes |
| Client normalize | `src/client/state/questions-state.mjs:128-129` | trim-or-null, so legacy rows without a summary stay renderable |
| Render | `src/client/components/kikx-question-frame.mjs:398-403` | renders `question.summary` **verbatim**; the 160-char slice at `:401` is a guard, and first-line truncation is legacy fallback only |

"The schema declares, execute enforces" is true as written: the schema is advisory to the
model, `:194-199` is the authority.

## Verification 2 — reachability from a production entry point

`src/core/tools/register-built-in-tools.mjs:132` — `[ 'ask-user', AskUserTool ]`.

This is not a module with only its own passing spec; it is registered in the built-in tool
table. Note also `src/core/tools/question-tools.mjs:43`: `QuestionCreateTool extends
AskUserTool` with **no** `inputSchema` or `_execute` override, so `question-create`
inherits the requirement too. That is a real side effect — existing agent callers of
`question-create` that omit `summary` will now throw.

## Verification 3 — the tests, with a negative control

Isolated detached worktrees, `node_modules` symlinked, `node --test --test-reporter=tap`
over the five relevant specs:
`question-summary-spec`, `ask-user-tool-spec`, `question-dedupe-spec`,
`question-acknowledged-at-spec`, `ask-user-context-refs-isolation-spec`.

| Arm | Tree | Result |
|---|---|---|
| A | committed `d624c091` | **30 tests, 30 pass, 0 fail** |
| B (control) | specs from `d624c091`, `src/` reverted to parent `72e034b4` | **30 tests, 27 pass, 3 fail** |

Arm B's three failures are precisely the tests that pin this behaviour:

```
not ok 3  - the collapsed summary is the BOT-PROVIDED summary, not a truncation (owner correction)
not ok 29 - the schema REQUIRES a short bot-provided summary on every question
not ok 30 - calling the tool without a summary is rejected
```

The suite therefore discriminates: it fails without the change and passes with it. A
green run here is evidence, not merely the absence of a signal. (Scratch worktrees were
removed and `git worktree prune` run afterwards.)

## Verification 4 — non-regression, full unit lane

`node scripts/run-test-lanes.mjs unit` on the committed tree `d624c091`:

```
ℹ tests 4103   ℹ suites 5   ℹ pass 4071   ℹ fail 0   ℹ cancelled 0   ℹ skipped 32
=== lane: unit -> PASS (exit 0, 26628 ms, 4071 executed / 4103 registered / 32 skipped) ===
LANES_RAN=1   LANES_EXIT=0   RC=0
```

The commit message asserted "full unit lane exit 0". That assertion is now independently
measured and holds.

## What this does NOT establish

- **No live-service or UI lane was run.** The lane summary itself reports
  `NOT RUN ui:playwright / ui:stagehand / ui:puppeteer / proof:live-boot`. Nothing here
  proves the summary renders in a browser. The render assertion is a unit-level claim
  about a DOM helper.
- **Not deployed.** `127.0.0.1:3001` is PID 1530 under `kikx-dev-run.service`;
  `:3002` is PID 440739 under `kikx-dev2-run.service`. Whether either has restarted onto
  `d624c091` was **not** measured. Source being correct is not the service serving it,
  and "serving" here would still be unproven without a browser check.
- **`kikx-wake.service` is failed** (observed in the same `systemctl --user` listing).
  Unrelated to this change, recorded because it was seen, not investigated.

## Incidental observations (not fixed, not mine)

- `AUTHORISATION-release-build-2026-12-08T1856Z.md.sha256.txt` in the repo root is 0 bytes,
  mtime 2026-12-08 11:56:11−0700. An empty file is not an authorization record. It is
  untracked and belongs to l8ros work, which is not this project's concern — left in place.
- ~55 `/tmp/zav-*` scratch artifacts from earlier turns remain. `zav-psk-dev.raw` (21 bytes)
  and `zav-psk-rel.raw` (0 bytes) are non-hex, so not credentials in a usable form. Not
  deleted, because several may be referenced by pending decisions.

## Amendment — the restart gap is now measured (2026-12-08T21:24Z)

The section above says whether either server restarted onto `d624c091` was **not**
measured. It is measured now, and the answer is **no for both**:

| Server | Process start | Sources written | Serves `d624c091`? |
| --- | --- | --- | --- |
| `:3001` `kikx-dev-run.service`, PID 1530 | 2026-12-08T13:07:24−0700 | 14:14:12–14:14:21 | **No** — started 67 min before the writes |
| `:3002` `kikx-dev2-run.service`, PID 440739 | 2026-12-08T14:14:23−0700 | 14:14:12–14:14:21 | **No** — started 2 s after the writes, 4m56s before `d624c091` (14:19:19) |

Method and the trap it avoids: `GET /health` reports a `version` field, and it reads
`adb54406+dirty` on `:3001` and `72e034b4+dirty` on `:3002`. **The field is not
evidence of loaded bytes.** `src/server/version.mjs:12-27` memoizes one string per
process (`let memo`) and computes it from `git rev-parse --short=8 HEAD` in the
process cwd at first resolution. `:3001` booted at 13:07:24 exactly and reports the
*current* HEAD because its first `/health` call happened after 14:21 — i.e. from
this very investigation. Both processes share cwd
`/home/wyatt/Projects/kikx-workspace/kikx` (`/proc/1530/cwd`, `/proc/440739/cwd`),
so a live git read in either would return the same hash; the two disagree, which
is what proves the memo rather than the git state.

What this does NOT establish: no browser or UI lane ran, so I have not observed
the summary rendering, and I have not performed a restart. `kikx-dev2-run` is
`scripts/dev-watch.mjs` with an active source watcher; its last reload was
14:14:22 (journal). No reload occurred after `d624c091` was committed, so the
watcher did not pick the commit up either.

Specs at HEAD are green and are re-measured, not recalled: 9 + 4 + 11 + 3 + 3 =
**30 tests, 30 pass, 0 fail** across `ask-user-tool-spec`, `question-summary-spec`,
`question-dedupe-spec`, `ask-user-context-refs-isolation-spec` and
`question-acknowledged-at-spec`, all `rc=0` at `adb54406`.

Correction to the commit message claim above: author and committer are both
`Wyatt Greenway` because `git config --global user.name` is that value on this
host, so authorship is **not** evidence of who wrote the commit. The verification
record's contents match this agent's work, which is an inference, not proof.

### Process note (2026-12-08T21:24Z)

While correcting one sentence in this amendment I called `write-file` without
realising it defaults to overwrite; it truncated this file from 7,936 B to 512 B.
Recovery: the pre-amendment 104-line version was committed at `adb54406`, so
`git checkout -- <file>` restored all 5,587 B and the amendment was re-appended.
No committed content was lost. The lesson is the tool contract, not the file.
