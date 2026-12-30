---
title: Issue — the scroll down-and-lock floating button is always visible — invert to visible-when-unlocked (Signal/Discord-style)
status: current
doc_type: report
date: 2026-12-30
---

# Issue: the scroll down-and-lock floating button is always visible — invert to visible-when-unlocked (Signal/Discord-style)

- **Severity:** Low — UX polish; UI-visibility change only, function unchanged (owner ask, 2026-12-30T21:26Z).
- **Environment stamp:** `date -Is` = `2026-12-30T16:36:05-07:00`, HEAD `8b91978d` (checkout `/home/wyatt/Projects/kikx-workspace/kikx`), docs porcelain 0 lines, staged 0 at stamp time.

## Current behavior (measured, file:line at HEAD `8b91978d`)

The floating "down and lock" control is built unconditionally and is visible in
**every** lock state — there is no visibility logic anywhere in `src/`:

- **Element** — `src/client/components/kikx-scroll-lock.mjs:90-116`
  `buildScrollLockFloatingButton()` creates the `<button>` with class
  `kikx-session-toolbar__button kikx-session-toolbar__button--lock kikx-scroll-lock-floating` (`:95`),
  `aria-pressed` from lock state (`:96`), a primary `arrow-down-to-line` icon
  (`:108`) and a `lock-locked`/`lock-unlocked` badge (`:109`). It is mounted into
  the thread body by `src/client/components/kikx-shell-builders.mjs:631`
  (`sessionID ? buildScrollLockFloatingButton(app, sessionID) : null`).
- **Click handler** — `kikx-scroll-lock.mjs:111-114`: `click` →
  `app._toggleScrollLock?.()` → `toggleScrollLock()`
  (`src/client/components/kikx-frame-scroll-lock.mjs:50-66`): toggles the stored
  lock; when locking it sets mode `'top'` and animates to the latest message.
- **Lock state** — `kikx-scroll-lock.mjs:7` `const DEFAULT_LOCKED = true;`,
  read per session through `isScrollLockedForSession()` (`:25-35`, persisted in
  `localStorage` key `kikx.scrollLock.<sessionID>`). Default = locked for every
  fresh session.
- **Current visibility logic** — none. The only repainter is
  `paintScrollLockButton()` (`kikx-scroll-lock.mjs:118-142`): it updates
  `aria-pressed`, `title`, `aria-label` and the badge icon, with a churn guard at
  `:131-135`. A repo-wide grep for `scroll-lock-floating` / `button--lock` finds
  **zero** `hidden`/`display`/`visibility` toggling anywhere in `src/` — the
  button is always shown, and only its icon/label change with state.
- **Floating position (must stay identical)** —
  `src/client/styles/app-workspace.css:410-420`: `.kikx-scroll-lock-floating {
  position: absolute; right: 28px; bottom: 24px; … width: 45px; height: 45px; }`.
  The rule sets no `display` property, so the HTML `hidden` attribute would hide
  it as-is (an explicit `[hidden] { display: none; }` guard is recommended in
  case a base toolbar-button rule later sets `display`).

### State transitions that flip the flag (all already paint the button)

- **Break on user scroll** — `kikx-frame-scroll-lock.mjs:322-349`
  `breakScrollLockFromUser()`: releases lock + vendor `follow`, then
  `paintScrollLockButton(app, sessionID, false)` (`:347`). Reached from the
  scroll path `kikx-frame-scroll.mjs:624` when a real gesture moved the viewport
  (owner rule 2026-11-05: "ANY scroll from me, up or down, should unpin").
- **Auto-lock at bottom** — `kikx-frame-scroll-lock.mjs:376-415`
  `lockScrollAtBottom()`: locks instantly when a scroll reaches the bottom,
  paints `true` (`:412`).
- **Send re-engages lock** — `kikx-frame-scroll-lock.mjs:353-369`
  `ensureAutoScrollAfterSend()`: any send forces locked + `'bottom'` mode and
  paints `true` (`:360`).
- **Explicit top lock** — `kikx-frame-scroll-lock.mjs:37-48`
  `lockScrollToLatest()` paints `true` (`:46`).
- **Gesture listeners driving the break** — `kikx-frame-scroll.mjs:466-469`
  (`wheel`/`touchmove` → `_onFrameListUserInterrupt`, `pointerdown`, `keydown` →
  `_onFrameListKeydown`, each arming `_frameListUserGestureUntil`).

## Requested behavior (owner spec, quoted verbatim)

> "the 'down and lock' button… by default the button doesn't exist. If I scroll
> up… a button appears (same floating spot) with a down chevron… clicking it
> locks to bottom and it disappears… It shows up when NOT locked, disappears when
> locked… FUNCTION the same… I just want the UI to change."

In short: **hidden when locked, visible when NOT locked** — the exact inverse of
today's always-visible control. Lock function, persistence, and position are
unchanged.

