# Client / UI lane defect report — 2026-12-27

> **Completed dated report — read-only audit.** Evidence for the 2026-12-27 client/UI
> lane; it describes observed behaviour at HEAD `9bb03965` and is **not** current
> architecture. For the consolidated, de-duplicated findings index see
> [`../debug-findings-index.md`](../debug-findings-index.md).

Owner: Kestrel (read-only client/UI defect hunter).
Scope: `src/client/**`, AEOR framework integration, `spec/client/**`, `spec/ui/**`.

Measurement stamp for every git claim in this report:

```
$ date -Is ; git rev-parse --short HEAD
2026-12-27T14:01:07-07:00
9bb03965
```

Porcelain at that stamp (6 entries, **none written by me** — my only write is this file):

```
 M docs/reports/2026-12-27-agent-loop-state-audit.md      <- not mine (Marie/other)
 M spec/ui/spike/canvas-cards/spike-results.json          <- written by a spike spec run, see C4
?? docs/debug-findings-index.md                          <- not mine (coordinator compile)
?? docs/kikx-resource-performance-audit-20261227.md       <- not mine (other agent)
?? docs/reports/2026-12-27-role-script-separation.md      <- not mine (Marie)
?? docs/reports/2026-12-27-spec-docs-config.md            <- not mine (MiMo)
```

No source or spec file was modified by this lane. All writes are under `docs/reports/`.

---

## 0. Scope census (measured)

Two different censuses exist and they disagree only because of what they count — both are
recorded here so a later reader does not think one is wrong:

```
# .mjs only
$ find src/client -name '*.mjs' | wc -l          -> 163
$ find src/client -name '*.mjs' -exec cat {} + | wc -l -> 38205

# all files (includes .css, .html and other non-.mjs)
221 files / 46,888 lines
```

Directory shape: `components/` 107 files, `state/` 29, `lib/` 17,
`components/tool-renderers/` 9, `app.mjs` at the root (37 lines).

Spec surface:

```
$ ls spec/client/*.mjs | wc -l   -> 193
$ ls spec/ui/*.mjs              -> 0   (no top-level .mjs; subdirs only)
spec/ui/ subdirs: playwright/ puppeteer/ scrollview-testbed/ spike/ stagehand/
```

### Line limits (AGENTS.md:69 soft 500, AGENTS.md:71 hard 800)

```
$ find src/client -name '*.mjs' -exec wc -l {} + | sort -rn | sed -n '2,6p'
    792 src/client/state/kikx-state.mjs
    791 src/client/components/tool-renderers/tool-use-base.mjs
    791 src/client/components/kikx-chat-scrollview.mjs
    756 src/client/components/tool-frame-summary.mjs
    755 src/client/state/questions-state.mjs
```

- **Zero** files exceed the hard 800-line cap; 22 files exceed the soft 500.
- `src/client/components/kikx-app.mjs` = **726 lines** — over the soft cap, under the hard cap.
  AGENTS.md:78 names it: *"Current known offender to address: `src/client/components/kikx-app.mjs`."*
  The note is accurate as a **soft**-cap offender, not a hard-cap breach.
  Class body spans lines 218–726; `disconnectedCallback` at :706.
- Citation correction applied: this was previously cited as AGENTS.md:84 — the correct
  line is **AGENTS.md:78**.

---

## 1. Candidates (confirmed, with spec-coverage verdict)

### C1 — `visibilitychange` listener is registered once per module instance and has no teardown path

- **Severity:** low
- **file:line:** `src/client/state/system-settings-plugins.mjs:222`
- **Observed behaviour:** `ensureInventoryVisibilityHook(app)` registers an anonymous
  `document.addEventListener('visibilitychange', ...)` at :222. The file contains **zero**
  `removeEventListener` calls:

  ```
  $ grep -c "removeEventListener" src/client/state/system-settings-plugins.mjs
  0        # (grep rc=1, i.e. no matches)
  ```

  The hook is guarded by `state.__pluginsInventoryVisibilityHooked` (:216-218), so it fires
  at most once per state object. A sibling guard `__pluginsRenderHooked` (:208) does the same
  for the store subscription.
