# Client AEOR audit — 2026-12-28 (MiMo, read-only)
> **Status: completed** — a dated read-only audit (2026-12-28); no source file was modified. (Authority banner added 2026-12-29 for documentation-gate compliance.)

Scope: `src/client/**` checked against every pitfall in the project AGENTS.md
"Client / DOM work" section plus the source line limits, and the reference skill
`~/.bot-common/codex/skills/aeor-web-components/SKILL.md`. Static read-only grep
audit; NO source file was modified. Three grep passes (proc-e1b62c81aa6069d0,
proc-1eac05345b446bd7b, proc-060f2f1a8a7f195a, proc-ac521f67ddb63bd2).

FILENAME NOTE: the todo's DoD predates today and names `2026-12-27-client-*.md`;
this report was actually written 2026-12-28 and is dated accordingly. Same
directory and `*-client-*` shape; only the date prefix differs.

## 1. Source line limits (500 soft / 800 hard)

- HARD (≥800): **0 files.** No mandatory-refactor violations exist today.
- SOFT (>500): **22 files** (wc -l; corrected 2026-12-28T17:36Z — the original 18-file sweep missed `state/` and `tool-renderers/`, output proc-57b92fdda6fc0933):
  composer-drafts.mjs 564 · kikx-agent-controller.mjs 518 · kikx-app.mjs 726 ·
  kikx-chat-scrollview.mjs 775 · kikx-chat-view.mjs 635 · kikx-data.mjs 714 ·
  kikx-frame-filter-popup.mjs 634 · kikx-frame-item.mjs 767 ·
  kikx-frame-scroll-lock.mjs 522 · kikx-frame-scroll.mjs 734 ·
  kikx-inbox-view.mjs 664 · kikx-navigation.mjs 753 · kikx-question-frame.mjs 739 ·
  kikx-runtime-events.mjs 612 · kikx-shell-builders.mjs 765 · kikx-topbar.mjs 645 ·
  tool-frame-summary.mjs 756 · lib/markdown-renderer.mjs 723 · state/session-state-utils.mjs 531
  · state/questions-state.mjs 755 · state/kikx-state.mjs 792 · tool-renderers/tool-use-base.mjs 791
  (last four added by the 17:36Z correction sweep — see §6).
  AGENTS.md's "known offender" `kikx-app.mjs` is confirmed at 726.
- Limits apply to hand-written source; `emoji-data.mjs` (269) is fixture-like data
  and was not counted against soft limit even if it crossed (it does not).

## 2. Pitfall-by-pitfall verdicts (each with file:line or CLEARED)

