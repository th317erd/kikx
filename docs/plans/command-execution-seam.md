---
title: Command execution seam — review and refactor plan
status: proposal
doc_type: plan
audience: [developers, maintainers]
applies_to: development-v3
created: 2027-01-01
---

# Command execution seam — review and refactor plan

**Current documentation — Kikx v3 (unreleased).** Status: proposal — authored and reviewed in the owner round of 2027-01-01; implementation has not started.

Owner question (2027-01-01): the claim that a plugin would have to "reimplement
timeouts, output caps and process groups" in order to run a command as a
different user "sounds like smell" — that the execution path was not properly
polymorphic. This document is the review, and it starts by correcting the claim
that prompted it.

## 1. The correction first

**The layering is sound.** `ExecTool._execute()` is four lines and delegates to
the `ProcessManager`; the `ProcessManager` requires an injected
`commandExecutor` (duck-typed: anything with `startProcess()`), and the concrete
`LocalCommandExecutionService` is constructed once in `create-server.mjs` and put
on the context as `commandExecutor`.

That is dependency injection at the right level. A caller that wants different
execution behaviour replaces **one object**, not the tool, and the tool and the
manager are untouched.

So the earlier statement was wrong in the part that mattered: you do **not**
have to reimplement timeout handling, output caps or process-group killing to
change *how* a command is started — only to replace the entire executor, which
nobody should need to do for the accounts work.

## 2. What actually does smell

Four things, in order of how much they will hurt.

### 2.1 The execution request is a closed shape with silent drops

`normalizeExecutionRequest()` builds a fixed object literal — command, cwd, env,
shell, stdin, timeoutMs, exitStdioGraceMs, startedAt — and **ignores every key it
does not recognise**. A caller that passes `uid: 1005` today gets no error and no
effect: the attribute vanishes.

That is the real obstacle to per-bot accounts. Adding an execution identity
means editing three places in two modules (the normaliser, the request, the spawn
options), and until all three are edited the property is silently dropped —
which is exactly the failure mode that hid the Kikx mailer defect (a swallowed
error behind a `200`).

### 2.2 Spawn options are constructed inline, mixed with policy

`spawnLoginShellCommand()` builds its `spawn()` options inline
(`cwd`, `env`, `detached`, `stdio`) inside the same function that owns the
timeout ladder, stdin writing, and the stdout/stderr capture and caps.

Adding an identity is not a hard change in lines; it is a hard change in
*responsibility*: the function is already doing transport, policy and lifecycle,
and the identity decision would land in the middle of it.

### 2.3 Tri-state options have already caused two defects

The file documents both, in comments:

- `defaultTimeoutMs: options.defaultTimeoutMs ?? null` made **every async exec
  unbounded**, because `null` read as "no deadline" instead of "unset"
  (`?? null` on an absent option is not the same as leaving it absent).
- `maxCaptureBytes` / `maxOutputBytes` are two names for one cap, resolved by a
  branch that has to keep naming which spelling the caller used.

Null-versus-undefined as a semantic distinction, on primitives, is the smell
behind both. It is the kind of bug that returns every time a new option is added.

### 2.4 Policy ownership is split and explained in comments

Timeout defaults live in the service; `ProcessManager` passes
`allowNoTimeout: true`; output caps live in the service (ten references) while
the manager streams to files. Each decision is defensible — but the fact that
the code needs comments saying *who wins* means the contract is not expressed in
types or in one place.

## 2a. Shell portability — a confirmed defect, not a smell

Found while reviewing the executor, and recorded separately because it is a bug
rather than a design question.

**Today the exec tool is Unix-only in practice**, whatever the platform:

- `create-server.mjs` constructs `LocalCommandExecutionService` with **no `shell`
  option**, so the constructor falls back to `ambient.SHELL || '/bin/bash'`.
- `spawnLoginShellCommand()` hardcodes `spawn(shell, [ '-lc', command ])`; `-lc`
  is a bash/sh convention.
- On Windows, `SHELL` is normally unset, so the tool would try to execute
  `/bin/bash` (absent) with an invalid flag. The failure is at spawn time, so
  every command fails, not just unusual ones.
- `ProcessManager` already branches on `process.platform === 'win32'` for signal
  handling, so the surrounding code contemplated Windows — the executor simply
  never followed.

**Consequence for the accounts work:** per-bot identities in a Linux container are
unaffected (the container always runs bash, including on a Windows host). The
*host install* is the case that needs a platform-aware shell, because a
non-container install must use PowerShell or `cmd` on Windows and bash on Unix.