- **Why it matters — stated narrowly:** because of the guard, this is **not** unbounded
  accumulation. The true statement is: a permanent `document`-level listener exists for the
  lifetime of the page with no teardown path, so it cannot be released when the app shell is
  torn down, and its callback closes over `app` and `state`. It re-runs
  `loadSystemSettingsPlugins` + `maybeLoadSystemSettingsPluginUpdates` on every return to the
  tab. I did **not** demonstrate that the module can be re-imported fresh (ES modules are
  cached per URL), so I make no claim about per-rebuild duplication.
- **Spec coverage: UNPINNED.** `spec/client/system-settings-plugins-spec.mjs` exists and has
  16 tests, but it does not mention the hook at all:

  ```
  $ grep -n "visibilitychange" spec/client/system-settings-plugins-spec.mjs
  (no matches, rc=1)
  $ grep -n "__pluginsInventoryVisibilityHooked" spec/client/system-settings-plugins-spec.mjs
  (no matches, rc=1)
  ```

  The 13 `visibilitychange` hits across `spec/` land in client-lifecycle,
  runtime-events-hidden-watchdog, backlog-visibility and hidden-tab-frame-queue — none covers
  this hook.
- **Suggested direction:** return the handler from `ensureInventoryVisibilityHook` and
  register a removal on the app's teardown path, or hang the hook off an `AbortController`
  signal so the whole hook set can be dropped in one call.

### C2 — client boot awaits an unbounded fetch before the custom element is defined

- **Severity:** medium
- **file:line:** `src/client/app.mjs:13` (fetch), `:24`/`:31` (imports), `src/client/index.html:32`
- **Observed behaviour:** `index.html` ships `<kikx-app></kikx-app>` in static markup at
  `src/client/index.html:32`, and loads `/client/app.mjs` as a module script at
  `src/client/index.html:33`. `app.mjs` `boot()` does:

  ```js
  // src/client/app.mjs:13
  let response = await fetch('/api/v1/client-components', { credentials: 'same-origin' });
  ...
  // src/client/app.mjs:31
  if (!customElements.get('kikx-app'))
    await import('./components/kikx-app.mjs');
  ```

  So nothing defines the `kikx-app` custom element until that `fetch`'s promise resolves. If
  the request stalls (server busy, proxy holding the connection, dropped network mid-flight),
  the tag is never upgraded and the page stays a blank `<kikx-app>` element forever — there is
  no timeout, no `AbortController`, and no fallback import.
- **There is no timeout anywhere in the client JSON layer either.** The fetch that `boot()`
  uses is raw, and the parallel path goes through the shared helper:

  ```js
  // src/client/components/kikx-json-api.mjs:12-17
  export async function requestJSON(app, url, options = {}) {
    let request = { ...options, headers: apiHeaders(app, options.headers) };
    let response = await fetch(url, request);
  ```

  `getJSON` (:40-42) wraps `requestJSON`, so **every** client API call inherits the absence of
  a timeout. Measured: zero `AbortController` and zero `AbortSignal`/abort-timeout constructs
  in the entire client:

  ```
  $ grep -rn "AbortController" src/client/ | wc -l   -> 0
  $ grep -rn "AbortSignal\|setTimeout.*abort" src/client/ | wc -l -> 0
  ```

  (Both greps return rc=1 — verified as a real "no matches", not a pipe artifact.)
- **Second, related cost: the same endpoint is fetched twice per boot.**
  `app.mjs:13` fetches `/api/v1/client-components` raw, and then `kikx-app.mjs:550` includes
  `this._loadClientComponents()` in the startup set, which calls
  `loadClientComponents(this)` → `getJSON(app, '/api/v1/client-components')`
  (`src/client/components/kikx-data.mjs:231`). Two independent requests for an identical
  payload, one before the element exists and one after.
