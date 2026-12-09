---
title: Filter system — one global bag, scoped universes, Inbox facet
status: current
doc_type: plan
audience: [developers, maintainers, operators]
applies_to: development-v3
last_verified: 2026-12-09
---

# Filter system — one global bag, scoped universes, Inbox facet

> **IMPLEMENTED (S1–S8, 2026-12-05/06) — sign-off artifact, kept current.**
> This
> document is the sign-off artifact for the filter redesign that grew out of
> the Inbox/Update-message feature discussion. The owner's instruction: land it
> now even if we update it as we recurse. §15 records the owner's four
> confirmations (2026-12-05); §16 holds parked/future items; §17 is the
> changelog (including the 2026-12-08/09 owner redesign amendments). Everything
> else reflects explicit owner rulings.
>
> ~~DESIGN STAGE (2026-12-05): agreed in review, not yet implemented.~~
> Superseded by the landed slices — see §17.

## 1. Context

Three conversations merged into one design:

1. **Update messages** — the coordinator's `progress` and `end-turn` calls
   ("big updates") land in the user's Inbox as a message with a **bot-provided
   summary that is required to send it** (the ask-user tool schema requires
   `summary`, 1–160 chars; the client renders it verbatim, and a first-line
   truncation survives only as the legacy fallback), an expandable full body,
   and **no reply input and no acknowledge/respond buttons**. The former
   `Reply` textarea and the `Acknowledged`/`Respond` pair are gone (ruling,
   2026-12-08; see `kikx-update-frame.mjs`). Answering is the existing
   Quoted-Message feature; *reading* is recorded as `frame.read_at`, which turns
   the title-bar control into a green check. **Dismiss** is a round control in
   the host title bar and closes instantly — one round trip, no countdown
   (`a69fbff7`) — which is the intentional difference from a Question, whose
   close always rides the receipt window that rule 3 pins.
2. **Inbox = filters for the Session** — the Inbox becomes a filtered view
   rendered by the session machinery (same scrollview, same components, one
   single Question component), not a parallel list with its own cards.
3. **One global filter bag** — owner ruling: filter state is global;
   navigation changes it; any system that touches filters touches *only the
   keys it needs*, which is how we avoid collisions between features.

## 2. The model

There is **one global view of messages across all sessions** and **one global
filter bag** on app state. A session is not a special view — a session is the
global view narrowed by a filter whose value is a session UUID (owner: *"A
'Session' filter would also provide a UUID for a Session ID … it is the way we
filter the global view of messages across all Sessions down to a specific
session"*).

Navigation never swaps filter state; it applies **minimal named deltas** to
the one bag. Because a surface's *universe* (which frame types it can ever
show) is a property of the surface — not of the category checkboxes — presets
never need to stomp unrelated keys.

## 3. Five kinds (+ two things outside)

Owner model (2026-12-05): the Inbox's *3-in-1* (show Important, show
Question, hide all other types) is ONE plural **type** filter; Hidden/Read is
its own filter; kinds work **independently** of each other.

| Kind | What it answers | Values | Written by |
| --- | --- | --- | --- |
| **`type`** (plural inclusion) | WHICH messages are served — absent types are not served ("hide all others" is implicit) | a set of concrete types; **absent param = default = ALL types** (current behavior); per-surface default set on the descriptor | rows toggle category groups of the set; **a jump CLEARS `type` → destination default** (owner) |
| **`read`** (Inbox widen) | Include acknowledged items in the Inbox feed — independent of `type` | **`read_at` timestamp** (null = unread); derived `read ⇔ read_at` is set. `acknowledged_at` is written alongside as a deprecated mirror for pre-rename readers (`src/core/frames/frame-acknowledge.mjs:5-8`). Set by the round title-bar control (`POST /api/v1/frames/:id/read`) and by answering a Question — **not** by an Acknowledge/Respond pair, which the 2026-12-08 ruling removed (rendering never) — answers *that* AND *when* (owner) | user only; presets never touch |
| **`subsessions`** (widen) | Expand `scope` to the session's descendants — label **"Include sub-sessions"** (owner naming) | boolean; **resting default OFF** (plain session = current only, owner); **the Inbox PRESET sets it ON** (§7) — wire rides the `f_*` gate convention (`f_subsessions`) so both doorways parse it with zero new code; modifies WHICH SESSIONS serve, never item state | user only; presets declare it (§7.5) |
| **`hidden`** (widen) | Include `hidden:true` (soft-deleted) items — session/grid instance `deleted`, label "Hidden" | boolean | user only; presets never touch |
| **`scope`** | Which session: `all` or a UUID | value | navigation transitions only |
| **`query`** | `q`, one global text key | text | Search UI; jumps clear it **with the toast contract (§9)** |

**`read` ≠ `hidden` (owner reversal):** these messages are a valid, critical
part of the session and **must ALWAYS SHOW there** — so read-ness deliberately
do **not** ride the `hidden` property (that stays soft-delete-only). `read`
governs Inbox-feed inclusion only — and **questions migrate onto it too
(owner yes):** answering a question sets `read_at`, the questions
store's unread trigger moves to "rendering never marks read", and the badge's
unread becomes `read_at`-derived Inbox-wide.

Outside the bag (unchanged): **presentation toggles** (`Raw`/`Debug` —
never transport) and **badges** — a badge counts world state (unread
questions, later pending Inbox messages); filters describe view state, so
the Inbox badge never entangles with filter keys.

The popup's **facet rows** (Question, Inbox, Tools, …) are category-level UI
over the `type` set (a row toggles its group of concrete types); the surface
**universe** (§6) is presentation + defaults, not a server concept.

## 4. Key table (final, Option A)

Owner chose **Option A**: `Inbox` is a sibling facet beside `Question`
(Question keeps its own transport, counts, and specs).

