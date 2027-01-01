---
title: Tilde ~/ and relative src/... paths fail in tool path parameters — no expansion anywhere, and the session CWD is never auto-set for ShellTool executions
status: current
doc_type: defect-writeup
date: 2027-01-01
severity: high
env: 2027-01-01T14:40:54-07:00
head: b76c47f2115f9e2c83a74f461d26d8700856199f
---

**Current documentation — Kikx v3 (unreleased).** Status: current — investigation write-up authored 2027-01-01; a fix proposal, not applied.

# Tilde `~/` and relative `src/...` paths fail in tool path parameters

## Observation (user verbatim)

> "Tilde paths `~/`, and relative paths `src/...` still don't work. All paths should resolve from the CWD. ShellTool executions should always set the current CWD."

Asked 2027-01-01. Two symptoms: (a) `~/` does not resolve to the home directory when given as a *path parameter*; (b) relative paths do not resolve from the session CWD, and no ShellTool execution establishes a CWD.

## Diagnosis (file:line, read first-party at HEAD)

### Hop 1 — spawn site and shell
`src/core/tools/local-command-execution-service.mjs:180-195` `spawnLoginShellCommand` — `spawn(options.shell, ['-lc', ...], { cwd: options.cwd, ... })` at :184. A real login shell IS used, so `~` inside the **command text** expands (bash -lc). The `cwd` option, however, is a raw Node path: no shell touches it.