- **Spec coverage: UNPINNED.** No spec imports `src/client/app.mjs` as a module; every hit for
  `app.mjs` in `spec/` is a path *string* (`'Read File: src/client/app.mjs'`) or a temp path:

  ```
  $ grep -rn "from '.*client/app\.mjs'\|src/client/app\.mjs" spec/
  ... (only string literals: expandable-frame-spec.mjs:127,139,164, questions-state-spec.mjs:184,195, ...)
  ```

  `spec/client/auth-startup-questions-spec.mjs:52,77` asserts `_loadClientComponents` is
  **called** in the startup set by stubbing it — that pins the call, not the boot ordering or
  the lack of a timeout. The server side of the route is pinned
  (`spec/server/static-files-spec.mjs:67`, `spec/server/create-server-spec.mjs:393`), but the
  server handler at `src/server/routes/infra-routes.mjs:161-171` is synchronous and cheap, so
  the risk is not the route's cost — it is the client's willingness to wait forever.
- **Why it matters:** first paint is hostage to one un-timed network call, and the failure mode
  is silent (a blank element, no error surface). This is adjacent to the performance problem
  the owner reported: any slowdown in the inventory response moves directly into time-to-shell.
- **Suggested direction:** give `requestJSON` a default timeout via `AbortSignal.timeout(...)`,
  move `app.mjs`'s descriptor read behind the element definition (define and upgrade first,
  enrich later), and de-duplicate the two `/api/v1/client-components` reads so boot performs
  one request and hands the result to the app.

### C3 — the hardcoded AEOR vendor fallback is a portability risk (no AGENTS.md rule violated)

- **Severity:** low
- **file:line:** `src/server/create-server.mjs:108`, used at `:121`, mapped at
  `src/server/static-files.mjs:153-155`
- **Observed behaviour:** there is **no** `vendor/` directory in the checkout. The AEOR
  framework is served at browser URL `/vendor/aeor-web-components/*`, hard re-exported at
  `src/client/lib/aeor-ui.mjs:7-18`, and resolved to disk by
  `static-files.mjs:153-155` from `staticRoots.aeorWebComponents`, which
  `create-server.mjs:121` builds from `AEOR_WEB_COMPONENTS_DIR_PATH`
  (`src/core/config/config-paths.mjs:29`). That falls back to:

  ```js
  // src/server/create-server.mjs:108
  DEFAULT_AEOR_WEB_COMPONENTS_ROOT = '/home/wyatt/Projects/aeor-web-components'
  ```

  No `AEOR_WEB_COMPONENTS_DIR_PATH` key exists in `.env`, `.env.dev` or `.env.example`
  (grep rc=1 on all three), so **the absolute fallback is what actually serves**.
- **Verified working on this host:** `/home/wyatt/Projects/aeor-web-components` exists and all
  15 module URLs that `aeor-ui.mjs` references resolve (elements 625, reactive-state 156,
  query 351, property-store 159, reconcile 206, aeor-input 162, aeor-modal 292, aeor-select
  916, aeor-checkbox 140, aeor-confirm-button 314, aeor-progress-button 584, aeor-scrollview
  1509, aeor-tab-view 409, aeor-button 85, aeor-toast 100 lines). Zero missing, so the
  optional-component fallback in `aeor-ui.mjs` is not triggered here.
