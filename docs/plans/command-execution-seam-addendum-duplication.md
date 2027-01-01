---
title: Command execution seam — addendum, what is actually duplicated
status: proposal
doc_type: plan
audience: [developers, maintainers]
applies_to: development-v3
created: 2027-01-01
extends: docs/plans/command-execution-seam.md
---

# Command execution seam — addendum

**Current documentation — Kikx v3 (unreleased).** Status: proposal — authored and reviewed in the owner round of 2027-01-01; no implementation has been written for this addendum.

Owner question (2027-01-01): when told that supporting per-user execution would
mean "rerouting or reduplicating a lot of functionality", the owner replied that
this "sounds like smell — it sounds like it was not properly architected to be
polymorphic".

The parent document (`command-execution-seam.md`) answers *is the layering
sound?* and concludes: yes, it is injected and layered correctly, and the real
smell is a closed, silently-permissive request shape plus tri-state options.

This addendum answers the question the parent document does not: **how much is
already duplicated today?** The measurements below were taken independently of
the parent document, on a clean checkout, and corroborate its central finding
without having read it first.

## 0. Ground truth this was measured against

| Item | Value |
|---|---|
| atlas checkout | `aec9e80c` (`fix/transcribe-model-download-integrity`), porcelain clean |
| desktop checkout | `4d663e19` (`main`), `aec9e80c` confirmed ancestor |
| exec-path source identity | the four core files are **byte-identical** on both checkouts (sha256 prefixes `11cfefe0`, `5ba45ed0`, `4f22f050`, `50e4609a`) |

So every line reference below holds for both checkouts. The parent document was
committed on the desktop as `4d663e19` and is **not present on atlas**.

## 1. Duplication inventory (measured)

Search basis: `grep -rn` over `src/`, `--include=*.mjs`.

### 1.1 `resolveContextService` — 17 files, one body

| Variant | Files | Lines each |
|---|---|---|
| A — sha256 `3006e7f2…` (byte-identical) | **16** | 14 |
| B — sha256 `51c74b96…` (`team-tools.mjs:458`, uses `context?.services?.context`) | 1 | 14 |

Total duplicated source for this one helper: **254 lines**.

Variant A files (`file:line` of the definition):

| File | Line |
|---|---|
| `tool-output-get-tool.mjs` | 67 |
| `ocr-tool.mjs` | 51 |
| `script-plan-tool.mjs` | 181 |
| `database-tools.mjs` | 430 |
| `todo-tools.mjs` | 554 |
| `ask-user-tool.mjs` | 491 |
| `agent-tools.mjs` | 450 |
| `feedback-tool.mjs` | 78 |
| `cwd-tools.mjs` | 93 |
| `tool-execution-service.mjs` | 323 |
| `tool-output-search-tool.mjs` | 94 |
| `process-tools.mjs` | 245 |
| `tool-output-grep-tool.mjs` | 128 |
| `exec-script-tool.mjs` | 179 |
| `tag-tools.mjs` | 141 |
| `exec-tool.mjs` | 76 |

Variant B is not a deliberate variation — it is the same idea written against a
different null-guard convention. The divergence is accidental, and it is the
kind that will drift.

### 1.2 `resolveProcessManager` — 3 files, identical

`exec-tool.mjs:68`, `exec-script-tool.mjs:171`, `process-tools.mjs:237`. Each is
7 lines; only the thrown message differs (`exec requires…`, `exec-script
requires…`, `exec tools require…`).

### 1.3 `normalizeEnvironment` — 2 incompatible implementations

| File | On `null` value | On non-string value |
|---|---|---|
| `local-command-execution-service.mjs:439` | **deletes** the key (`delete env[key]`) | `String(value)` — coerces |
| `exec-script-tool.mjs:154` | n/a (only `null` map allowed) | **throws** `TypeError` |

Two different contracts for the same parameter name. See §3 — this one is a live
defect, not a style note.

### 1.4 `normalizeTimeout` — 2 unrelated functions, same name

`local-command-execution-service.mjs:407` and `runtime-shutdown.mjs:164`. Not
duplication in the harmful sense (different domains), but listed so a reader does
not assume they share a contract. They do not: the shutdown variant takes a
`fallback` and never throws; the exec variant takes a `fieldName` and always
throws.

## 2. Spawn sites — three, not one

Only one of the three goes through the `ProcessManager` seam.

| # | Site | Primitive and its own policy | Through the seam? |
|---|---|---|---|
| 1 | `local-command-execution-service.mjs:184` | `spawn()` | **yes** — this *is* the seam; both `exec` and `exec-script` reach it |
| 2 | `transcribe/whisper.mjs:41` | `execFile()`, `timeout: 180_000`, `maxBuffer: 16 MiB` | **no** |
| 3 | `server/version.mjs:21` | `execFileSync()`, `timeout: 2000` | **no** |

