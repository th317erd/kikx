---
title: Startup follow-mode race
status: current (unreproduced since 2026-12-09; retained as a canary, no product change made)
doc_type: report
audience: [developers, maintainers]
---

# Startup follow-mode race (2026-12-09)

Open defect, found by a full-estate canary. Not fixed: the intended behaviour needs an
owner ruling, and the fix must be verified against a reproduction rather than guessed.

## Outcome (2026-12-09 00:55)

**Not reproduced since the click-race fixes; no product change was made.** The conditional at
`kikx-chat-scrollview.mjs:116` is unchanged, because nothing currently demonstrates that it is
wrong. Evidence: 8 consecutive clean lane runs, two full `ui:puppeteer` lanes run concurrently
(double the browsers) both 68/68, and six parallel copies of this spec 6/6 — after it had fired in
2 of 6 runs. The most likely explanation is contention: the failing runs were also throwing
`Node is detached from document`, and a failing test holds its browser longer.

What remains useful is the instrument, not a fix: the spec now reports the inputs the follow
decision was made from when the wait times out, so a future sighting names its own cause. If it
returns with `follow:false` and `target===last`, the narrowed read is the culprit; if `target!==last`,
it is late page totals. Only then is a product change justified, and it will need an owner ruling
on intended behaviour (recorded at the end of this document).

## Symptom

`spec/ui/puppeteer/mobile-bottom-follow-gesture-puppeteer.mjs` fails **2 of 6 lane runs** with:

```
timed out after 15000ms waiting for the reader to enter follow mode at the bottom
```

It had been failing intermittently before that (1 in 6) on an assertion
`followState() === true`; the spec was changed to wait for follow mode rather than sleep a
fixed 500 ms, which turned a wrong assertion into an accurate symptom. Solo runs pass 3/3,
so it needs concurrent load to appear.

## What follow mode means here

The vendored scrollview (`aeor-web-components/components/aeor-scrollview.js`) defaults
`_follow = true` (line 67). It is cleared in only three places:

| line | condition |
| --- | --- |
| 440 | `setFollow(false)` — explicit API |
| 511 | `scrollToPage()` — a deliberate un-pin, by design |
| 1304 | a **user-intent** scroll upward by more than 4px while following |

Nothing in the vendor clears follow on its own during load, so the clear comes from the
client.

## Where the client decides

`src/client/components/kikx-chat-scrollview.mjs:116`:

```js
this.element.setSource(this.source, {
  follow: target === last && !this._viewIsNarrowed(),
  preserveItems: true,
});
```

follow is therefore true **only if** the load lands on the last page **and** the view is not
narrowed. The adjacent comment documents that the explicit `scrollToPage()` jump is skipped in
exactly that case, because `scrollToPage` forces `follow = false` — which is the right call when
it applies, and a trap when the condition is false at the wrong moment.

`_viewIsNarrowed()` is defined immediately below and reports true when a search query is present
or the window filters differ from the defaults. A transient state during startup — filters not
yet applied, page totals not yet known, a narrowed read before the default preset lands — would
make `follow` false for that render, and nothing afterwards re-arms it, so the reader sits at the
bottom without following.

## Evidence update (2026-12-09 00:50) — it may have been load, not a scroll bug

Since the last click-race fix (`60498039`, composer send path), the follow-mode timeout has
**not occurred in roughly ten lane runs**, and it did not appear under deliberately doubled load:

- 8 consecutive lane runs after the diagnostic was added: 8/8 clean.
- Two full `ui:puppeteer` lanes run **concurrently** (double the browsers, ~78s each): both 68/68.
- Six copies of this spec run in parallel: 6/6 pass.

Before those fixes it fired in 2 of 6 runs. The failing runs it appeared in were runs that had also
been producing `Node is detached from document` failures — each failing test holds its browser
longer, which raises contention for the shared Chromium/GPU budget. That makes "startup got slower
than 15s under load" a plausible explanation for the timeouts, and it would mean the conditional at
`kikx-chat-scrollview.mjs:116` is fine and the 15s ceiling was simply too tight for a degraded run.

This is not proof. The honest status is: **unreproduced since the click fixes, no longer observed**.
The diagnostic stays armed, so if it returns the failure will name the input that caused it rather
than merely announcing a timeout.

## What would confirm it

The spec already samples `follow`. Instrument the same run to also capture, at each render:

- `target` and `last` for the `setSource` call,
- `_viewIsNarrowed()` and the inputs to it (`query`, `getFilters()`),
- the value passed as `follow`.

If the failing runs show `follow: false` with `target === last`, the cause is a narrowed read at
startup; if they show `target !== last`, it is the page landing (page totals arriving late).

## Why it is not being patched blind

Three plausible fixes (default follow to true once the first tail render settles; re-arm follow
after the preset applies; ignore a narrowed read before the first default-filter render) differ in
observable behaviour — the second can yank a reader who legitimately scrolled during startup. This
is a user-facing scroll contract; it needs the owner's intended behaviour, not the smallest diff.