- **Citation correction applied (important):** this was previously cited against
  AGENTS.md:55-58. That rule governs **registration symlinks** ("Each agent registration is a
  directory holding a single relative symlink … an absolute `/home/<user>/...` target breaks on
  every host whose home path differs"). It does **not** cover a hardcoded constant in source.
  I grepped for a rule that does cover source paths and found none. So the correct claim is:
  **portability risk; no direct AGENTS.md rule violated.** The finding stands on its own —
  a clone on any host whose home path differs serves no AEOR modules at all, and there is no
  config key in any checked-in env file to correct it.
- **Spec coverage: UNPINNED.** No spec pins the default:
  `grep` over `spec/server/create-server-config-spec.mjs` and
  `spec/core/config/config-paths-spec.mjs` for the default root → no matches.
- **Suggested direction:** resolve the framework root relative to the checkout (or a
  `node_modules`/`vendor` path) instead of an absolute home path, and add the key to
  `.env.example` so a fresh clone has a documented override.

---

## 2. Cleared — AEOR framework rules that are NOT violated

Recorded so nobody re-hunts them. Each is a measured negative result.

| # | Rule | Result |
|---|---|---|
| 1 | Event-name casing (`.onKeydown` style) | **Correct**, e.g. `kikx-topbar.mjs:137-139` uses `onInput`/`onKeydown`/`onFocusout` casing. |
| 2 | No generic `.attr()` | **0 hits** across `src/client`. |
| 3 | `.textContent('x')` used as attribute chain instead of setter | **0 misuses**. |
| 4 | Boolean `false` rendering as text (`condition && child`) | **0 conditional-builder children**. |
| 5 | Nested `ReactiveState` mutation / `array.push` missing a notification | **None found**; `questions-state.mjs:460` is a pure function, not a nested mutation. |
| 6 | Binding/listener disposal on rebuild (`__bindings`, manual listeners) | `cleanupBindings` used at **11 sites across 7 files**; all 5 popup components pair document add/remove. |
| 7 | List rebuild losing focus / in-progress answer wipe | **Cannot recur**: question drafts live outside the node (`src/client/state/question-drafts.mjs`). |

Also checked and clean: `innerHTML` only before listeners, no inline `style="`, no `<img>`
without `alt`, 15 CSS files carrying `:focus-visible`, 14 `prefers-reduced-motion` blocks,
and `installScrollDebugLogger` idempotent behind its `installed` flag.

I spot-checked three of these seven myself at the coordinator's request (0 `.attr(`,
0 `.textContent('…')` calls, 0 conditional-builder children); all reproduce.

---

## 3. Spec-suite run: the client aggregate FREEZES (reproduced twice)

This is the most consequential finding in the lane, because it means the client suite's green
state cannot be read off a single aggregate run.

### C4 — `node --test spec/client/*.mjs` never prints a summary line

- **Severity:** medium (verification integrity — it hides regressions rather than causing them)
- **Command:** `node --test spec/client/*.mjs` (193 files, glob expanded by bash)
- **Observed — run 1:** reached **1,522 passing, 0 failing**, then stopped producing output.
  Log froze at 128,496 B while the process stayed alive past 60 s.
- **Observed — run 2 (independent re-run, bounded):** identical stop point.

  ```
  $ timeout 200 node --test spec/client/*.mjs > /tmp/kestrel-client-spec-bounded.log 2>&1
  $ wc -c /tmp/kestrel-client-spec-bounded.log   -> 128670
  $ grep -c "^✔" /tmp/kestrel-client-spec-bounded.log -> 1522
  $ grep -c "^✖" /tmp/kestrel-client-spec-bounded.log -> 0
  $ grep -E "^# (pass|fail|tests|cancelled)" /tmp/kestrel-client-spec-bounded.log
  (no matches — the summary block is never written)
  ```

  Two runs, same 1,522/0, no summary either time. **This is reproducible, not a probe artifact.**

### Isolation — the freeze is `spec/client/update-action-spec.mjs`

The last spec to emit in the aggregate log is `unknown-frame-type-spec.mjs`
(`✔ an unknown frame with no text falls back to its id`, `✔ a known frame after an unknown
frame still renders`). Alphabetically the next file is `update-action-spec.mjs`, and it emits
**nothing** into the aggregate log:

```
$ grep -c "Acknowledges the ORIGIN session, never the selected one" /tmp/kestrel-client-spec-bounded.log
0
```

Run alone, the picture inverts — **all five of its tests pass**, and yet the file-level test
is reported cancelled after the timeout:

```
$ timeout 25 node --test spec/client/update-action-spec.mjs
✔ Acknowledges the ORIGIN session, never the selected one (1.758577ms)
✔ the read intent acknowledges the ORIGIN session and never touches the composer (0.514452ms)
✔ missing ids are refused without a POST (0.177111ms)
✔ Slice C: a successful read schedules ONE delayed refresh at the viewing deadline — never at click time (owner rule 7) (92.453154ms)
✔ a FAILED read schedules no deadline refresh at all (46.709744ms)

Interrupted while running:
⚠ spec/client/update-action-spec.mjs (spec/client/update-action-spec.mjs:1:1)
✖ spec/client/update-action-spec.mjs (24952.189531ms)
ℹ tests 6   ℹ pass 5   ℹ fail 0   ℹ cancelled 1
  'Promise resolution is still pending but the event loop has already resolved'
```

- **Control (negative control, run):** the alphabetical neighbour passes clean, fast, with a
  normal summary — so the harness and the shared fixtures are fine:

  ```
  $ timeout -k 5 30 node --test spec/client/unknown-frame-type-spec.mjs
  RC=0        # under 1 s
  ```

- **Second control (run):** the file's top-level preamble alone — `register(...)`,
  `installDom()`, `globalThis.localStorage`, then `await import()` of `kikx-composer.mjs` and
  `composer-drafts.mjs` — settles and exits cleanly under plain `node` (`beforeExit code=0`).
  So the imports themselves are not stuck; the unsettled promise is specific to how
  `node --test` waits on this file.
- **Third observation:** `timeout 40` (SIGTERM, no `-k`) does **not** clear it — the process
  survives SIGTERM and keeps burning the bound. Only SIGKILL clears it. Any CI or lane wrapper
  that relies on plain `timeout` must pass `-k` or the whole lane stalls until an outer limit.
- **Mechanism narrowed, cause NOT established.** The spec's Slice C test arms a
  `setTimeout` through `scheduleReadDeadlineRefresh` (`src/client/components/kikx-composer.mjs:297`)
  and lets it fire. That timer is the only async resource in the file, so it is the obvious
  suspect for "promise resolution still pending" — but I did **not** prove the causal link, and
  I am not claiming it. The reportable, proven facts are: (a) the aggregate freezes at 1,522/0
  twice, (b) the file that produces no output is `update-action-spec.mjs`, (c) it passes all 5
  tests but never settles its file-level promise under `node --test`, (d) SIGTERM does not
  free it.
- **Spec coverage:** the file is itself the spec, so the defect is in the spec harness contract,
  not in uncovered product code. `spec/client/update-action-spec.mjs:117-131` is the Slice C
  test that arms and observes the timer.
- **Suggested direction:** make the deadline timer owned and cleared at file scope (or run the
  timer tests inside `t.after`/`t.afterEach` hooks so Node knows the file is finished), and add
  a lane-level guard that treats a missing summary line as a hard failure rather than a pass.

### C5 — a spike spec rewrites a *tracked* file, so running the suite dirties the tree

- **Severity:** low
- **file:line:** `spec/ui/spike/canvas-cards/spike-benchmark-puppeteer.mjs:109-113`, target
  `spec/ui/spike/canvas-cards/spike-results.json`
- **Observed behaviour:** the spec writes its benchmark output over a file that is **tracked**
  in git (`git ls-files --error-unmatch spec/ui/spike/canvas-cards/spike-results.json` →
  tracked; introduced in commit `0d324134`). Every run therefore leaves
  ` M spec/ui/spike/canvas-cards/spike-results.json` in porcelain — which is exactly the entry
  that appeared in this session's tree state and looked (to two agents, briefly) like someone
  editing outside their lane. It was not a human or agent edit; it was a spec side effect.
- **Not in a registered lane:** grep over `package.json` and `scripts/` finds no reference to
  `spike-benchmark-puppeteer` or `spec/ui/spike`, so it runs only when invoked directly.
