---
title: "Draft-restore regression: afterRender's composerValue restore fires unguarded — wrong-session restore and stale/sent text re-entry past the 7663d2ae fix"
status: current
doc_type: defect-writeup
date: 2027-01-01
severity: high
env:
  date_is: "2027-01-01T12:47:25-07:00"
  head: 2a035282602b4baf1275f0e2936bce7b1c821996
  head_subject: "fix(plugins): strip legacy XML tool-call markup from model history"
  staged: 0
  porcelain: "M spec/ui/spike/canvas-cards/spike-results.json; ?? MEMORY-2026-12-28.md; ?? docs/plans/command-execution-seam-addendum-duplication.md (foreign, untouched)"
---

# Draft-restore regression — investigation report

## Observation (user verbatim)

> "This bug still isn't fixed (restoring a not-yet-sent user message is still buggy, and is still firing when it shouldn't). Please investigate and file a report."

Evidence screenshot: `/home/public/wyatt-desktop/Pictures/Screenshots/session-2027-01-01-19-30-23.737.png`.
OCR status: the `ocr` call was issued first this investigation (frame `aa2d17a8-6bbb-427c-b373-9d45f82562be`); its result had not returned when this draft was written — the diagnosis below therefore quotes code, not screenshot pixels. [measured: ocr pending; screenshot text not yet folded in]

## Diagnosis — the mechanism, hop by hop [measured: all file:line reads this session]

Where a not-yet-sent draft is persisted:
- Keystroke → `syncDraft` (`src/client/components/kikx-composer.mjs:46-55`) → `syncComposerDraft` (`src/client/components/composer-drafts.mjs:283-317`): bumps revision, schedules a debounced localStorage write (`:319`, 120 ms) and a server PUT (`:357`, 250 ms) to `PUT /api/v1/sessions/<id>/composer/drafts/<draftID>` (`:391`).

Where it is restored — there are TWO restore paths:
1. **Activation path (guarded):** `activateComposerDraftSession` (`composer-drafts.mjs:154-281`), called after every shell rebuild (`kikx-shell-builders.mjs:186`). Guards present:
   - session-identity guard `if (app._activeComposerDraftSessionID === sessionID) return null;` (`composer-drafts.mjs:162`) — same-session re-render/reconnect never re-hydrates;
   - sent-tombstone check `draftMatchesSent(...)` before painting local (`:176`) and server (`:214`) copies;
   - unit-normalized timestamp conflict resolution (`:229-246`).
2. **afterRender snapshot path (UNGUARDED — the regression):** `kikx-frame-scroll.mjs:144-148` inside `afterRender`:
   ```js
   if (!app._state.draft && snapshot.composerValue) {
     app._state.draft = snapshot.composerValue;
     syncComposerDraft(app, snapshot.composerValue);
   }
   if (composer && composer.value !== (app._state.draft || ''))
     composer.value = app._state.draft || '';
   ```
   `snapshot.composerValue` is the raw textarea value read at shell-build time (`kikx-frame-scroll.mjs:91`). Introduced by `7d1421af` (2026-10-30, "preserve user state across renders").

## Symptom (b) — the false trigger, and the exact missing guards [measured]

The `:144` restore has NONE of the three guards the activation path has:

1. **Missing session-identity guard.** `sessionID` and `sessionChanged` are in scope in the same function — the frame-scroll restore a few lines up correctly requires `!sessionChanged` (`kikx-frame-scroll.mjs:130-136`), but the composer restore at `:144` does not. Quote of the guard that exists on the good path and is absent here: `if (app._activeComposerDraftSessionID === sessionID) return null;` (`composer-drafts.mjs:162`).
2. **Missing sent-tombstone check.** `draftMatchesSent` (`composer-drafts.mjs:71-79`, fed by `markComposerDraftSent`, `:84`) is module-private, so the `:144` path can never consult it — text whose delivery was acknowledged can be re-entered into model + controller + localStorage + server PUT without ever touching the tombstone store that `7663d2ae`/`e7b1739b` built.
3. **Missing clear-intent/restore-authority check.** `:144` cannot distinguish "the model lost the user's work during a rebuild" (its stated intent, comment at `:141-143`) from "the model was deliberately cleared / belongs to another session". Compare `restoreComposerDraftOnFailure` (`kikx-composer.mjs:216-226`), which at least refuses to double-restore (`if (app._state.draft) return;`).

Concrete false-trigger sequence reachable in code [measured reads; sequence is code-traced, NOT browser-reproduced this session — labeled inference where noted]:
- **Cross-session wrong-restore:** `selectSession` (`kikx-editors.mjs:322-343`) sets `app._state.selectedSessionID = sessionID` (`:324`) and re-renders (`:335`) but NEVER clears or rebinds `app._state.draft` [measured: grep `_state.draft` across `kikx-editors.mjs`, `kikx-navigation.mjs`, `session-state-utils.mjs` → zero writes]. Two failure modes follow:
  - if `_state.draft` still holds session A's text at B's render, `:147-148` unconditionally paints it into B's textarea — an unguarded restore under the wrong session identity;
  - if `_state.draft` is empty while the pre-switch textarea still shows text (capture at `:91` reads the live DOM), `:144-146` re-enters it and `syncComposerDraft` persists it as **session B's** draft (selectedSessionID already flipped at `kikx-editors.mjs:324`, measured).