| key | kind | label | default | wire | status |
| --- | --- | --- | --- | --- | --- |
| `user` | facet | User | on | `f_user` | existing |
| `agent` | facet | Agent | on | `f_agent` | existing |
| `question` | facet | Question | on | `f_question` | existing |
| **`inbox`** | **facet** | **Inbox** | **on** | **`f_inbox`** | **NEW** — frames that route to the Inbox (progress + end-turn updates) |
| `session` | facet | Child Sessions | on | `f_session` | existing — *historical key name kept for wire stability; means child-session frames, **not** scope* |
| `tools` | facet | Tools | on | `f_tools` | existing |
| `commands` | facet | Commands | on | `f_commands` | existing |
| `compaction` | facet | Compaction | on | `f_compaction` | existing |
| `deleted` | hidden (instance) | Hidden | off | `f_deleted` | existing (widen-only; soft-delete — `hidden:true`) |
| **`read`** | **read (inbox)** | **Hidden/Read** | **off** | **`f_read`** | **NEW** — its OWN property/filter (owner reversal): backed by **`read_at`** (a date — answers *that* it was acknowledged and *when*), set **only by Acknowledge/Respond** (both actions qualify); messages **ALWAYS SHOW in the session** — acknowledgment gates Inbox-feed inclusion only; deliberately NOT the `hidden` property. ("/Read" suffix = historical user-benefit copy.) |
| **`subsessions`** | **widen (instance)** | **Include sub-sessions** | **off** (resting); **ON in the Inbox preset** | **`f_subsessions`** | **NEW (pivot, owner 2026-12-05)** — widens `scope` to the session's descendants via the canonical downward walk ∩ the viewer's allowed set; scope-shaping, not item state. Distinct from the existing `session` facet ("Child Sessions" = spawn/reference frames — different meaning, left alone). |
| **`scope`** | **scope** | Session scope | `all` | **`s=<uuid>`** (confirmed §15) | **NEW** — value key; master/solo/gates never touch it; part of the refetch signature |
| **`q`** | **query** | Search | `''` | `q` | existing state (`sessionSearch`), promoted to a first-class kind |

The earlier working name **"Important" was renamed to "Inbox"** (owner):
*"Inbox properly describes my desire for this set of filters"* — the label
names a place, not a judgment. The word appears in two namespaces — view id
`inbox` and facet key `inbox` — with no code collision; specs speak
`view:inbox` vs `filter:inbox`.

## 5. Write contract, cascade, execution order

### 5.1 Two writer classes

- **Systems** (navigation presets, features, toast-restore) write **only**
  through `applyFilterDelta(bag, patch)`: sets the listed keys, normalizes
  them, runs declared on-cascades, touches nothing else. Spec asserts
  untouched keys are byte-identical.
- **User gestures** in the popup (master row, Ctrl-solo, row toggles) keep
  full-set select semantics — those are deliberate user actions, not system
  writes.

### 5.2 The cascade rule (owner FYI, 2026-12-05)

`inbox` carries one declared edge: `onCascadesTo: ['question']`.

- When `inbox` transitions **off → on**, `question` is forced **on**.
- When `inbox` transitions **on → off**, `question` is **never touched** —
  turning updates off must not hide important Question messages by accident.

Reachability: `inbox=on, question=off` is a **legal, served** state — it is
the "scan for one important message" view — but it is only reachable by the
user explicitly turning Question off, never as a side effect of an Inbox
action. The server never enforces the cascade; every combination is
legitimate wire.

### 5.3 Execution order makes solo an exception-less case

Ctrl-solo is not special-cased (owner): solo = **turn every facet off first,
then toggle the target on** — and the target's on-cascade fires during that
toggle. Solo(`inbox`) therefore yields `inbox + question` on, everything else
off, with no solo-specific code. All facet writes funnel through one
primitive, `setFacet(bag, key, on)`, which applies declared on-cascades; the
popup, the master row, solo, and system deltas all get the rule for free.

### 5.4 Master row

Governs **categories only** (existing code contract): all-on satisfies the
cascade trivially; all-off is an explicit action with the master row as the
escape; it never touches gates, `scope`, or `q`.

### 5.5 Key applicability and drift (owner ruling, 2026-12-05)

Owner: *"clearing keys should be contextual, and specific to the
circumstance"* — recommendation adopted for now:

- **Wire + signature carry only the surface-applicable keys** — a key the
  current surface does not offer is neither sent nor signed, so it cannot
  perturb refetch or leak into requests.
- **The bag retains off-surface values** (minimal-touch) — with one owner
  exception: **`type` is cleared on every jump** and falls back to the
  destination's default type set (`scope` is of course set by the jump).
  `read`/`deleted` instances and unrelated keys are retained.
- **Clearing is contextual:** individual Transitions (§7.5) declare which
  foreign/legacy keys they clear, specific to the circumstance — no blanket
  auto-clear rule.

## 6. Surface descriptors