Call sites that reach the seam, both via `ProcessManager.start`:

- `exec-tool.mjs:61` → `resolveProcessManager(this.context).start(params, …)`
- `exec-script-tool.mjs:113` → `processManager.start({ … })`

`ProcessManager` declares `start()` at `process-manager.mjs:95`, requires an
injected `commandExecutor` at `:75-76`, and calls `commandExecutor.startProcess`
at `:112`.

**Consequence for the accounts work:** an execution identity added to the seam
covers both `exec` tools. It does not automatically cover whisper or version, and
it must cover whisper — a per-bot account that can run arbitrary commands but
whose transcriptions run as the server user is not a boundary. Whisper is also
the *only* place with its own ad-hoc timeout and buffer cap that have nothing to
do with the service's policy (`180_000` ms and 16 MiB, versus the service's
15-minute default and 8 MiB cap).

## 3. The live defect this exposes

The `exec` tool's schema declares `env` as an object whose values are strings
(`exec-tool.mjs:37-43`), and the service deletes keys whose value is `null`
(`local-command-execution-service.mjs:439`+). The `exec-script` input normaliser
throws on exactly those values (`exec-script-tool.mjs:154`+). So:

- a caller passing `{env: {DEBUG: null}}` to `exec` gets the variable deleted;
- the same intent through `exec-script` is a hard `TypeError`;
- and a JSON-schema-validating caller cannot express the deletion at all, since
  `type: 'string'` excludes `null`.

That is the same class of defect the parent document identifies in §2.1 — a
parameter whose accepted shape depends on which of two layers you ask. It costs
nothing to fix and should be fixed before an identity field is added beside it,
because the identity field will otherwise inherit the ambiguity.

## 4. Is the architecture polymorphic? Two separate verdicts

The parent document's verdict (§1, §6) is correct and this addendum does not
disturb it: **the seam is properly injected.** Replacing *how* a command starts
means replacing one object (`commandExecutor`), and neither the tool nor the
manager changes.

But "polymorphic" and "not duplicated" are different properties, and the owner's
instinct was answering the second one. Measured honestly:

- **The spawn seam is not duplicated** — one `spawn`, one executor.
- **The layers in front of it are duplicated 17-fold**, and the two tools that
  use the seam each carry a private input contract.
- **Two of four subprocess users bypass the seam entirely.**

So the cost of the accounts work is not "reimplement timeouts, output caps and
process groups" — the parent document is right that this is avoidable. The cost
is that a fifth caller would be written by copying `exec-tool.mjs`, because that
is what the codebase currently rewards: `resolveContextService` has already been
copied into 16 new files, and `exec-script-tool.mjs` copied its environment
normaliser and its `resolveProcessManager` rather than sharing them.

That is a real smell, but it is a *tooling ergonomics* smell, not a layering
smell. It is cheap to remove.

## 5. What this adds to the staged plan

Stage 0 — **extract the shared tool plumbing** (independent of the accounts
work, no behaviour change):

1. Move `resolveContextService` (variant A) and `resolveProcessManager` into
   `src/core/tools/tool-context.mjs`; update the 16 and 3 importers
   mechanically. Fold variant B (`team-tools.mjs`) into variant A once reviewed —
   the two differ only on a null guard.
2. Collapse `normalizeEnvironment` to one implementation with one documented rule
   for `null` values, and make both tools' JSON schemas agree with it (either
   allow `null` in `exec`'s schema, or remove delete-via-null from the service).
3. Route `whisper.mjs` through the injected executor, or — if its callback style
   is a deliberate constraint — document *why* it is outside the seam and give it
   the same policy object rather than its own literals.

Then Stages 1–4 of the parent document proceed unchanged. Stage 0 makes Stages
1–4 cheaper: there will be one place to add strict validation instead of
seventeen files that each re-derive context, and two tools that disagree about
what `env` means.

## 6. Not verified

- **No test was run for this document.** The measurements are static
  (`grep`/`awk`/`sha256sum`) plus a two-checkout comparison. The claim that
  extracting the helper is behaviour-preserving is an inference from the bodies
  being byte-identical, not a demonstrated refactor.
- The 17-file count was measured twice with conflicting first results (20, then
  17); **17** is the figure reproducible from the commands in §1.1.
- Whether `transcribe/whisper.mjs` *can* use the seam was not investigated past
  reading its call site. It is callback-style `execFile`; the seam is
  promise-returning, so the port is not a rename.
- `runtime-shutdown.mjs:164` is listed by grep only; its body was not read in
  full, so the "never throws" characterisation rests on its parameter name.
