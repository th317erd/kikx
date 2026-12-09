---
title: Startup follow-mode race
status: active (defect reproduced, not fixed)
doc_type: report
audience: [developers, maintainers]
---

# Startup follow-mode race (2026-12-09)

Open defect, found by a full-estate canary. Not fixed: the intended behaviour needs an
owner ruling, and the fix must be verified against a reproduction rather than guessed.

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