### Hop 2 — cwd normalization: tilde is literal
`local-command-execution-service.mjs:346-355` `normalizeCWD(baseCWD, value)` = `path.resolve(baseCWD, value.trim())`. Node's `path.resolve` treats `~` as a literal segment. MEASURED (proc-37446c9365d68dae): `path.resolve(os.homedir(), '~/AGENTS.md')` → `/home/wyatt/~/AGENTS.md`. The same literal-`~` pattern exists at every path entry point:
- exec one-off `cwd` param → `normalizeCWD` (:96, base = service default `os.homedir()` at :36)
- `cwd-set` → `resolveRequestedCWD` `src/core/agents/agent-cwd-store.mjs:121-126` (`path.resolve(base, cwd.trim())`) → stores `/home/wyatt/~/...`, then `assertDirectory` (:128-136) rejects it: hard error `cwd does not exist: /home/wyatt/~/x`
- read-file/write-file `path` → `normalizeBaseCwd` + `path.resolve` `src/core/tools/local-file-access-service.mjs:15` / `:53`. MEASURED live: `read-file ~/AGENTS.md` → `ENOENT ... /home/wyatt/Projects/kikx-workspace/kikx/~/AGENTS.md`.
`grep -rn "homedir|~/" src/core/tools/ src/shared/` = only 2 hits, both base-cwd fallbacks (`local-file-access-service.mjs:10`, `local-command-execution-service.mjs:36`) — **zero tilde-expansion code exists anywhere in src/**.

### Hop 3 — relative paths: explicit cwd param resolves from service base, not the session CWD
`src/core/tools/process-manager.mjs:242-245` `resolveExecutionParams` early-returns when an explicit `cwd` is passed; the value then goes through `normalizeCWD(this.cwd, ...)` where `this.cwd` = service default = `os.homedir()` (`:36`). MEASURED: `path.resolve(home, 'src/core')` → `/home/wyatt/src/core`. So `exec {command, cwd:'src'}` resolves `src` from HOME even when the session CWD is configured — contradicting `cwd-set` help (`cwd-tools.mjs:69`: "relative paths resolve from the current session cwd"). The exec schema admits the divergence (`exec-tool.mjs:26`: "Relative paths resolve from the Kikx server working directory").

### Hop 4 — "CWD never set": the default is home, and nothing auto-sets it
Server base: `src/server/create-server.mjs:149` `baseCWD = options.cwd || KIKX_CWD || os.homedir()` (KIKX_CWD measured unset). `AgentCwdStore` (`agent-cwd-store.mjs:18`) defaults `baseCWD = os.homedir()`; `getCWD` for an unconfigured session returns home with `configured:false` (:36-54). When no session cwd is configured, `resolveExecutionParams` returns params untouched (measured in `session-cwd-stickiness-spec.mjs:137`: anonymous → `cwd: undefined`) → the child spawns in HOME, and relative `src/...` in commands and path params resolves from home. **No code path ever sets the session CWD automatically on a ShellTool execution** — it exists only if something explicitly called `cwd-set`.

## Reproduction + controls (all MEASURED, 2027-01-01, HEAD re-measured)

| # | Probe | Result |
|---|-------|--------|
| BUG-1 | `path.resolve(os.homedir(), '~/AGENTS.md')` (= normalizeCWD behavior) | `/home/wyatt/~/AGENTS.md` (proc-37446c9365d68dae) |
| BUG-2 | live `read-file ~/AGENTS.md` (session cwd configured) | ENOENT `/home/wyatt/Projects/kikx-workspace/kikx/~/AGENTS.md` |
| BUG-3 | `path.resolve(os.homedir(), 'src/core')` (no session cwd) | `/home/wyatt/src/core` — home-based, not project |
| CTRL-1 | same probe, `~` inside the COMMAND text via `bash -lc` | `/home/wyatt/AGENTS.md` — shell expansion works only here |
| CTRL-2 | live `read-file AGENTS.md` with configured session cwd | resolved to checkout — session-cwd relative resolution works |
| CTRL-3 | `cwd-get` this session | `cwd: /home/wyatt/Projects/kikx-workspace/kikx, configured: true` |
| CTRL-4 | spec `grep -rn "'~\|tilde" spec/core/tools spec/core/web-tools-spec.mjs` | 0 hits (only npm semver-tilde elsewhere) |

## Regression history ("still")

- `git log -S"os.homedir()" -- src/core/tools/local-command-execution-service.mjs` → **exactly one commit: `5aed6078` (2026-10-06) "Default the service working directory to the user's home"** — its message states "process.cwd() is now absent from src/" and it moved every base to `os.homedir()` (`LocalFileAccessService`, `LocalCommandExecutionService`, `AgentCwdStore`), which *cemented* home as the unconfigured base but never added tilde expansion. This is why `src/...` resolves to `$HOME/src/...`. (`git log -S"'~/'"` returns 0 commits, and `git log -S"~/"` returns 84 — the tilde search must be scoped to the homedir default to isolate the cementing commit; corrected at landing, see Coordinator verification.)
- `git log --grep="tilde"` → only unrelated commits (`2c1e66fa` plugins, `d0b32190` markdown). **No prior tilde fix exists — the feature was never implemented, not a fix that regressed.**
- `git log --grep="cwd"` (19 commits) → plumbing history only; the one directly on point is `1cc7c881` "Cover session cwd stickiness end to end" (2026-10-06, spec). Two related commits are NOT in that grep and were found by file history instead: `c48907f8` "Improve dogfood agent coordination" (2026-06-22, which added `src/core/tools/file-tool-cwd.mjs` per `--name-only`) and `1b4172d7` "Add login-shell exec tool" (2026-06-09). No commit claims tilde or auto-set CWD.
- Prior reports: `grep -rn tilde docs/` → only `docs/plans/implementation-body-2027-01-01.md:261` (this ask's pending slot). No earlier write-up.

## Expected vs actual

- **Expected (user):** `~/x` in any path parameter resolves to `$HOME/x`; `src/...` resolves from the session CWD; every ShellTool execution runs with the current CWD set.
- **Actual:** `~` is literal in every path parameter (BUG-1/2); relative explicit cwd and unconfigured sessions resolve from the server base = `os.homedir()` (BUG-3); the session CWD is only ever set by an explicit `cwd-set`, never by execution.

## Spec coverage verdict

Session-cwd plumbing is well pinned: `session-cwd-stickiness-spec.mjs` (7 tests: stickiness, restart, explicit-beats-session, no cross-session leak, shell path) + `web-tools-spec.mjs:711` (exec uses session cwd when omitted) + `agent-cwd-store-spec.mjs`. **UNHANDLED:** tilde expansion (grep = 0 hits); the explicit-cwd-resolves-from-session-cwd expectation (cwd-set help promises it; no test asserts it); any auto-set of the session CWD on first ShellTool execution (no test, no code).

## Suggested fix (ranked, PROPOSED — not applied)

1. **Shared `expandTilde(value)` helper** applied in `normalizeCWD` (exec cwd param), `resolveRequestedCWD` (cwd-set), and `normalizeBaseCwd` (read/write-file) — smallest blast radius (core-tools only), fixes BUG-1/2 and makes `cwd-set ~/proj` work.
2. **Resolve explicit exec `cwd` params against the session CWD** before the service base (process-manager.mjs:242) — aligns behavior with the `cwd-set` help text; medium blast radius (one-off overrides change base in sessions with a configured cwd).
3. **Auto-set the session CWD on first ShellTool execution** (owner decision: default target = current working directory / project root vs home vs KIKX_CWD) — fulfills "ShellTool executions should always set the current CWD"; largest blast radius, changes unconfigured-session behavior for every tool.
4. **Specs:** new pins — tilde in exec cwd / cwd-set / read-file path; explicit relative exec cwd resolving from session cwd; first-exec auto-set (per owner's chosen default).

## Limits (labeled)

- MEASURED: all probes above, all file:line reads, all git history — first-party this session at HEAD (stamped below).
- INFERENCE (code-traced, not browser-reproduced): the exact user-facing runtime symptom for `cwd-set ~` (assertDirectory rejection) is derived from reading `agent-cwd-store.mjs:128-136`, not executed against a live server session; `exec cwd:'~/x'` spawn ENOENT likewise derives from `normalizeCWD` + spawn semantics.
- Owner decision required for fix #3's default target; "still" may reference a prior conversation outside the git record (no prior fix commit exists).

## Landing path recommendation

`docs/reports/shelltool-cwd-tilde-relative-2027-01-01.md` + one `docs/README.md` index line (proven convention; gate requires both). Coordinator (Kestrel) holds the git write.

## Coordinator verification (Kestrel, landing 2027-01-01)

Re-measured first-party before landing, at HEAD `b76c47f2115f9e2c83a74f461d26d8700856199f`:

- **Confirmed verbatim:** `spawnLoginShellCommand` at `local-command-execution-service.mjs:184` (`spawn(options.shell, ['-lc', ...], { cwd: options.cwd, ... })`); `normalizeCWD` `path.resolve(baseCWD, value.trim())` (:346-355) and `normalizeExecutionRequest` `cwd: normalizeCWD(this.cwd, params.cwd)` (:96) with `this.cwd = options.cwd || os.homedir()` (:36); `resolveRequestedCWD`/`assertDirectory` at `agent-cwd-store.mjs:121-126`/`:128-136` and the default-home state at `:36-54`; `normalizeBaseCwd` + `path.resolve` in `local-file-access-service.mjs`; `resolveExecutionParams` early-return on explicit `cwd` at `process-manager.mjs:242-245`; `baseCWD` chain at `create-server.mjs:149`; `cwd-set` help text vs exec schema divergence (`cwd-tools.mjs:66-69`, `exec-tool.mjs:26`); exactly two `homedir` hits in `src/core/tools` + `src/shared` (:10 of the file-access service, :36 of the command service); zero tilde-expansion code in `src/` (only `npm-registry.mjs:125`, a semver comment); `5aed6078` message and stat; `web-tools-spec.mjs:711` (ExecTool uses the agent session cwd when cwd is omitted) and the stickiness tests at `:57/:74/:103/:112`; `grep` for tilde in `spec/core/tools` + `spec/core/web-tools-spec.mjs` = 0 files.
- **Corrected at landing** (three citation details, none of them load-bearing for the diagnosis): (1) the regression search is `-S"os.homedir()"` scoped to `local-command-execution-service.mjs`, not `-S"'~/'"` (which returns 0 commits); (2) `--grep=cwd` returns 19 commits and includes only `1cc7c881` — `c48907f8` and `1b4172d7` were found by file history, not by that grep; (3) the anonymous-session assert is at `session-cwd-stickiness-spec.mjs:137`, not `:127-130`.
- **Not reproduced at landing:** the live `read-file ~/AGENTS.md` ENOENT and the `path.resolve` probes are MiMo's measurements, quoted; I re-read the code paths and the git history, and re-ran neither probe nor a live server session (config frozen, read-only lane).
- **Stale pointer noted, not fixed here:** `docs/plans/implementation-body-2027-01-01.md:261` still names Rook's `/tmp/rook-tilde-path/` as the in-flight investigation; the lane was reassigned to MiMo mid-flight (`/tmp/mimo-tilde-path/`). A board-row correction follows.