Each surface declares its universe and its applicable facet rows — a
generalization of the existing, proven precedent (*"No session means no frames
on screen … the popup keeps only the one control that still applies"*).

```js
{
  id: 'inbox',
  defaultTypes: [ 'Question', 'end-turn', 'progress' ],  // what a jump clears `type` back to
  universeStatus: 'open',                                // status open; unread-by-default feed
  rows: [ 'question', 'inbox' ],                        // category rows over the type set
  widen: [ 'read', 'subsessions' ],                      // Hidden/Read + Include sub-sessions (default OFF)
  source: 'global',                                     // route family (§10)
}
```

(The universe is **client-side presentation + defaults**; the wire is
self-describing: an explicit `type` set in, frames out — and an **absent
`type` param defaults to ALL types**, i.e. current behavior.)

**Status vocabulary seam (slice-inversion fix):** `open` is defined per
type — Questions use the questions store's existing open semantics (not
answered, not settled/expired); Inbox updates use the acknowledged/cleared
state machine from S8 (whose "Respond also clears?" decision is parked in
§16). Until S8 lands, `defaultTypes` serves questions only (the update type
simply doesn't exist yet) — the status seam ships in S2, the update vocabulary
fills in at S8. **Read is its own property (owner):** `read_at`
(timestamp — one field says *that* it was acknowledged and *when*; boolean
`read` derives from it being set) — set only by **Acknowledge or Respond** —
never by rendering — and never stored as `hidden`: these messages always
show in the session; acknowledgment only governs Inbox-feed inclusion.
**Questions migrate too (owner yes):** answering a question sets
`read_at` as well, and the questions store's unread trigger moves to
the same rule — **rendering never marks read**; the badge's "unread" becomes
`read_at`-derived across the whole Inbox (spec 21 covers questions). **Soft-deleted sessions:** excluded from the Inbox universe
by default (hidden sessions stay hidden); revisit only inside the S2
wire-shape decision.

| Surface | Universe | Facet rows | Gate | Notes |
| --- | --- | --- | --- | --- |
| Session | one session's frames (`scope=<uuid>`) | all 8 | Hidden | scope fixed by navigation; no scope chip needed |
| Inbox | **current session — PIVOT (owner): the Inbox is a filter on the open session**, default types `{Question, end-turn, progress}`, **status open** | `question`, `inbox` | **Hidden/Read** (`read`) + **Include sub-sessions** (`subsessions`, default OFF) | default feed = open ∧ unread of THIS session; widen rows add `read:true` items and (toggle) descendant sessions; session transcript unaffected; unchecking both rows = "No frames" + escape rules |
| Projects grid | sessions, not frames | none | Hidden | the existing behavior, now stated as a descriptor |
| Plugin views | declared by the plugin | declared | declared | same mechanism, no core edit |

**Feed ordering (decided under the owner's delegation — *"whatever makes the most engineering sense, for stability, reliability, performance"*):**
pure recency interleave across sessions — one sort key keeps cursor math
simple and stable — with a compact **origin-session chip** on every row for
provenance. Grouping was rejected: it buries recency (the owner's stated
priority) and complicates cursor paging.

Because the **universe does the narrowing**, the Inbox preset never has to
switch off `tools`/`compaction`/etc. — those types are not in its universe —
which is what makes the minimal-touch deltas of §7 actually minimal.

## 7. Navigation presets — exact deltas

Every jump also pins bottom per the scroll doctrine (arrived-via-nav case);
§11 states the full anchor policy for filter changes — default = jump to the
bottom (most recent).

| Trigger | Delta (only these keys) | Side effects |
| --- | --- | --- |
| Open session `S` | `{ scope: S, type: cleared → default (all) }` (+`q: ''` if q non-empty) | toast per §9; pin bottom |
| Open **Inbox** (sidebar click) | THE INBOX PRESET (owner, exact): **`type = [end-turn, progress, question]`, `subsessions = true`, EVERY other filter reset/disabled**, `q` cleared — a §7.5 Transition with a DECLARED full-reset step list (this preset deliberately touches many keys; minimal-touch governs everything else) | pin bottom; **undoable via the preset-undo toast (§9)**; `scope` stays whatever session is open (Inbox = filter ON the open session); `scope=all` feed retained as the route default |
| Open Projects grid | `{ scope: 'all', type: cleared → default, q: '' }` (+toast if q was set) | grid behavior otherwise untouched |
| Settings | *touches nothing* (P7 holds: the shell must not branch on view name) | — |

A jump lists `type` explicitly **as a clear-to-default** (owner: type is
cleared when we jump, falling back to the destination's defaults); the §5.2
cascade still guards later row toggles independently. Minimality spec: after
any preset, every key not listed (and not reachable by a declared
on-cascade) is byte-identical. **The Inbox preset is the declared exception:**
its §7.5 step list resets every other filter on purpose (owner: "every other
filter is reset (disabled)") and is undoable — the Transition snapshots the
prior bag and raises the §9 preset-undo toast, so minimal-touch's guarantee
becomes *restorable* instead of *untouched* for this one named move.

### 7.5 Transitions (the owner's model)

Presets are instances of a general **Transition**: a named move from state A
to state B that runs *all* steps necessary, in order — filter delta, clearing
of **known sub-scopes**, the toast check, and the anchor/scroll target.
Hard rule (owner): **changing `scope` always clears the sub-scopes** (items
related to the previous session — anchors, cursors, session-local caches) so
no session-scoped residue can leak into the next feed. Scope-change
navigation therefore lands at the bottom (§11 rule 5), and the Transition is
where future per-session location memory will slot in (§16). This section is
the seed of the "think it through properly" pass the owner asked for; full
step lists get specified during S4.

**Deep links:** a view deep link serializes the live keys it needs — view
id + `scope` + surface-applicable facet/gate deltas + `q`; restore = apply
that delta (minimal-touch again). The existing view-deep-link feature carries
it; no new mechanism.

## 8. Per-surface popup behavior

The popup renders from the surface descriptor: pinned master row over that
surface's facets, the applicable facet rows with counts, the surface's gates
below a rule, then the Raw/Debug view toggles (never rows, never transport).
`stateHasFilters` / clear-button behavior are unchanged and include `q`
plus **the surface's own gate** (`deleted` on sessions/grid, `read` on the
Inbox), never `scope` and never a gate the surface does not offer.

## 9. Search-clear alert contract

Owner: clear the search on navigation **but alert the user**, with an easy
restore.

- **Trigger:** a preset sets `q` from non-empty → `''` (i.e. any navigation
  jump taken while a search term is live). Filter tweaks never clear `q`.
- **Preset-undo toast (owner, 2026-12-05):** applying a preset that resets
  filters (the Inbox preset above all) raises a toast offering **Undo** —
  one mechanism, two triggers: (i) the search-clear restore below and
  (ii) full-bag snapshot restore for preset resets. Undo re-applies the
  exact prior bag + `q` (byte-identical) and raises no further toast.
- **UI (primary):** the framework toast helper —
  `showToast('We just cleared your search filter term.', { actionLabel: 'Restore', onAction })`
  where `onAction` re-applies the saved term via `applyFilterDelta({ q: saved })`.
  Single instance (a newer clear replaces the container's toast); Restore is
  idempotent (helper returns an idempotent dismiss function).
- **Wiring:** `aeor-toast.js` joins `OPTIONAL_COMPONENT_URLS` in
  `src/client/lib/aeor-ui.mjs` (boot-tolerant optional-load pattern).
- **Alternate UI (documented fallback, owner's wording):** an inline filter
  box — *"{N} messages are hidden because of your active search term.
  [Clear it to see all messages]"* — kept in this document if the toast proves
  insufficient in review.

## 10. Transport

Filters are a **transport** concern (existing doctrine): the client sends
what changed; the server decides what is served; a local predicate may never
gate rendering (lazy-load honesty).

- **One query core**, two doorways: the existing path route
  (`/api/v1/sessions/:id/frames|frame-counts|messages`) keeps serving the
  session view unchanged; a **new global route** (`/api/v1/frames`)
  serves `scope=all` for the Inbox and the grid, taking `scope`, the
  surface's universe types, facet deltas, `q`, and a window cursor. Both
  doorways call the same core. **The exact param-name table
  (scope/type/status/cursor, with examples; absent `type` = all types per
  owner default) is the S2-entry spike's
  deliverable (§14)** — invented once, there, not guessed twice here.
- **Counts** mirror scope+universe (`null` = unknown remains legal; the popup
  already handles it).
- **Ownership scoping:** the global route applies session ownership before
  anything else (`scope` narrows within it; a scope the caller may not see
  serves nothing) — non-negotiable even in today's single-user setup.
- **Refetch signature** = surface-applicable facet keys + gate + `scope` + `q`
  — a scope change refetches exactly like a checkbox does.
- Wire deltas stay sparse (`f_*` only when different from default) so "no
  params" still means "the default view".
- **Paging vocabulary (existing endpoint, unchanged):** no cursor = newest
  page (the bottom); `before=<cursor>` = next older page; `after=<cursor>` =
  load *forward* from a relative point; legacy `offset`/`limit` still served;
  `limit` on every request. Filters + `q` ride **every** page request, and the
  server slices **after** filtering — a page/chunk addresses the *filtered*
  stream (the endpoint's own contract: paging must walk matches, never raw
  rows). New work adds keys (`s`, `f_inbox`, universe types), never a second
  paging path.

### 10.1 S2-entry spike — measured decision (2026-12-05)

Wire table for the global doorway `GET /api/v1/frames`:

| param | meaning | default |
| --- | --- | --- |
| `s` | scope: one session UUID, clamped to the viewer's visible set | **absent = the whole visible set** |
| `type` | inclusion CSV of concrete frame types (category rows expanded client-side via `frameTypesForFilters`) | **absent = ALL types** (owner rule) |
| `status` | inclusion CSV of statuses (`open`, …) | absent = no status constraint; the Inbox default sends `status=open`; the read widen-row **drops the param** (open ∪ read = everything of the selected types) |
| `q` | search text, existing semantics | absent = none |
| `before` / `after` | keyset cursor on `updated_at` (µs) — NOTE: the session route's `before`/`after` ride frame *filename order*; same names, route-scoped value space (documented, not unified) | absent = newest page |
| `start` | anchor = frame ID → resolved to its `updated_at` → forward walk (§11 rules 2 and 5 relative loads) | absent = none |
| `limit` | page size | 100 (session-route caps apply) |
| `f_subsessions` | widen: expand `scope` to its descendants — route resolves `descendantSessionIDs(scope, tree)` ∩ viewer-allowed, passes the exact serve-set to the core (with `scope` normalized to `all` so the set is the single source of admission) | absent = current session only (owner default) |

- Counts twin: `/api/v1/frames/counts` (same params; path-only
  classification; `null`-unknown stays legal). The session doorway keeps its
  `f_*` encoding; **one query core** normalizes both encodings to a set of
  admitted types + constraints.
- **Ownership:** the viewer's visible set comes from the canonical
  `resolveVisibleSessionIDs` — the **downward** walk `{V} ∪ descendants`,
  the same shared helper the questions inbox uses (`session-ownership.mjs`
  warns explicitly against swapping directions). `s` is clamped to that set;
  absent `s` = the set. Applied before anything else (§10 rule).
- **Measured plan** (dev, PostgreSQL 18.6, `en_US.UTF-8`; 315,448 docs,
  237,225 session-space, 50,142 frames, **71** Question frames):
  - baseline newest-100 (`LIKE '/kikx/sessions/%/interactions/%/frames/%'`
    + `ORDER BY updated_at DESC LIMIT 100`): **39 ms** — parallel seq scan +
    top-100 sort.
  - trial `documents (updated_at DESC)` index (created inside a rolled-back
    tx; `pg_indexes` verified unchanged after): **0.4 ms actual** — ~100×,
    and O(100) instead of O(table); keyset `before`/`after` rides the same
    index for every page. **DECISION: S2 ships this index via migration.**
  - **Collation footnote (measured):** byte-range prefix bounds are UNSAFE
    under `en_US.UTF-8` — `path >= '/kikx/sessions/' AND < '/kikx/sessions0'`
    returned **0** rows while `COLLATE "C"` returned 237,225. The core uses
    LIKE-prefix (+ filename type rejection, before hydration); never raw
    byte-ranges without `COLLATE "C"`.
  - **Do NOT ride the questions index for the feed:** questions live as
    per-session `questions.json` files (N file reads, no frame-recency
    order); Question frames already sit in frame space (71 rows, pruned at
    the path level) so **one frame-walk serves the whole Inbox universe**.
    The questions store stays the authority for dedupe/wake/counts/answer
    state. Re-measure against these baselines if frames-space grows ~10×.
  - `status=open` hydration cost is trivial: `type=` prunes at the path
    level first (71 candidate bodies today), so status filtering never
    scans the table.

## 11. Scrollview integration — existing pagination, extended by filters

Owner constraint: this **must** ride the existing pagination systems —
filters apply **with each page loaded**, a specific chunk loads at the
requested page/offset *with filters applied*, and the scroll system keeps
working exactly as designed, extended by filter mechanics rather than
replaced ("just extended in feature set by some new filter mechanics").

**Source adapter per surface:** `setSource()` + `pageToken(index)` + row
rendering; the component drives `scrollview-page-load/loaded/error`, the
follow contract (`scrollview-follow-change`, open-at-bottom), and
`scrollview-state`. Consumer-owned writes use the doctrine seams only:
`programmaticScrollActive`, `pageAtOffset`, `markProgrammaticScroll`.

**Anchor policy on a filtered refetch** — the filter signature is part of the
source; a signature change is a `setSource` reset, so pages fetched under an
old signature can never interleave (the token carries the signature):

1. **Pinned — the default, most circumstances:** request the newest filtered
   page and *remain pinned to the bottom*. "Most recent" is what the user
   should be paying attention to; the follow contract is held through the
   reset (the vendor's setSource-reset tests cover exactly this).
2. **Not pinned — stay relative (owner A/B ruling):** load **relative** and
   stay put. Map the current view's anchor (the frame nearest the viewport
   top, with its screen offset) into the filtered stream, request the chunk
   around that point plus what lies *forward* from it — "whatever we can" —
   and display it so the user stays as close to where they are as possible.
   The transition will still land like a hard jump (the view changes
   drastically — as jarring as a bottom-jump, and unavoidable), but relative
   anchoring keeps them *in place*, specifically so someone reading a
   **Question or Important message is not moved off it** ("they stay where
   they are, and the jump is not nearly as harsh"). When the exact anchor
   frame was filtered out, clamp to the **nearest** position; bottom is *not*
   a fallback here — it occurs naturally only when the anchor already sat
   near the end.
3. **Ordinary incremental paging (no filter change):** existing behavior
   untouched — position preserved, no jump. The 1s-debounce search behavior
   is likewise unchanged.
4. **Scrollview identity across filter changes (owner's "Proper Scrollview
   Identity"):** a frame that exists in BOTH the previous and the new filter
   sets **remains present** — it never leaves the list, never remounts, and
   never replays its entry animation; keyed reconciliation
   (`createKeyedList`) adds/leaves only the entering/leaving ids. This
   continuity is what makes rule 2's "stay where you are" mechanically true.
5. **Scope changes are cross-feed:** the anchor lives in the old session's
   stream and cannot map — scope transitions always land at the bottom (most
   recent) and clear their sub-scopes per §7.5 (owner-confirmed).
6. **Live arrivals (presumed inherited — S4 verifies):** frames arriving
   while a filtered feed is open follow the existing session rules — pinned
   feeds append under the follow contract; un-pinned feeds do not shift
   (frame-priority order). The cross-session fan-in is new; the behavior is
   not.

One unified scroll system with new filter mechanics on top — not a second
system beside it.

**S4-entry spike verdict (landed 2026-12-05):** rule 4 was impossible
consumer-side — `setSource` wiped the whole window (`replaceChildren` +
segment-map clear + fresh page loads), proven empirically by spec 18
(`before=8 after=4`) after reading it from source. The vendor extension
`setSource(source, { preserveItems })` + optional `source.matches(item)`
aeor-web-components `2fd5afc`) preserves keyed nodes across resets (retained
page elements survive the gap pass; excluded frames leave instantly via
`matches`); Kikx wires both at its two setSource call sites (paged thread
source + local source). Spec 18 is now GREEN — same node, connected
survivors, leaving keys gone.

## 12. Components

- **One Question component.** `<kikx-question-frame>` renders in the session
  transcript, in the filtered views, and in the Inbox. The Inbox's own card
  builders (`kikx-inbox-view`/`kikx-inbox-list` rows) are deleted. A **guard
  spec** asserts a single registered question-card element that the inbox
  imports — "an exact copy" made structural.
- **One Update component**, same rule, used on both surfaces; expand/collapse
  candidates `aeor-disclosure` (verify API before committing).
- **Badge seam:** sidebar descriptors may carry an optional
  `count(state) → number|null` with one generic badge renderer — **the Inbox
  is the only item that ever passes a count** (owner: no badges on other menu
  items). The current hand-rendered Inbox row folds into this seam.

## 13. Red-first spec seeds

1. Delta minimality — preset changes only listed keys + declared cascade
   closure; others byte-identical (**deep-compare** — a shallow check passes
   shared-reference mutation).
2. Cascade on — `inbox` off→on ⇒ `question` on.
3. Cascade off — `inbox` on→off ⇒ `question` byte-identical.
4. Scan state — `inbox=on/question=off` reachable via Q toggle; served as
   inbox-only.
5. Solo order — solo(`inbox`) = all-off then on-cascade ⇒ `{inbox, question}`
   only; solo(`question`) ⇒ `question` only, inbox off.
6. Master row never touches gates/scope/q.
7. Scope signature — changing `scope` refetches; signature stable across
   no-op re-renders.
8. Transport — global route serves universe types with facet/gate/q deltas;
   counts mirror scope; chunks slice **after** filtering (page/offset/cursors
   address the filtered stream, never raw rows).
9. Surface descriptors — popup rows per surface (session 8+gate; inbox 2
   rows + Hidden/Read gate; grid gate-only — the existing precedent, now
   asserted).
10. Toast round-trip — clear→toast→Restore re-applies exact term; no toast
    when q already empty.
11. Single question element guard (component rule §12).
12. Origin routing — Inbox reply/quote/ack acts on the frame's origin session
    (real seam: the composer quote-queue targets the *current* session — none
    at `scope=all`; needs an origin override + draft-rack interplay).
13. Filtered refetch while pinned → newest filtered page, remains pinned
    bottom (follow held through the source reset); arrival via nav same.
14. Inbox badge — unread-open count unchanged; no other descriptor renders a
    badge.
15. Filtered refetch while not pinned → chunk at the relative point (+ what
    lies forward), nearest-position clamp when the exact anchor is filtered
    out; the viewport stays as close to its prior position as the stream
    allows (NO bottom fallback — a reader of a Question/Important message
    must not be moved off it).
16. Page tokens bind the filter signature — a page fetched under signature A
    never renders into signature B's stream (stale-page guard).
17. Inbox default feed = open ∧ unread; the `read` widen row adds
    `read:true` items; `read` never touches `hidden` and never affects the
    session transcript (messages always show there).
18. Filter change keeps shared frames mounted — same keyed node, no remount,
    no entry-animation replay for frames present in both sets — asserted at
    the **e2e level** (node identity, never adapter-side text) per the
    S4-entry spike.
19. A scope Transition clears every declared sub-scope (no session-scoped
    anchor/cursor/cache residue) and lands bottom. **Tautological until
    §7.5's Transition step-registry exists (S4) — do not claim it green
    before then.**
20. Off-surface keys: not wire-sent, not signature-included, retained in the
    bag; a Transition clears a foreign key only when declared (§5.5).
21. `read_at` is set ONLY by a qualifying action — the round title-bar control
    (`POST /api/v1/frames/:id/read`) or answering a Question; rendering never.
    (`acknowledged_at` is written alongside as a deprecated mirror for
    pre-rename readers.) `read` derives from it; it is never stored as `hidden`
    (the session always shows the message). Assert: timestamp
    appears/advances on action, absent otherwise. **Questions included:**
    answering sets it; viewing/rendering never does (migrated unread trigger).
    *The earlier wording named an Acknowledge/Respond pair, removed by the
    2026-12-08 ruling.*
22. A jump clears `type` → destination default set; every other unlisted key
    byte-identical (deep-compare).
23. Wire: absent `type` parameter = default = all types; present = inclusion
    list (absent types are not served).
24. `f_subsessions=1` + `s=<uuid>` → the serve set = descendants of `s`
    ∩ the viewer's allowed set (route-level; core receives the exact set);
    absent `subsessions` → current session only (default off, owner).
25. Sub-sessions composes with kind-independence: `f_subsessions` never
    alters `type`/`read` state, and presets other than the Inbox preset
    never touch it.
26. Inbox preset (sidebar click): exact end-state = `type=[end-turn,
    progress, question]` + `subsessions=true` + every other filter off +
    `q` cleared; Undo restores the prior bag byte-identical (no toast
    loop); scope untouched (the preset filters the OPEN session).

## 14. Slices (implementation order)

Entry spikes (owner-approved) gate their slices; S1 starts immediately:

- **S2-entry SPIKE:** wire-shape table for `/api/v1/frames` (param names for
  scope/type/status/cursor + examples; absent `type` = ALL types per owner
  default), ownership scoping on the route, and
  a **measured** query plan against the live documents store — including
  whether the Inbox should ride the existing questions index (+ a small
  update index) instead of a cross-session scan. Exit = numbers + decision,
  written into §10. **DONE 2026-12-05 — results in §10.1** (index migration
  decided; questions-index verdict: no; ownership walk chosen; wire table
  pinned).
- **S4-entry SPIKE:** framework capability for §11 rule 4 — can the adapter
  preserve row-node identity across a `setSource` reset, or does the
  scrollview's page/segment machinery remount? Exit = verdict + (if needed)
  a vendor extension plan; spec 18's assertion shape follows from it.

- **S1** Taxonomy: kinds (`type`/`read`/`hidden`/`scope`/`query`), row
  groups over the type set, cascade metadata, `setFacet` + `applyFilterDelta`
  — shared module, specs 1–6 (specs 21–23 attach to S2/S4/S8).
- **S2** `scope` key through state, signature, and the new global route +
  shared query core (specs 7–8).
- **S3** Surface descriptors driving the popup (spec 9).
- **S4** Source adapters on the scrollview protocol + transitions (§7.5) +
  anchor policy + identity + token/signature binding (specs 13, 15, 16, 18,
  19).
- **S5** Toast wiring: optional-URL load + preset trigger + restore (spec 10).
- **S6** Single Question component extraction + guard spec (spec 11), Inbox
  card builders deleted.
- **S7** Badge seam; Inbox row folds in (spec 14).
- **S8** The Update message feature itself: frame type, origin routing
  (spec 12), renderer, `Acknowledged`/`Respond` state machine (sets
  `read_at` on either action — spec 21) — lands on top of
  S1–S7 with no new surfaces.

## 15. Confirmed — owner said yes to all four (2026-12-05)

1. **Scope wire name `s=<uuid>`** and keeping the historical `session` facet
   key (Child Sessions) for wire stability — **CONFIRMED**.
2. **Two-doorway transport** (§10): add the global route sharing the query
   core; do **not** migrate the session path route now — **CONFIRMED**.
3. **Toast trigger breadth:** fire on *every* navigation jump that clears a
   non-empty `q` (including session→session) — **CONFIRMED** (rule (a)).
4. **Vendor catalog stale-note fix** — **CONFIRMED and EXECUTED** same day:
   vendor commit `75ad5db` (the same stale claim in `overview.md` and
   `README.md` was rewritten too; vendor documentation-spec + node-runnable
   suite green, docs-only diff).

## 16. Parked — Update-feature micro-decisions

Carried from the feature discussion; blocking only at S8:

- Progress flood: coalesce to one open Update per session vs one entry per
  call.
- Does **Respond** also mark the update cleared, or only Acknowledge?
- Acknowledge-only wakes nobody (no message) — confirm.
- Literal button caption: **RESOLVED by owner 2026-12-06 — `Acknowledged`**
  (correcting this document's earlier `Acknowled`); flips to `Respond` when
  text is typed.
- Does the Inbox badge start counting pending Updates, or stay
  questions-only?
- **Future (owner-flagged):** in-memory per-session page/offset/location
  memory so users retain navigation positions when jumping around — interacts
  with the §7.5 Transition system and will eventually qualify the
  "scope changes land bottom" rule (restore-last-position instead). Park
  until requested.


## 17. Changelog

- **2026-12-05** — initial design landed (owner: "land a doc now — even if we
  end up updating it as we recurse"). Incorporates: Option A (`Inbox` facet),
  the rename from "Important", the cascade rule + execution-order solo
  resolution, master-row agreement, the aeor-web-components scout corrections
  (toast exists; scrollview page protocol committed; no in-repo vendor copy —
  the server maps `/vendor/` to the live checkout, and deploy archives
  committed refs only).
- **2026-12-05 (pagination ruling)** — owner: filters **must** go through the
  existing pagination systems — filters applied with each page load; chunks
  load at the requested page/offset with filters applied; pinned stays pinned
  to the bottom; **default = jump to the bottom (most recent)**; not-pinned
  loads forward from the relative point with bottom as fallback; one unified
  scroll system, extended not replaced. §10/§11 updated; spec seeds 13/15/16
  (seed 13 previously forbade filter-change jumps — corrected to match this
  ruling).
- **2026-12-05 (anchor refinement, owner A/B)** — (A) pinned stays pinned
  after filtering; (B) not-pinned loads **relative** and stays as close to
  the current view as possible: the drastic transition is unavoidable, but
  relative anchoring keeps the reader in place — they may be looking at a
  Question or Important message. My earlier "bottom fallback when the point
  maps to nothing" is **removed** — clamp to nearest instead; bottom occurs
  only naturally at the stream's end. §11 rule 2 + spec 15 corrected.
- **2026-12-05 (second recursion — moved here from §16, where it was
  misfiled)** — owner rulings: Inbox = **open-only** plus a new `read` gate
  ("Hidden/Read") revealing Acknowledged/Finished/Read items; scope changes
  modeled as **Transitions** that always clear known sub-scopes; "Proper
  Scrollview Identity" — frames present in both filter sets remain present
  (keyed, no remount/replay); per-session location memory flagged as future.
  Ordering/provenance **delegated to engineering judgment** → recency
  interleave + origin-session chip (§6). Specs 17–19 added; §11 rules 4–5
  added.
- **2026-12-05 (confirmations — moved here from §16)** — owner: **yes ×4** —
  §15.1 scope wire `s=` + keep historical `session` facet; §15.2 two-doorway
  transport; §15.3 toast on every q-clearing jump (rule (a)); vendor
  stale-note fix EXECUTED (`75ad5db`: catalog + overview + README, docs gate
  green, docs-only diff). §15 is a confirmed record; the vendor item closed.
- **2026-12-05 (AGIS critical review + repairs)** — full-document pass
  (`devil_vs_angel` + `test_protocol` cynic + `ponder` checkpoint). Owner:
  yes to doc-repair; **contextual key-clearing** with the recommendation
  adopted (bag retains, wire/signature surface-applicable only, Transitions
  declare clears — new §5.5); **two entry-spikes** added to §14 (S2: wire
  shape + ownership + measured query plan; S4: rule-4 capability + e2e
  node-identity assertion). Repairs: stale header/§4/§8 wording, §16→§17
  misfiled bullets moved, phantom §10 shape pointer replaced by the S2 spike
  deliverable, status-seam/soft-deletion/deep-link/live-arrival notes added,
  spec 20 added. Read-gate union-vs-read-only semantics **PENDING owner**.
  Held-back cynic annotations (specs 1/12/19 hardening) await owner word.
- **2026-12-05 (four answers + read-property reversal — the consolidated
  kinds pass)** — owner: ① `type` is cleared on **every jump** → falls back to
  the destination's default types; ② wire `type` absent = default = ALL
  types (current behavior); ③ cynic annotations folded in (specs 1/12/19
  hardened); ④ **Read ⇔ Acknowledged** — rendering never sets read, only
  Acknowledge/Respond do — **and then the reversal:** read must NOT ride the
  `hidden` property because these messages **always show in the session**
  (critical session content); `read` is its own property + own filter,
  `hidden` stays soft-delete-only. §3 rebuilt as five kinds (type/read/
  hidden/scope/query; toggles + badges outside), §4 rows, §5.5 type-clear
  exception, §6 descriptor (`defaultTypes`), §7 deltas clear-to-default,
  specs 1/12/17/19 hardened + 21–23 added (now 23), §14 wire/S1 wording.
- **2026-12-05 (`acknowledged_at`)** — owner: store an **`acknowledged_at`
  date, set on Acknowledge AND on Respond** — one property answers *that it
  was acknowledged* and *when*; boolean `read` becomes derived
  (`acknowledged_at` set). §3/§4/§6/spec 21/S8 updated.
- **2026-12-05 (questions integration + S1 GO)** — owner: **yes** — answering
  a question sets `acknowledged_at`, questions' unread trigger migrates to
  "rendering never", badge unread derives from `acknowledged_at` Inbox-wide;
  and **S1 GO** with the 5-minute wake timer re-armed to drive the feature to
  completion.
- **2026-12-05 (S2-entry spike DONE — measured)** — results in §10.1: wire
  table pinned (`s`/`type`/`status`/`q`/`before`/`after`/`start`/`limit`,
  absent-`type` = all, read-widen drops `status`); ownership = canonical
  downward `resolveVisibleSessionIDs` before scope; measured: baseline
  newest-100 = 39 ms, with trial `(updated_at DESC)` index = **0.4 ms**
  (rolled back, schema untouched) → S2 ships the index via migration;
  collation artifact proven (byte-range = 0 rows vs 237,225 under C) →
  LIKE-prefix only; questions-index verdict = **no** (frame-walk serves the
  universe; questions store stays dedupe/wake/counts authority). Ops note:
  the `:3002` instance had ballooned to 47 GB (MEM 97%) — restarted, 1.07 GB,
  memory back to 32% used; balloon needs a root-cause look.
- **2026-12-05 (PIVOT — Inbox = filter on the current session; "Include sub-sessions")** — owner: ① Inbox becomes a **filter on the open session** (not the all-sessions feed); ② the descendant inclusion is a **togglable row named "Include sub-sessions"**, **default OFF (current session only)**; ③ the `scope=all` feed is **retained for now** (route default + future surface). Mechanics accepted: two-step = `listSessionTree()` (session records only) + in-memory `descendantSessionIDs` walk, then ONE frame query with the resolved serve-set; sequence = measure first, promote to a `session_id` expression index only if numbers argue; tree read stays per-request (questions-store precedent). Wire rides `f_subsessions` (zero new parsers); route normalizes to exact-set + `scope=all` for the core. §3/§4/§6/§7/§10.1/§13 updated (seeds 24–25). **OPEN (parked):** what the sidebar Inbox badge/row CLICKS TO under the pivot (session-scoped filter entry vs the retained scope=all feed)? **ANSWERED:** the sidebar Inbox sets the exact Inbox preset (`type=end-turn,progress,question`, `subsessions=true`, all other filters reset, `q` cleared), undoable via the preset-undo toast; `scope` = whatever session is open.
- **2026-12-05 (preset rulings + Zav)** — owner: the sidebar Inbox = the exact preset above with EVERY other filter reset (a declared full-reset Transition, undoable by toast — §7/§9 updated, seed 26); resting toggle default stays OFF outside the preset; and **owner approved asking Zav** about his restart-rearming test processes (message delivered to his session).

- **2026-12-08 (Question rework — close behaviour and repostable answers)** — the
  Inbox's Question rows were reworked under the owner's rules. Landed:
  **Q1** a collapsed Summary with closed Details instead of a wall of text
  (`954bddcb`); **Q2** the "User Message" caption with the question icon
  (`5e48435b`); **rule 3** no Question disappears instantly — every close (agent
  revoke, answered in another tab, the X, the bottom Dismiss) rides the existing
  receipt window at its current duration, and the typed draft survives until the
  row is retired (`72e034b4`, window stamped in `applyQuestionEvent` by
  `d161945f`, draft clearing moved to `retireExpiredQuestionRows`); **rule 4**
  answers are never editable, so the box always remains, prefills the last answer
  from any source (default, agent or user), reads `Answer` until an answer exists
  and `Resubmit` afterwards, and a re-post is always accepted — server side
  included (`54fe00ba`); and the ask-user **summary is bot-provided and
  required** (1–160 chars, rendered verbatim, `d624c091`).
  **Clarification A:** the repost wrapper is one fixed prefix —
  `The user has updated their response to the following question:` — followed by
  the current question and the new answer, with no diff and no edited/updated
  split. **Clarification B:** the word "Updated" is used always, one consistent
  phrasing.
  Follow-on fixes on the same seam: the X no longer relabels an already-answered
  row as dismissed when its own request fails (`034357b4`, pinned by
  `spec/client/question-close-paths-spec.mjs`), and the browser estate was
  repaired around the S4 signature gate (`035c8359`, `5cf236c5`, `765f8414`).
  **Citation scope:** the owner's list numbered eight rules; rules 1, 2, 5, 6, 7
  and 8 predate this plan's scope and are not recorded anywhere in this
  repository, so this entry cites only the rules it can source. §17 does not
  restate them rather than paraphrase them from memory.

- **2026-12-09 (Slice B — the read field is named for what it is)** — the write
  contract landed as `acknowledged_at` in the S8 slice and was then renamed to
  `read_at`, with `acknowledged_at` kept alongside as a deprecated mirror so
  pre-rename readers keep working (`src/core/frames/frame-acknowledge.mjs:5-8`).
  The route is `POST /api/v1/frames/:id/read`; the questions equivalent is
  `POST /api/v1/questions/:id/read`. Nothing about the semantics changed: a
  qualifying action stamps it, rendering never does, `read` derives from it, and
  a Question answer stamps it too.
  Documentation drift this left behind has been corrected in place: this plan's
  §3 kind table, the questions-migration paragraph, spec 21's seed, and the
  sentence about which action stamps it all still said `acknowledged_at` and
  named an "Acknowledge or Respond" pair that the 2026-12-08 ruling removed.
  Historical changelog lines below are left as written; they record what the
  field was called when it landed.

## 18. Done — 2026-12-06 (wake-driven campaign complete)

All eight slices and all 26 spec seeds landed, red-first, one green
milestone per commit, pushed throughout; no deploys, `kikx2`/`:3001`
untouched.

- **S1–S5**: filter-kinds write contract; `/api/v1/frames` two-doorway feed
  (keyset cursors, counts, ownership clamp, measured index: 39ms → 0.4ms);
  surface descriptors driving the popup; vendor `preserveItems`
  (`2fd5afc`) + local source extraction; Inbox preset executor + one Undo
  toast (`9cb5bb3c`, `fd9e98a7`); live rail-tab toast e2e (`5a19c7b2`).
- **S6**: ONE Question component — `renderQuestionCard` retired (+7 dead
  helpers), guard spec forbids resurrection, 9 spec files migrated to the
  production path (`623f403a`).
- **S7**: badge seam — `count(state)`, Inbox-only, generic renderer, exact
  aria (`274f4db2`).
- **S8**: acknowledged_at write contract (questions `957bb83f`, frames
  `77ae2edf`), feed `f_read` gate + acknowledge route (`705cf46b`),
  Update card + dispatch (`a101ec46`), app wiring + spec 12 origin routing
  (`d2bd6a79`), EndTurnToolFrame emission + taxonomy incl the solo-Inbox
  reject-all fix (`668865ae`), spec 22 jump contract + live wiring
  (`1dc321e3`, `c11615ef`).
- **Estate**: unit 4041, playwright 29, proof 1 — PASS. Puppeteer 66/67
  and stagehand 23/25 — every failure is a pre-classified OWNER-FOREIGN:
  the composer send-control assertion (status-toolbar) and two Stagehand
  SDK `locator.press` drifts (account, mention). Fix-b (search-clear
  refill) closed across two repos: kikx `845a257a` + vendor
  aeor-web-components `9661ad8` (write-only preserve latch — the
  ghost-maker).
- Parked/standing (see `.pi/HANDOFF.md`): quote-while-elsewhere-selected;
  page/offset position memory (§16 future). Resolved since: counts latency
  (SQL pushdown shipped, live 145ms), Zav's records (indexed + bannered),
  stash@{0} (both dropped with evidence), toast-copy wording (owner
  delegated 2026-12-09 — **"Filters reset to the Inbox view" + Undo is
  final**, pinned by the live e2e).

Campaign mission: FULFILLED.

### 17.1 Owner redesign + Question rework (2026-12-08/09)

The 8-rule message redesign and the four-part Question rework landed after
the original campaign, red-first throughout:

- **Rules 1/2/4/5/6** — Reply textarea + Acknowledged/Respond removed; instant
  round Dismiss on end-turn/update only; `read_at` green-check state
  (`a69fbff7`); P0 per-session filter blobs + browser proof (`7d12bf6b`,
  `e07aedd3`).
- **Render split (Template Method)** — `MessageFrameElement` with
  `renderTitleBar/renderBody/renderFooter`; Dismiss lives in the host title
  bar at the far right, AgentMessage included, UserMessage excluded
  (`810cf036`, `e09c7a2c`).
- **Question Q1/Q2** — collapsed bot Summary + closed-by-arrival Details
  (`954bddcb`); caption "User Message" + question-mark icon (`5e48435b`).
- **Rule 3 (graceful close)** — no Question ever vanishes instantly: terminal
  events without a timestamp get the 60s receipt window; drafts die at
  retirement, never at the close (`72e034b4`).
- **Rule 4 (always re-postable)** — box in every state, Answer→Resubmit,
  prefilled from ANY source; server accepts re-posts and prefixes the agent
  prompt with the fixed "The user has updated their response to the
  following question:" (`72e034b4`, `54fe00ba`).
- **Bot-provided summary** — ask-user `summary` REQUIRED, 1–160 chars,
  enforced at execute(); client renders verbatim (`d624c091`).
- **Slice B** — `POST .../frames/:id/read`, field `read_at` (+ deprecated
  `acknowledged_at` mirror) (`3d316fd9`).
- **Slice C (viewing deadline)** — default Inbox feed admits unread + read
  younger than 60s; one re-armable timer per frame; never a refetch at click
  time (`27063b97`).