**What it needs**

A shell descriptor resolved from the platform, not a hardcoded flag:

| platform | argv | startup files |
| --- | --- | --- |
| Unix | `[shell, '-lc', command]` | login profile (`/etc/profile`, then `~/.profile` / `~/.bash_profile`) |
| Windows / PowerShell | `[pwsh, '-NoLogo', '-Command', command]` | `$PROFILE` unless `-NoProfile` |
| Windows / cmd | `[cmd, '/d', '/c', command]` | `AutoRun` from the registry |

Expose it as a small contract — `startup: 'login' | 'none'` — mapped per platform,
with `login` the default on Unix, and `none` available because a startup file is
arbitrary code executed before every command.

**Acceptance tests**

1. On Unix, a command runs through a login shell and sees `~/.profile` exports.
2. `startup: 'none'` runs without loading profile files on the same platform.
3. On Windows the tool uses the platform shell — no attempt to execute
   `/bin/bash`, and no `-lc` flag reaches PowerShell or `cmd`.
4. The configured shell path is reported in the exec result, so a wrong shell is
   visible rather than guessed.
5. Container images are unaffected: bash remains the shell inside the image even
   when the host is Windows.

**Note on layering:** with no host-targeted execution (see the accounts plan), only
one layer of startup files runs — the container account's. An earlier draft of
this design had two (container profile, then remote login profile over SSH); that
subtlety disappears once a bot reaches the host by running `ssh` itself.

## 3. What not to change

- **Do not** make `ExecTool` polymorphic or plugin-overridable for this. The
  injection point already exists one level down; overriding the tool would
  duplicate the manager and reintroduce the very smell being fixed.
- **Do not** split the service into transport + policy "for cleanliness". The
  split is already there in spirit (`startProcess` vs `spawnLoginShellCommand`);
  it needs a parameter object, not more modules.
- **Do not** rewrite the timeout ladder. It is the most bug-prone code in the
  file and it now has documented history; changing it in the same refactor makes
  regressions unattributable.

## 4. Proposed refactor (small, staged)

### Stage 1 — strict request validation

Replace the silent-drop normaliser with an explicit schema: known keys are
normalised, **unknown keys throw** (or log once at debug level if a caller
proves the need). This is a behaviour change and needs its own test lane: a
request carrying `uid` before Stage 3 must fail loudly rather than be ignored.

### Stage 2 — one option name per meaning

Collapse `maxCaptureBytes`/`maxOutputBytes` to one name with a deprecation
warning for the other; replace `?? null` sentinels with an explicit
`{ provided: boolean, value }` or an enum (`'default' | 'none' | ms`). The
existing comments become tests: "absent means default", "`null` means nothing",
"`0`/'Infinity' means no deadline".

### Stage 3 — execution identity as a first-class field

- Add `identity: { uid, gid, groups?, home? } | null` to the request, default
  `null` = current process identity (today's behaviour, unchanged).
- Resolve it from an **injected provider** (`resolveIdentity(botId)`), not from
  caller-supplied `uid`/`gid`. A tool call may never name a numeric identity.
- `spawnLoginShellCommand()` passes `uid`/`gid` (and adjusts `HOME`/`USER` when
  an identity is present). Node supports both natively.
- Failure to set the identity (EPERM) is a **hard error**, never a silent fall
  back to the current user.

### Stage 4 — one place owns policy

Move the effective timeout and output-cap resolution into one documented
function that both `startProcess` and `exec` call, so "who wins" is code rather
than a comment.

## 5. Acceptance tests (stage 3 is the one that matters)

1. `identity: null` → behaves exactly as today (byte-identical output for a
   fixed command).
2. `identity: {uid,gid}` for a user the process may switch to → the child runs
   as that uid (`id -u` in the output).
3. A request naming `uid` directly → **rejected**, because only the provider
   decides.
4. Identity switch with insufficient privilege → **hard failure**, no fallback.
5. An unknown request key → rejected, not silently dropped.
6. Timeout semantics: absent / `null` / `0` / `"Infinity"` each behave as
   documented, tested in one table.

## 6. Honest assessment

The execution path is **not** badly architected; it is injected and layered
correctly. The smell is narrower and more specific: **a closed, silently
permissive request shape, and tri-state primitive options**, both of which have
already produced real defects and both of which stand directly in the way of
running a command as another user. The refactor above is a few hundred lines of
careful change, not a rewrite — and Stages 1–2 are worth doing even if the
accounts work never proceeds, because they remove a class of silent failure.