- **Why it matters:** it corrupts "is the tree clean?" as a coordination signal, which is the
  exact check this team uses before every commit.
- **Spec coverage:** n/a (the spec is the writer).
- **Suggested direction:** write to a temp dir or an ignored path and assert the tree is clean
  in CI; or move `spike-results.json` out of git and commit the artifact deliberately.

### Baseline that does hold

The narrow server lanes I ran as a sanity check were green:

```
$ node --test spec/server/{shutdown,process-error-policy,server-version}-spec.mjs
tests 14, pass 14, fail 0, RC=0
```

(Two independent runs, same result.) This is a statement about those three files only.

---

## 4. Not verified / explicitly out of scope

- **No browser verification was performed.** Per the server-lane finding S3, the two live
  dev servers (`:3001` PID 302056, `:3002` PID 273784) do **not** serve current HEAD, so
  driving a browser against them would not have been evidence about this tree. I make no
  runtime/browser claims anywhere in this report.
- The `spec/ui/playwright`, `puppeteer`, `stagehand` and `scrollview-testbed` lanes were **not
  run** — they need a browser and were outside the bounded run.
- The full `spec/client` suite has **never produced a full result** in this session, because
  of C4. The 1,522-pass figure is a floor: 1522 tests passed before the freeze; the remaining
  files after `update-action-spec.mjs` were never reached, so their state is unknown.
- C1's impact is deliberately stated with the guard accounted for; I did not demonstrate that
  the module can be re-imported fresh, so "permanent leak" would be an overclaim.
- C4's mechanism is narrowed to "the only async resource in the file" but the causal link
  between the deadline timer and the unsettled promise is **inference, not proof**.

---

## 5. Method

Every claim above was produced read-only: `read-file`, `sed -n`, `grep`/`wc` and bounded
`node --test` runs writing only to `/tmp`. Two throwaway probes were used — a `/tmp` probe that
replicated `update-action-spec.mjs`'s import preamble, and the bounded spec runs themselves.
No source, spec or config file was edited; no `git add`/`commit`/`push` was run by this lane.

Probe artifacts (not durable): `/tmp/kestrel-client-spec.log`,
`/tmp/kestrel-client-spec-bounded.log`, `/tmp/ta.log`, `/tmp/ctl.log`, `/tmp/iso.log`.

## 6. Index rows (one per confirmed finding)

| ID | Title | file:line | Severity | Report section | Fix direction |
|---|---|---|---|---|---|
| C1 | `visibilitychange` listener has no teardown path | `src/client/state/system-settings-plugins.mjs:222` | low | §1 C1 | Return handler; drop on teardown or via `AbortController` signal |
| C2 | Boot awaits unbounded fetch before defining `<kikx-app>`; whole JSON layer has no timeout | `src/client/app.mjs:13`, `:31`; `src/client/components/kikx-json-api.mjs:12-17`; `src/client/index.html:32` | medium | §1 C2 | Add default `AbortSignal.timeout`; define element before enrichment; de-duplicate the two inventory reads |
| C3 | Hardcoded absolute AEOR vendor fallback is a portability risk | `src/server/create-server.mjs:108` (used `:121`), `src/server/static-files.mjs:153-155` | low | §1 C3 | Resolve relative to checkout/vendor; document key in `.env.example` |
| C4 | `node --test spec/client/*.mjs` freezes at 1,522 pass / 0 fail with no summary; `update-action-spec.mjs` passes 5 tests but never settles | `spec/client/update-action-spec.mjs` (timer armed at `src/client/components/kikx-composer.mjs:297`) | medium | §3 C4 | Clear the deadline timer at file scope / use after-hooks; treat missing summary as failure |
| C5 | A spike spec rewrites a tracked file, dirtying porcelain on every run | `spec/ui/spike/canvas-cards/spike-benchmark-puppeteer.mjs:109-113` | low | §3 C5 | Write to temp/ignored path, or untrack the artifact |