| Pitfall | Verdict | Evidence |
|---|---|---|
| `tag()(children)` non-callable | CLEARED | grep `\btag\(\)\(` → 0 hits (RC=1) |
| boolean `condition && child` renders "false" | CLEARED | all 15 `&& tagname` hits are `if`/comparison logic, not DSL children — context-checked each: settings-page.mjs:34, kikx-scroll-lock.mjs:132-134, tool-use-patch.mjs:42-44, todo-summary.mjs:79, script-tool-use.mjs:86/107, kikx-frame-quick-actions.mjs:126/299/301/303, kikx-question-frame-patch.mjs:172 |
| event casing (`.onKeydown` not `.onKeyDown`) | CLEARED | all distinct DSL events used: onChange/onClick/onClose/onFocusout/onInput/onKeydown/onMousedown/onSelect/onSubmit/onValuechange/onAction — first cap only. The 3 internal-cap hits (kikx-question-frame.mjs:666 `onDismissAnswer`, :704 and kikx-question-card.mjs:431 `onSettleExpired`) are plain handler-OBJECT properties (`this._handlers.onSettleExpired`), not element DSL events |
| generic `.attr(name,value)` | CLEARED | grep `\.attr(` → 0 hits |
| static `.textContent('x')` used as setter | CLEARED | `.textContent(` without `bindState` → 0 occurrences (D2_COUNT=0) |
| ReactiveState nested mutation / `array.push` no-notify | **3 CONFIRMED nested writes** (corrected 17:36Z, see §6) | `state.questionsState.loading = true` kikx-runtime-events.mjs:580, `state.questionsState.error` :604, `loading = false` :607 mutate the plain object held as top-level key of the kikxState ReactiveState (kikx-state.mjs:201) — bypasses the Proxy `set` trap of reactive-state.js, so NO notify fires; each path compensates with explicit `app._requestRender()` (:540-541 and :610-611), so subscriber visibility of the transition is statically unprovable. Non-violations among the other `state.X.Y =` hits: frame-delivery-status.mjs:16 (comment), error-boundary.mjs:203 (plain capture record, not ReactiveState). The 7 `array.push` hits are on fresh locals or node-local arrays (questions-state.mjs:460 pushes into a group it just built) — none proven a live ReactiveState slice; alias exclusion remains pattern-limited |
| binding/listener disposal on rebuild | MOSTLY SOUND; 2 candidates below | cleanupBindings called at rebuild/dispose sites: kikx-frame-item-content.mjs:109, kikx-frame-item.mjs:267/302/706, kikx-app.mjs:441, tool-renderers/tool-use-base.mjs:66/107, kikx-ocr-frame.mjs:41/82. All 5 popup components pair document listeners (emoji-picker:311/317, frame-filter-popup:550-551/557-559, overflow-popup:226-235, composer-history:132/138, participants-popup:151-160) |
| rebuild-wipes-in-progress-answer | CLEARED for the composer path | no `replaceChildren`/`replaceWith`/`innerHTML=` in kikx-composer.mjs, kikx-chat-view.mjs, composer-drafts.mjs (M pass → 0 hits) |
| keyed lists / restore focus | NOT VERIFIABLE BY PATTERN | requires runtime exercise; static audit cannot confirm; flagged as untested |

## 3. Findings (violations / risks confirmed with file:line)

1. **kikx-composer-history.mjs — document listener not tied to element teardown.**
   `connectedCallback()` at :35, **no `disconnectedCallback()` in the file**.
   The outside-click document listener (`_installOutsideHandler`, add at :132,
   remove at :138) is removed only via `close()`/`_removeOutsideHandler()`. If the
   element is disconnected while open, the capture-phase `pointerdown` listener on
   `document` leaks. Imbalance scan: add=7 remove=1 (node-local listeners die with
   their nodes, which is fine; the document-level one is the risk).
2. **state/system-settings-plugins.mjs:222 — `visibilitychange` listener added with
   no removal anywhere** (add=1 remove=0). Registered inside a function (not module
   top-level): if that function can run more than once, listeners stack. Needs a
   guard or an `off`; confirmed absent by grep (proc-ac521f67ddb63bd2, section R).
3. **26 DSL-building files never reference `cleanupBindings`/`__bindings`** (T pass):
   agent-script-form, agent-tag-form, client-view-surfaces, compact-frame-view,
   kikx-agent-team-views, kikx-compaction-frame, kikx-default-agent-config-form,
   kikx-frame-filter-popup, kikx-frame-item-helpers, kikx-frame-scroll, kikx-inbox-list,
   kikx-inbox-view, kikx-modals, kikx-question-card, kikx-question-frame,
   kikx-settings-email-section, kikx-settings-panel, kikx-settings-plugins-section,
   kikx-shell-builders, kikx-sidebar-session-objects, kikx-statusbar,
   kikx-system-settings-view, kikx-view-chrome, kikx-view-containers,
   tool-renderers/script-tool-use, tool-renderers/todo-tool-use. NOT every entry is a
   violation — a file that builds a subtree once (never rebuilt while live) needs no
   manual cleanup. These are **candidates requiring review of whether they rebuild a
   live bound subtree**; not confirmed defects. Highest-risk shapes: the view/container
   files that mount on navigation (kikx-view-containers, kikx-inbox-view, kikx-modals).
4. **Soft line-limit debt (22 files, §1 — count corrected 17:36Z)** — none hard-blocking; kikx-app.mjs (726)
   remains the named offender for the next refactor pass.