## Implementation-surface map (visibility is centralized — the change is small)

| File:line | Change |
| --- | --- |
| `kikx-scroll-lock.mjs:118-142` `paintScrollLockButton()` | Add the visibility write in the same place the icon/label already repaint: `button.hidden = !next` (plus build-time init at `:90-116` from `locked`). Every lock-state transition funnels through this function, so one visibility line covers all transitions; extend the `:131-135` churn guard to include `hidden`. |
| `kikx-scroll-lock.mjs:108` | Icon: the spec's "down chevron" — today the primary icon is `arrow-down-to-line`. **Decision point:** `src/client/lib/icons.mjs` defines only `"chevron-left"` (`:56`), so a chevron-down requires adding an icon (or reusing `arrow-down-to-line`, which is already a down arrow). Owner/coordinator picks; either way this is icon-only. |
| `app-workspace.css:410-420` | No position change. Optional explicit `[hidden] { display: none; }` guard for `.kikx-scroll-lock-floating`. |
| `kikx-shell-builders.mjs:631`, `kikx-app.mjs:453` | No change — mount point and `_toggleScrollLock` wiring stay. |

### Specs pinning current button behavior (must be re-ruled, not silently broken)

- `spec/client/scroll-lock-spec.mjs:62-94` — "the floating lock button reflects
  and toggles the session state": builds the button **visible** and asserts
  `aria-pressed`/`dataset.icon` in both states. Under the new rule the unlocked
  state (`:84-91`) must assert *hidden* instead (or `paint(false)` must be
  invoked through a path that the test observes).
- `spec/client/scroll-lock-paint-spec.mjs:11-31` — repaint no-op test paints
  `false` at `:28` and reads attributes off a still-present button; add a
  hidden/visible assertion.
- `spec/client/stylesheet-links-spec.mjs:259-262` — pins `.kikx-scroll-lock-
  floating` 45×45 and svg 1.575em: **unaffected** (geometry untouched).
- `spec/ui/puppeteer/send-pin-and-unpin-puppeteer.mjs:95-127` and
  `spec/ui/puppeteer/send-pin-interim-puppeteer.mjs:82-90` — read
  `.kikx-session-toolbar__button--lock` `aria-pressed`/`dataset.icon` from the
  **live DOM**. Both scenarios end in the locked state after a send
  (`ensureAutoScrollAfterSend`), where the button remains visible, so these
  should keep passing — but any assertion reading the button while *unlocked*
  must tolerate `hidden`.
- `spec/client/icons-spec.mjs:13` — icon-name allowlist; a new `chevron-down`
  icon must be added here.
- No spec pins "always visible" as prose; the visible-in-both-states behavior is
  implicit in `scroll-lock-spec`/`scroll-lock-paint-spec` construction.

## Edge cases

1. **Initial load / fresh profile:** `DEFAULT_LOCKED = true`
   (`kikx-scroll-lock.mjs:7`) ⇒ starts locked ⇒ **button hidden by default** —
   matches "by default the button doesn't exist".
2. **Scroll up (any gesture):** `breakScrollLockFromUser` → `paint(false)` →
   button **appears** in the same floating spot. Covers wheel, touch, pointer,
   and keyboard (`kikx-frame-scroll.mjs:466-469`).
3. **Reach the bottom while unlocked:** `lockScrollAtBottom` → `paint(true)` →
   button **disappears** (today it just flips its badge; this is the visible
   behavioral delta).
4. **Click the button (unlock→lock):** toggle locks ⇒ `paint(true)` ⇒
   **disappears after click** — per spec. Note the flip side: today, clicking
   while unlocked re-locks; under the new rule the button is only *shown* while
   unlocked, so the visible click always means "lock to bottom/latest and hide
   me". The unlocked→locked toggle remains reachable via send/bottom paths.
5. **Send while scrolled up:** `ensureAutoScrollAfterSend` forces lock ⇒ button
   hides (function unchanged).
6. **Programmatic scrolls must NOT show it:** layout/paging scrolls are
   non-gesture (`programmatic` guard, `kikx-frame-scroll.mjs:595-596`; anchor
   restore `kikx-chat-scrollview.mjs:320-321` only arms on `wheel`/`touchmove`/
   `keydown`) ⇒ they never call the break path ⇒ no spurious button flicker.
7. **Session switch:** state is per-session (`kikx.scrollLock.<id>`) and the
   button is rebuilt by the shell with the session's lock state — init
   `hidden = locked` at build time (`kikx-scroll-lock.mjs:90-96`).
8. **Debug reader:** `src/client/lib/scroll-debug-logger.mjs:87` queries the
   button by class; a `hidden` attribute does not remove it from the DOM, so
   that reader is unaffected.

## Hygiene

Read-only lane: zero repo file edits, staged 0, docs porcelain EMPTY at stamp,
no git commands beyond status/rev-parse. Draft only, in `/tmp`; the coordinator
holds the git write.
