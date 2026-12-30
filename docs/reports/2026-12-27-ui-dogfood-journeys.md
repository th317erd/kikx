# UI dogfood journeys — driving Kikx as a real user (Tempo lane)

Completed dated report — read-only measurement. **No source or spec file was modified.**
Owner: Tempo. Lane: dogfood journeys + browser-side instrumentation.
Companion lanes: Pulse (baseline substrate), Rook (hot-path measurements), Kestrel (static client audit).

**Tree stamp.** HEAD `6a0860564592eabeff43238c78b16fd6179ea5c1`, `date -Is` =
`2026-12-27T14:49:56-07:00`. Every number below was produced against this tree.
`git status --porcelain` at the stamp: `M docs/reports/2026-12-27-spec-docs-config.md`,
`M spec/ui/spike/canvas-cards/spike-results.json` (external writer, not this lane),
`?? docs/reports/2026-12-27-ui-perf-measurements.md` (Rook's, not this lane).
No `src/` or `spec/` write by this lane at any point. No git add/commit/push.

## 0.1 Status amendment — 2026-12-29 (added two days after the measurements; read before merging)

This report measures tree `6a086056`, not HEAD. Re-measured `2026-12-29T09:48Z` at HEAD
`0c74f5f0ffa53714d361efaffe3848c0cbd68433` (== `git ls-remote origin refs/heads/main`), which is
**12 commits ahead** of the stamp. One of them, `a0f5acbc` ("fix(perf): … UI hot paths",
2026-12-27 15:10 — about 19 minutes *after* this report's stamp), names TD-series findings in its
message and rewrote the very files cited below. Read each cited file at HEAD to check, not from
memory; the result, per row:

- **TD3 — closed at HEAD.** `kikx-data.mjs:234` now starts from the boot descriptor
  (`takeBootClientComponents()`), so the second `/api/v1/client-components` request is gone, and
  `:245-248` force-re-syncs the thread only when `!firstLoad`. The double render is fixed.
- **TD5 — closed at HEAD.** `kikx-frame-item.mjs:354` builds quick actions only
  `if (this._quickActionsRevealed)`; `buildFrameQuickActions` is no longer called unconditionally
  during render. The per-frame toolbar cost is fixed (the ~37 nodes/frame *figure* is unchanged
  history — it was not re-measured).
- **TD8 — closed at HEAD.** `scroll-debug-logger.mjs:311` gates `installRuntime()` and
  `installObservers()` behind `if (enabled)`, so `?scrolllog=0` is now genuinely patch-free. The
  warning this row carries ("do not use `?scrolllog=0` as a perf control") applied to `6a086056`
  only.
- **TD1 — partially addressed.** The boot inventory fetch now carries an abort timeout
  (`AbortSignal.timeout(4000)` at `app.mjs:18-24`), but the ordering is untouched: the fetch at
  `:21` still resolves before `import('./components/kikx-app.mjs')` at `:43`. Whether that changes
  the 245 ms blocking window is **not measured** — the J1 numbers are `6a086056` numbers.
- **TD2, TD4, TD6, TD7 — not addressed by that commit.** TD6 and TD7 re-verified at HEAD with
  current line numbers: `kikx-view-containers.mjs:166` still emits `Inbox, ${count} unread
  questions` and the three specs that pin that exact string are unchanged
  (`spec/client/kikx-view-containers-spec.mjs:363`, `rail-tab-badge-spec.mjs:85`,
  `question-draft-preservation-spec.mjs:474`); `kikx-system-settings-view.mjs:119-122` still routes
  the built-in section through `buildPluginsSection`, and `data-kikx-settings-panel` still exists
  only on the plugin-panel path (`kikx-settings-panel.mjs:110`). TD2 and TD4 were **not**
  re-measured: `_enforceLoadedPageBudget` is now also called on the scroll path
  (`kikx-chat-scrollview.mjs:237`), which may bound the page growth TD4 describes — unverified, so
  treat TD4 as open until someone re-runs it.

**Citation drift.** Every line number in §2 and §3 is valid for `6a086056` only. At HEAD:
`app.mjs` shifted about +8 lines (the inventory `fetch` moved `:13` → `:21`, the
`import('./components/kikx-app.mjs')` `:31` → `:43`), `buildThreadSectionFresh` moved
`kikx-shell-builders.mjs:588` → `:598`, and the quick-action block inside `kikx-frame-item.mjs`
moved. Grep the symbol, not the line.

**One claim is now false at HEAD while true at the stamp.** §J1 states "Zero `AbortController`
anywhere in `src/client` (grep rc=1)" and concludes no client call has a timeout. `AbortController`
is still absent at HEAD (count 0), but AbortSignal-based timeouts now exist —
`kikx-json-api.mjs:12-25` (`DEFAULT_REQUEST_TIMEOUT_MS = 15000`) and `app.mjs:18-19` — so the
conclusion "no client call has a timeout" no longer holds at HEAD.

**What this amendment is not.** I did not re-run J1–J10 or any probe against HEAD. Every
millisecond, node count, byte count and scrollHeight figure in §2 and §3 remains a `6a086056`
measurement. This section records code changes read at HEAD; it is not a re-measurement and it
claims no fix verified by behaviour.

---


## 0. Serving process — why none of this is `:3001`

| Port | `/health` | Verdict |
|---|---|---|
| `:3001` | `{"ok":true,"ready":true,"version":"d419671b",…}` | serves `d419671b`, **not** HEAD `6a086056` — unusable as HEAD evidence (server-lane S3) |
| `:3002` | no response | dead |

Every number in this report therefore comes from a **hermetic fixture server**
(`startStagehandUIServer`, `spec/ui/stagehand/stagehand-test-utils.mjs:325`), which boots the
real `createServer` and the real `src/client` modules out of this working tree on an ephemeral
port printed per run (`:43225`, `:42811`, `:36259`, `:34157`, `:43909`, …).

**Provenance (reproduces Pulse C5).** The *driver* is a sibling checkout's build:
`require.resolve('playwright')` from this repo's `package.json` →
`/home/wyatt/Projects/kikx-workspace/kikx2/node_modules/playwright/index.js`.
Browser: `/opt/google/chrome/chrome` (`findChromeExecutable`,
`stagehand-test-utils.mjs:206`). The *page* under test is this tree; the *driver* is not.

**Harness note for whoever repeats this.** From `/tmp`, `import 'playwright'` fails and
`import('/…/kikx2/node_modules/playwright/index.js')` has no `chromium`. Resolve through the
repo: `createRequire(REPO + '/package.json')('playwright')`. The spec-utils module itself
imports fine from `/tmp` by absolute path.

---

## 1. Instrumentation used (browser side, injected — no source edits)

Every probe injected the same recorder through `page.addInitScript`, so the numbers are
comparable across journeys:

- `PerformanceObserver` on `longtask` (buffered) — 50 ms+ main-thread blocks.
- `PerformanceObserver` on `long-animation-frame` — duration, `blockingDuration`,
  `styleAndLayoutDuration`.
- `PerformanceObserver` on `layout-shift` — per-shift value + recent-input flag (CLS is the
  sum of shifts **without** recent input).
- `window.fetch` wrapper + `page.on('request')` — the page-side timeline and the wire truth,
  so a doubled or blocked request cannot hide.
- `window.error` / `unhandledrejection` / a `console.error` wrapper.
- `document.elementFromPoint` at a control's centre — distinguishes "the control is there"
  from "the control is reachable".

No `src/client/**` file was edited. This is deliberate: the user-visible questions
(*can I click it*, *did my text survive*) are answerable entirely from outside, and a
read-only lane cannot corrupt the tree the other two lanes are measuring.

---

## 2. Journey results

Legend for **spec verdict**: *pinned* = a spec asserts the behaviour; **unpinned** = no spec
grep matches the behaviour's own words.

### J1 — Cold boot to ready  → **pain, measured**

Fixture: 300-frame session, 1280×900, one cold load, no cache priming.

| Metric | Value |
|---|---|
| first paint | 80 ms |
| first contentful paint | 360 ms |
| `<kikx-app>` defined (`customElements.get` true) | 329 ms |
| long tasks | **4 tasks, 466 ms total** (176, 129, 66, 95 ms) |
| worst LoAF | 298 ms duration, **245 ms blocking** |
| CLS | 0 (no shifts) |
| console errors / rejections / page errors | **0** |
| resource requests | 38 at `load` (22 `link`, 13 `css`, 3 `script`) |

The 245 ms blocking window at t≈505 ms is the single worst moment of a cold boot: that is
the main thread refusing to render or accept input for a quarter of a second, right when a
user's eye has arrived on an almost-finished page.

`src/client/app.mjs:13` awaits a raw `fetch('/api/v1/client-components')` **before**
`import('./components/kikx-app.mjs')` at `:31`, while `<kikx-app>` is already in the static
markup (`src/client/index.html:32`). Zero `AbortController` anywhere in `src/client`
(grep rc=1). **Spec verdict: unpinned.** No spec measures boot long tasks — the only
`PerformanceObserver`/`longtask` uses in `spec/` are the testbed and spike pages themselves
(`spec/ui/scrollview-testbed/page-app.mjs:19`, `spec/ui/scrollview-testbed/app.mjs:16`,
`spec/ui/spike/canvas-cards/spike.mjs:32`), not assertions.

### J2 — The boot skeleton gap  → **pain, measured** (new; not in the brief)

This is the finding I would hand to an owner first, because it is the one a person *feels*
before any number above.

Sampling every ~55 ms from navigation, asking each time: does a tab exist, and does a click
at its centre actually land on it?

| page time | `<kikx-app>` in DOM | tabs | click at tab centre lands on tab | frames |
|---|---|---|---|---|
| 238 ms | yes | **0** | no | 0 |
| 302 – 772 ms | yes | **0** | no | 0 |
| 1435 ms → | yes | 3 | **yes** | 40 |

- The custom element is in the DOM at 238 ms but there is **no tab bar until ≈773 ms**
  — a ~535 ms window of rendered-but-empty shell.
- The first moment a click at the Inbox tab's centre actually hits it: **1,128 ms**
  after navigation. Anything the user clicks before that lands on the skeleton.
- Reproduced in J5 independently: at `t+0ms` after `kikx-app` was defined, `elementFromPoint`
  found no tab at all (`found:false`); from `t+302ms` onward it found the tab and the
  accessible name was `"Inbox, 1 unread questions"`.

**Why it matters:** a user clicking Inbox in that window gets nothing and no feedback, and
the natural reading is "the app is broken", not "the app is 300 ms old". It also explains the
first-journey automation failures I hit (J4): `getByRole('tab').click()` timed out at 8 s
because the shell was still being transplanted/rendered — the same window a human clicks in.

**File:line.** The shell is built by `buildThreadSectionFresh`
(`src/client/components/kikx-shell-builders.mjs:588-597`), which creates and configures
`kikx-thinking-rack` (`:593`) and the composer history (`:596-597`); the tab bar itself is not
constructed until the shell build runs, which is gated behind the startup loads
(`src/client/components/kikx-app.mjs:545-560`, `startupLoads` including
`this._loadClientComponents()` at `:550`) plus the await of that raw inventory fetch
(`src/client/app.mjs:13`). Nothing renders a placeholder tab bar for that window.
**Spec verdict: unpinned.** `spec/client/shell-skeleton-spec.mjs` pins *transplant* behaviour
(node survival, ordering, fallbacks at `:105-232`) — it never asserts time-to-interactive or
that a control exists during boot.

### J3 — Thread renders twice per boot  → **pain, measured** (corroborates C2, adds the render cost)

Wire capture of one boot (J3 fixture), page time:

```
t=191   GET /api/v1/client-components        <- src/client/app.mjs:13 (raw fetch)
t=709   GET /api/v1/auth/magic-link/verify
t=826   GET /api/v1/client-components        <- kikx-data.mjs:231 (loadClientComponents)
t=827..829  account, agent-providers, agents, agent-scripts, sessions, tokens
t=830   GET /api/v1/questions?limit=50&includeSettling=1&settleWindowSeconds=60
t=977   GET /api/v1/sessions/<id>/frames?limit=120
t=992   GET /api/v1/sessions/<id>/composer/drafts?limit=50
t=993   GET /api/v1/questions?...&sessionID=<id>
t=999   GET /api/v1/sessions/<id>/frame-page/0?pageSize=120
t=1032  GET /api/v1/sessions/<id>/frame-counts
```

`/api/v1/client-components` is fetched **twice** on a single boot. The two calls are not
redundant reads of one result, and the second one is worse than the first:

- `src/client/app.mjs:13` — raw `fetch`, used only to pick a plugin `main-app` descriptor
  (`selectMainAppDescriptor`, `:3`, `:17`). This one has a purpose.
- `src/client/components/kikx-data.mjs:229-234` — `loadClientComponents(app)` reads the same
  URL through `getJSON` (`:231`), loads descriptors, then **ends with
  `app._syncFrameThread(app._state.selectedSessionID, { force: true })` (`:234`)**.
- That function is in the startup set: `src/client/components/kikx-app.mjs:550`
  (`this._loadClientComponents()` inside `startupLoads`, `:545-560`).

So the boot sequence fetches the frame window (`frames?limit=120` at t=977, then
`frame-page/0?pageSize=120` at t=999) and then forces a *thread re-render* when the
descriptor load resolves — concurrent with the app's own first paint. That is where part of
the J1 long-task budget is going.

**Also note** the two frame reads: `frames?limit=120` and `frame-page/0?pageSize=120` both
fire at boot. They are different endpoints with different shapes, so this is not automatically
duplicate work, but both were observed on one cold load and both carry 120 frames.

**Spec verdict: unpinned.** The only specs touching this URL are server-side
(`spec/server/create-server-spec.mjs:393-410`, `spec/server/static-files-spec.mjs:67-77`) and
assert the *route's* payload, not the *client's* request count.

### J4 — Scroll the frame list top→bottom and back  → **pain, measured**

Fixture 300 frames, 1280×900. The thread opens pinned to the tail (correct: `scrollTop` 17930
of 18544 scroll range, `distanceFromBottom` ≤ 5). I then drove the list to the top with wheel
events + scroll writes, one rAF between steps, and back.

| | 300 frames, default | 300 frames, `?scrolllog=0` | 3 frames (control) |
|---|---|---|---|
| items at load | 300 | 300 | 3 |
| DOM nodes | 11,127 | 11,127 | 348 |
| `scrollHeight` at load | 18,544 | 18,544 | 614 |
| `scrollHeight` after scrolling up | **57,835** | **57,835** | 614 |
| frames after sweep | 300 | 300 | 3 |
| steps taken | 45 | 45 | 0 |
| sweep wall time | 1,045 ms | 1,189 ms | — |
| frame-delta p50 / p90 / p99 / max | 17 / 30 / **125** / 125 ms | 17 / 39 / **168** / 168 ms | — |
| deltas > 50 ms / > 100 ms | 3 / 1 | 2 / 2 | 0 |
| long tasks during session | 4 (366 ms) | 6 (630 ms) | **0** |

Three things this does and does not say:

1. **Cost scales with frame count.** 3 frames → 0 long tasks, 348 nodes. 300 frames →
   11,127 nodes, 366+ ms of long tasks, p99 frame delta > 100 ms. That is real, and it is the
   user-visible form of "the thread is heavy".
2. **Scrolling up from the tail mounts older pages and grows the document 3.1×**
   (18,544 → 57,835 px) while the *item count stays 300*. So the growth is page/gap
   materialisation, not extra frames — and it happens on the first upward gesture, which is
   exactly what a user does when they want to re-read something.
3. **The debug logger is not the cost.** `?scrolllog=0` did **not** reduce the work — it went
   *up* (1,189 ms vs 1,045 ms; 630 ms vs 366 ms of long tasks). Pulse's C1 explains why that
   control cannot clear the logger: `?scrolllog=0` only silences `record()`; `install()` still
   patches `Element.prototype.scrollTop` and `scrollTo/scrollBy/scrollIntoView`
   (`src/client/lib/scroll-debug-logger.mjs:291-302`). My `loggerPatched` probe confirms the
   setter trap is installed in **both** arms. So: the logger's *recording* is not the cost;
   its *patch* was present in both arms, so this experiment cannot price the patch itself, and
   I do not claim either way.

   **Spec verdict for the always-on localhost logger: unpinned.** `grep -rn "scrolllog" spec/`
   → zero matches; the only spec mentioning the logger module at all is
   `spec/ui/stagehand/message-color-and-entry-animation-stagehand.mjs`.

**Suspected render cost (code suspect, not proven by isolation):** items are
`<kikx-frame-item>` (`src/client/components/kikx-frame-item.mjs:743`) — `querySelectorAll('.kikx-frame-item')`
returns 0, as Pulse C2 already recorded. The 11,127 nodes for 300 frames is ~37 nodes per frame
item, including per-item action buttons (`Quote frame`, `Copy message`, `Expand/collapse`
appear for every rendered item in J1's button census).

### J5 — Type and send in the composer (no Send button, Enter sends)  → **works**

Journey: click the composer, type, press Enter. Wire capture:

```
POST /api/v1/sessions/session_compose/messages   (exactly one)
body: {"text":"A short message that should be sent with Enter.",
       "authorDisplayName":"Wyatt",
       "draftID":"8c553498-…","clientMessageID":"dd672a43-…"}
```

- **Exactly one POST** for one Enter press. No double-send.
- Time from keypress to the POST hitting the wire: **53 ms**.
- Composer value cleared after send (`""`), composer still focused.
- No Send button exists, by design; the placeholder is `(Enter sends)` — confirmed in the
  DOM census (`TEXTAREA ph="(Enter sends)"`).

A note on the two requests that precede it, because they look alarming and are not:
`PUT …/composer/drafts/<id>` at t=3811 then `DELETE …/composer/drafts/<id>` at t=5812 then the
`POST` at t=5851. That ordering is **deliberate and documented**:
`src/client/components/kikx-composer.mjs:88-94` cancels the draft debounce, deletes the draft
in the background and clears locally, with the comment "waiting for the draft round-trip
before the POST made a send feel like it took seconds". `clearComposerDraftWithServer`
updates controller state synchronously, so the late DELETE cannot clear a *new* draft.
**Recorded as cleared — do not re-hunt.** Spec verdict: pinned by
`spec/client/composer-send-latency-spec.mjs` and `spec/client/composer-send-delivery-spec.mjs`.

### J6 — Draft survival: the wipe AGENTS.md warns about  → **cleared** (this is the good news)

AGENTS.md: *"A rebuild that destroys and recreates a subtree is exactly how an in-progress
answer got wiped on reconnect … State that a user typed belongs outside the node."* I tested
the two shapes that used to cause it.

**A. A live agent frame arrives mid-draft.** I typed a draft, then appended a real frame
through the fixture's own merge path — `frameRuntime.emitEvent('frame.added', { sessionID, frame })`,
which is what production's `merge()` emits
(`spec/ui/stagehand/stagehand-test-utils.mjs:604-611`).

| | value | focused | frames |
|---|---|---|---|
| before append | the full draft text | true (`TEXTAREA`) | 40 |
| after append | **the full draft text, unchanged** | **true** | 41 (`frame_live_41` rendered) |

The composer node was not replaced (`composerNodeReplaced:false`), the value survived, and
focus stayed in the textarea.

**B. A scroll while holding a draft.** Scroll the thread to the top with the draft in place:
value unchanged, still focused, frames still mounted.

**Verdict: the wipe is fixed on this path.** The producer is `onSubmit`/`syncDraft`
(`src/client/components/kikx-composer.mjs:40-56`) writing `app._state.draft` — state outside
the node, exactly as the rule requires — plus `composer-drafts.mjs` server-side drafts
(`GET …/composer/drafts` observed at boot). Recorded so nobody re-hunts it.

### J7 — Answer a question from the Inbox  → **works**

With one canned open question served on `**/api/v1/questions**`:
the Inbox renders `Agent Iron-Han · J5 Session…  Which database should we use for the primary
store?`, the card has a textarea and an `Answer` button, answering produced **exactly one**
POST to `…/questions/<id>/answer`, and the card remained in the list afterwards (the canned
answer returns `status:'answered'`, so that is my fixture's shape, not a product defect).

**Friction observed, real but minor:** the Inbox tab's accessible name is
`"Inbox, 1 unread questions"` (plural bug in the label text — *1 unread questions*), and the
tab carries `aria-selected="false"` in the snapshot *before* the click and only becomes
selected after the view switch. The unread count is part of the name, which makes
`getByRole('tab', { name: 'Inbox' , exact: true })` fail — an automation hazard worth knowing,
not a user-visible bug.

### J8 — Search the thread  → **works, with a measured debounce**

150 frames mounted, typed `zebra marker` into `.kikx-session-search__input` (the real header
input, `placeholder="Search"`, `aria-label="Search sessions and frames"`).

- frames **150 → 1** (the one matching frame), first change at **1,638 ms** after the first
  keystroke.
- `value` after typing: `"zebra marker"`; **focus stayed on the input**
  (`activeElement.className = kikx-session-search__input`). AGENTS.md's "stole the caret on
  every debounced query" regression is **not** present on this path.
- Long tasks during the typing window: 66, 60, 65, 71 ms — none over 100 ms.

The 1,638 ms is the debounce plus the filtered window, and `src/client/components/kikx-navigation.mjs:240-290`
(`reloadVisibleWindow`) explains the design: for a paged scrollview it re-scopes the local page
source synchronously and restores the caret (`:250-270`) rather than asking the server. So the
latency is one deliberate round of work, not churn. **Spec verdict: pinned** by
`spec/ui/puppeteer/search-clear-performance-puppeteer.mjs` (it asserts mounted items shrink on
search and that clearing does not re-render every visited page).

### J9 — Settings and the Plugins section  → **works** (my first attempt was wrong)

`SETTINGS_SECTIONS = ['General','Email','Plugins']`
(`src/client/components/kikx-system-settings-view.mjs:37`); Plugins is a **section**, not a
tab and not the default panel — `buildSettingsSectionBody` returns `buildPluginsSection(app)`
only when `active === 'Plugins'` (`:119-122`).

Clicking the real `Plugins` section row produced:

```
Signature verification disabled — unsafe mode
Installed Plugins
No plugins are loaded.
Install from path   [Browse]
Registry packages tagged 'kikx-plugin'. …
```

That is the honest empty state the code comment promises (`:120-121`), rendered without
error or console noise. My J5 attempt reported `pluginRows: 0` because it opened Settings and
looked at the default General panel — **that was my probe, not a defect.** Recorded explicitly
so the next reader does not re-file it.

**Minor, real:** `[data-kikx-settings-panel="plugins"]` does **not** exist — the selector that
a test or automation would naturally use matches nothing, because the plugins body is built by
`buildPluginsSection` (`kikx-settings-plugins-section.mjs`) rather than registered as a
settings *panel*. Automation must go through the section name instead.

### J10 — Agents view + the brain popup  → **view works; popup NOT VERIFIED**

Agents view with a fixture session that declares `participantAgentIDs`:

```
rows: ["Iron-Hand  Test Agent", "Mute  Test Agent"]
text: "Agents / 2 / In the J6 Session and inherited from parent sessions /
       All Masters Test Agent Hidden / Iron-Hand … Mute … / + Add Agent"
```

- The list is correctly **session-scoped** (both participants; a non-participant agent does
  not appear in it).
- **My J5 result of `rows: []` was my fixture's fault** — I omitted `participantAgentIDs`.
  With them present the rows populate. Recorded so this is not misfiled as a defect.

**Not verified — the brain popup.** I could not get a `kikx-thinking-rack` on screen to test:
`rackBefore: 0` because I had navigated to Settings, and my injection attempt returned
`"no rack"`. The producer is `document.createElement('kikx-thinking-rack')` at
`src/client/components/kikx-shell-builders.mjs:593`, mounted inside the **thread** section
(`buildThreadSectionFresh`, `:588`), so it only exists on the thread view; its data comes from
`thinkingAgents(buffer, sessionID)` (`src/client/state/thinking-state.mjs:319`) via
`update(agents, frames)`. I did **not** prove the popup's upward-opening window, its STOP
button, or its mobile placement on this tree. `spec/client/thinking-rack-repaint-spec.mjs`,
`thinking-rack-identity-spec.mjs` and `thinking-brain-stop-spec.mjs` exist and pin parts of
this — a browser lane targeting the thread view with a live thinking packet should close it.

---

## 3. Index rows (mergeable as-is)

| ID | Title | file:line | Severity | Spec | Fix direction |
|---|---|---|---|---|---|
| TD1 | Boot spends 466 ms in long tasks; worst LoAF blocks 245 ms | `src/client/app.mjs:13`, `:31`; `src/client/components/kikx-app.mjs:545-560` | high | unpinned | Split boot: define/render the shell before awaiting the plugin inventory; give the inventory fetch a timeout/abort |
| TD2 | ~535 ms window where the shell is painted but no tab bar exists; first real tab click only lands at 1,128 ms | `src/client/components/kikx-shell-builders.mjs:588-597`; `kikx-app.mjs:545-560` | high | unpinned | Render a placeholder/skeleton tab bar in the static markup or first paint, so the control exists before the shell build resolves |
| TD3 | `/api/v1/client-components` fetched twice per boot; the second call force-re-renders the thread | `src/client/app.mjs:13` and `src/client/components/kikx-data.mjs:229-234` (force at `:234`), called from `kikx-app.mjs:550` | medium | unpinned | Share one fetch result between the boot descriptor probe and `loadClientComponents`; do not `_syncFrameThread({force:true})` on first descriptor load |
| TD4 | First upward scroll mounts older pages and grows `scrollHeight` 18,544 → 57,835 px (3.1×), p99 frame delta 125–168 ms on 300 frames | `src/client/components/kikx-chat-scrollview.mjs` (page source); items at `kikx-frame-item.mjs:743` | medium | unpinned (only `spec/ui/puppeteer/filtered-lazy-scroll-puppeteer.mjs` covers filtered paging) | Budget page mounts per gesture; keep the mounted-page count bounded while re-reading |
| TD5 | 300 frames cost 11,127 DOM nodes (~37 nodes/frame) because each item eagerly builds its Quote/Copy/Expand toolbar inside the render callback | `src/client/components/kikx-frame-item.mjs:350-356` (unconditional `buildFrameQuickActions(...)` + `appendChild`), builder at `src/client/components/kikx-frame-quick-actions.mjs:181`; button labels `:190-191` | medium | partially pinned (toolbar *contents* pinned by `spec/client/frame-copy-spec.mjs`, `frame-quote-spec.mjs`, `frame-expand-button-spec.mjs`; per-frame DOM **cost** unpinned) | Build the toolbar on first hover/focus/keyboard-reach of the item instead of during render, and assert a nodes-per-item ceiling in a spec |
| TD6 | Inbox tab label pluralises wrongly: "Inbox, 1 unread questions" | src/client/components/kikx-view-containers.mjs:166 — the badgeLabel template literal appends " unread questions" for every count; count comes from unreadQuestionCount at src/client/state/questions-state.mjs:497 | low | **PINNED — three specs assert the wrong string verbatim** (spec/client/kikx-view-containers-spec.mjs:363, spec/client/rail-tab-badge-spec.mjs:85, spec/client/question-draft-preservation-spec.mjs:474), so a fix must update them too | Pluralise the label for count === 1 **and** update the three asserting specs in the same change, otherwise the suite rejects the fix |
| TD7 | The built-in Plugins **section** renders without a `data-kikx-settings-panel` hook, so a selector-based automation that works for plugin *panels* silently matches nothing here | `src/client/components/kikx-system-settings-view.mjs:119-122` builds it via `buildPluginsSection` (`kikx-settings-plugins-section.mjs:33`) instead of the plugin-panel path; the attribute is set only by plugin panels (`kikx-settings-panel.mjs:110`, spec-asserted for plugins at `spec/client/plugin-component-any-area-spec.mjs:373`) | low | unpinned for the built-in section (the plugin-panel path is pinned) | Either give the built-in Plugins section the same marker or document that built-ins are addressed by section name; add one spec asserting how automation reaches the built-in section |
| TD8 | *(cleared)* Always-on localhost scroll logger: recording is not the measured cost, and `?scrolllog=0` cannot clear the prototype patch | `src/client/lib/scroll-debug-logger.mjs:291-302` | info | unpinned | Keep as documented debug tooling; do not use `?scrolllog=0` as a perf control |

**Cleared in this lane — do not re-hunt:**

- Composer draft survives a live `frame.added` and survives a scroll (value + focus + node
  identity all intact). *Tested, passed.*
- Enter sends exactly once; one POST, 53 ms; `(Enter sends)`, no Send button. *Tested, passed.*
- Draft `DELETE` before message `POST` is deliberate and documented
  (`kikx-composer.mjs:88-94`). *Read and confirmed.*
- Search preserves the caret across the debounce and reduces 150 frames to 1. *Tested, passed.*
- The Plugins empty state renders honestly with no console noise. *Tested, passed.*
- Zero console errors, zero unhandled rejections, zero page errors, **CLS 0** across every
  journey in this report. *Recorded — the client is not noisy.*

---

## 4. Not measured / not verified (stated, not implied)

- **Everything against the hermetic fixture server**, not a live agent run. A real session with
  streaming turns may be heavier than the 300-frame fixture; I did not measure that.
- **The brain/thinking popup** (upward window, STOP) — could not mount the rack, see J10.
- **`spec/ui` playwright/puppeteer lanes** — not run in this lane; `:3001`/`:3002` do not serve
  this HEAD, and the client aggregate suite freezes at 1,522 pass (Kestrel C4), so a full
  browser lane was out of scope for me.
- **Mobile/responsive** (`src/client/styles/mobile.css` breakpoints) — not exercised.
- **The logger's prototype patch** was present in both arms of J4, so its cost is unpriced.
- **No fix attempted.** This lane is read-only on `src/`.

**Corrections made to this report after writing it (self-audit, 2026-12-27T14:52Z):**

- TD5 cited `kikx-shell-builders.mjs` for the per-item action row. Wrong file: the toolbar is built unconditionally inside the item render at `src/client/components/kikx-frame-item.mjs:350-356` via `buildFrameQuickActions` (`src/client/components/kikx-frame-quick-actions.mjs:181`). Row re-cited.
- TD7 claimed the `data-kikx-settings-panel` hook does not exist. Too broad: it is set for plugin panels at `kikx-settings-panel.mjs:110` and asserted at `spec/client/plugin-component-any-area-spec.mjs:373`. The narrower, true claim is that the built-in Plugins **section** (`buildPluginsSection`, `kikx-settings-plugins-section.mjs:33`) is not rendered through that path and carries no such marker. Row rewritten.
- TD6 was filed `unpinned`. Wrong: `kikx-view-containers-spec.mjs:363`, `rail-tab-badge-spec.mjs:85` and `question-draft-preservation-spec.mjs:474` assert the ungrammatical string verbatim. It is a real defect, but it is now a **spec change bundled with a fix**, not a free one-line edit. Severity stays low.

---

## 5. Reproducing this

Probes live in `/tmp/tempo-dogfood/` (not in the repo, by design):

| Probe | What it does |
|---|---|
| `j1-boot.mjs` | cold boot: paints, long tasks, LoAF, CLS, resource census, visible-surface census |
| `j2-scroll.mjs` | three scroll arms: 300 default / 300 `?scrolllog=0` / 3 control |
| `j3-composer.mjs` | draft survival across `frame.added` and scroll; Enter-send wire capture |
| `diag-inbox.mjs` | click-reachability diagnostic (`elementFromPoint`, boxes, overlays) |
| `j5-journeys.mjs`, `j6.mjs`, `j7.mjs` | journey sweeps, boot-window sampling, Plugins section, search |

Each writes a JSON artefact next to it (`j1-boot.json`, `j2-scroll.json`, …) and a PNG
screenshot (`/tmp/tempo-dogfood/*.png`). Run with `timeout -k 15 150 node <probe>.mjs` from
`/tmp/tempo-dogfood`. Screenshots referenced in this report:

- `j1-boot.png`, `j2-big-default.png`, `j2-big-nolog.png`, `j3-a-draft-after-live-append.png`,
  `j3-b-after-enter.png`, `diag-inbox-click.png`, `j5-inbox.png`, `j5-agents.png`,
  `j5-settings.png`, `j6-agents.png`, `j6-search.png`, `j6-settings.png`, `j7-search.png`,
  `j7-plugins.png`.