- **Stale/sent text re-entry:** any rebuild where the model reads `''` while the captured textarea still carries pre-clear text re-publishes that text via `:145-146` — `syncComposerDraft` then schedules both the localStorage write (`composer-drafts.mjs:309-310`) and the server PUT (`:316`), re-materializing a draft row the send-time cleanup deleted. The tombstone check that would stop this is unreachable from this file [measured: `draftMatchesSent` has no export, `composer-drafts.mjs:71`].

This is why the bug "is still firing when it shouldn't": the 2026-12-23 fix guarded ONLY the activation path.

## Regression history [measured: git log/show]

| Commit | Date | What it did | Why it misses this case |
|---|---|---|---|
| `e7b1739be7631c47db7364c72b86a15c93f292ef` | 2026-10-25 | "invalidate drafts when their message is delivered" — tombstones delivered draft ids; delayed PUT/DELETE races handled | Tombstone consulted only by `activateComposerDraftSession`; the `kikx-frame-scroll.mjs:144` path never imports it |
| `7d1421afa7199304d7064259fb98dbc2dfead3e1` | 2026-10-30 | "preserve user state across renders" — INTRODUCED the `snapshot.composerValue` restore [measured: `git log -S "snapshot.composerValue"` → this commit only] | Introduced the second restore path with no session/sent/clear guards |
| `7663d2ae0ca528b52dd853441e1c89f582bdfd26` | 2026-12-23 | "stop sent/old drafts from reappearing in the Message box" — owner bug 2026-12-23; fix list explicitly says *"activateComposerDraftSession hydrates only once per session activation (never on same-session render/reconnect)"* | Its diff touches `composer-drafts.mjs`, `kikx-composer.mjs`, `kikx-app-helpers.mjs`, runtime/server — **not** `kikx-frame-scroll.mjs` [measured: `git show 7663d2ae --stat`, 10 files, frame-scroll absent]. The afterRender path was never covered; the user's "still isn't fixed" is exactly this gap |

Prior reports: `docs/reports/2026-12-27-ui-dogfood-journeys.md` J6 covers draft *survival* (wipe) and records the send-cleanup timing (`kikx-composer.mjs:88-94`), cleared — it does not cover wrong-session restore. No existing report documents the `:144` path [measured: grep over docs/reports].

## Spec coverage [measured]

- Pinned: `spec/client/composer-drafts-spec.mjs` — activation-path guards pinned at tests `:160` (empty server can't erase local), `:172` (delivered draft can't be restored from stale server row), `:202` (real server draft repopulates), `:250` (newer local wins), `:273` ("re-rendering the active session never rehydrates drafts" — asserts GET count 0 on the ACTIVATION path only). `spec/client/composer-send-delivery-spec.mjs:105/113/130` pins send-failure restore semantics.
- **Unhandled: `grep -rn "composerValue\|shell rebuild" spec/client spec/ui` → ZERO hits for the afterRender composer-restore at `kikx-frame-scroll.mjs:144-148`.** No test anywhere asserts when (or whether) that restore may fire. The question-draft specs (`question-draft-preservation-spec.mjs`, `inbox-draft-preservation-playwright.mjs:209`) cover a different (question) draft mechanism.

## Expected vs actual

- **Expected:** a not-yet-sent draft restores only (1) on genuine session activation or a rebuild that verifiably lost the user's work, (2) never for text recorded as sent, (3) never across a session switch; every restore path applies the same three guards.
- **Actual:** `afterRender` restores whenever `_state.draft` is empty and the captured textarea is not — no session-identity check, no sent-tombstone check, no clear-intent check — and paints `_state.draft` into the fresh textarea unconditionally (`:147-148`), so cleared/sent/other-session text can re-enter the composer and be re-persisted as a live draft.

## Reproduction (manual, for the owning lane)

1. Open session A, type a message, do not send; switch to session B (or reload into B). Observe whether A's text paints into B's composer (`:147-148` path).
2. Send a message in a session and, while a shell rebuild lands (SSE reconnect/frame burst), observe sent text re-entering the box and a `PUT .../composer/drafts/<id>` re-creating the row (`:144-146` path).
3. Screenshot evidence: `session-2027-01-01-19-30-23.737.png` (OCR pending at draft time).

## Suggested fix (recommendation only — coordinator holds the repo write)

1. Guard `kikx-frame-scroll.mjs:144` with the same session identity the sibling restore uses: require `!sessionChanged` and, stronger, `app._activeComposerDraftSessionID === sessionID`.
2. Export a read-only `composerDraftWasSent(sessionID, draft)` (wrapper over `draftMatchesSent`) and refuse the restore when it matches — one tombstone store, every path.
3. Restore only on verified loss: e.g. capture whether the pre-rebuild textarea value equals `controller.text` for the SAME session before trusting `snapshot.composerValue`.
4. Reset/rebind `_state.draft` in `selectSession` (`kikx-editors.mjs:322`) so session switches never carry composer text across identities.
5. Add the missing spec: an afterRender-path pin asserting (a) no restore on same-session rebuild when the model was deliberately cleared, (b) no restore across `sessionChanged`, (c) no restore of tombstoned text.

## Landing path recommendation

`docs/reports/draft-restore-regression-2027-01-01.md` + one index line in `docs/README.md` — the proven convention (no `docs/issues/` exists).

---
Investigation only: zero repo file edits; staged 0; porcelain unchanged (before/after identical to the three foreign entries above). No git operations performed. Inference vs measurement labeled throughout; browser reproduction not run this session.