5. **App-lifetime listeners with no removal, likely by design** (documented, not
   filed as defects): lib/scroll-telemetry.mjs:189/190/194/270, lib/scroll-debug-logger
   (6 adds), lib/error-boundary (2/1). These are singletons initialized once at module
   load; acceptable unless a reload path exists (not evidenced).

## 4. Environment notes

- `vendor/aeor-web-components/` does NOT exist inside the kikx checkout (`find` → empty);
  `src/client/lib/aeor-ui.mjs:7` imports `'/vendor/aeor-web-components/elements.js'`
  as a server route. The skill symlink resolves correctly
  (`SKILL.md -> ../../../../Projects/aeor-web-components/SKILL.md`). AGENTS.md's
  "`/vendor/...`" therefore means the served route, not a repo dir — consistent, but
  worth knowing for greps that expect a local vendor dir.

## 5. What this audit does NOT prove

- Static grep only: no page was exercised, no console captured; the skill's
  "verify the resulting interaction" step is NOT done here.
- Nested-mutation and keyed-list checks are pattern-limited (§2).
- Finding 3 is candidate-level, not confirmed per-file defects.
- No source file, test, or config was modified; `docs/` received only this report.

## 6. Coordinator-validation addendum — 2026-12-28T17:36Z (first-party re-verification + two corrections)

Re-run against the live tree, read-only on source; `git status --porcelain` still shows only this report as the audit's own addition (the other porcelain entries have mtimes pre-dating the 17:14Z report write).

CORRECTED — §1 soft-limit count 18 → **22**: the original sweep covered `components/` and `lib/` but missed `state/` and `tool-renderers/`. Added: state/session-state-utils.mjs 531, state/questions-state.mjs 755, tool-renderers/tool-use-base.mjs 791, state/kikx-state.mjs 792. HARD ≥800 = **0** re-confirmed; kikx-app.mjs = 726 re-confirmed.

CORRECTED — §2 ReactiveState row: the stated evidence "0 hits" was false. `state.X.Y =` does hit (5 refined hits; 3 are real nested writes). Row rewritten with file:line and the `_requestRender` mitigation; verdict is now "3 confirmed nested writes, statically compensated at each site, subscriber visibility unproven".

RE-VERIFIED independently (each §2 verdict reproduced): `tag()()` 0 hits (grep RC=1); `.attr(` 0 hits (RC=1); `.textContent(` without `bindState` 0; all 15 `&&`-child citations read at their true paths — every one is comparison/`if` logic, none a DSL child; event casing — `.on*(` uniq -c yields exactly the 11 first-cap DSL events plus onSettleExpired ×2 and onDismissAnswer ×1, and those 3 internal-cap lines are handler-object properties (kikx-question-frame.mjs:666, :704, kikx-question-card.mjs:431); rebuild-wipes composer greps 0 hits (RC=1); cleanupBindings sites land on the cited lines (frame-item :267/:302/:706, frame-item-content :109, kikx-app :441, tool-use-base :66/:107, ocr-frame :41/:82); popup document-listener pairs land on the cited lines (filter-popup 550/551↔557/559, overflow 226/227↔233/235, participants 151/152↔158/160, emoji-picker 311↔317, composer-history 132↔138); composer-history has `connectedCallback` at :35 and no `disconnectedCallback` (Finding 1 stands); `visibilitychange` add at state/system-settings-plugins.mjs:222 with no removal anywhere in the file (Finding 2 stands); the no-cleanupBindings list re-counts to exactly 26 (24 named files `none` + tool-renderers/script-tool-use + tool-renderers/todo-tool-use).

STILL NOT PROVEN (unchanged limits): keyed-list/focus restoration and the skill's runtime interaction check need a live page; nested writes through aliases cannot be excluded statically; Finding 3 stays candidate-level — spot-check kikx-inbox-view.mjs has 0 `bindState` and 0 `cleanupBindings` (it does not bind+rebuild), so it is not a confirmed defect.
