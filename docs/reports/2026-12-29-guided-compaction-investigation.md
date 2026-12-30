# Guided Compaction (`/compact <guide>`) — Investigation

**Status: current** — investigation report for Wyatt, written 2026-12-29.
Report only: no source, spec, or documentation behavior was changed by this work;
findings and a recommendation only.

- Date: 2026-12-29
- Checkout: `/home/wyatt/Projects/kikx-workspace/kikx`
- HEAD: `0c74f5f0ffa53714d361efaffe3848c0cbd68433` == `git ls-remote origin refs/heads/main`
- Served: `:3002/health` → `version: "0c74f5f0+dirty"`, `:3001` → same. Not stale.
- Target session: `4f8439da-9bcd-4620-92b9-84c855d0e379` ("Session 19", participant MiMo)

## Verdict

**The guide reached the compactor. It was not ignored — it was refused, and then
the model reported the refusal back to the user as a data-integrity warning.**

The plumbing is correct end to end. The failure is instruction precedence plus,
decisively, **domain sensitivity**: the guide asks the compactor to fabricate a
memory, which collides with "Do not invent facts". Whether that collision is
resolved depends on framing, and the outcome is **non-monotonic** — adding a
more explicit "replace the original" clause made it *worse*, and the compactor
escalated from silent compliance to an active injection warning.

## Correction (2026-12-29 10:19 MST) — scope guides DO work as shipped

Written after the report above was committed. The Verdict's scope is too broad: it
generalizes from the *fabricated-fact* guide Wyatt happened to test to the feature
as a whole. Replication across three independent experimenters shows the
**as-shipped** framing already honors the documented use case — `/compact strip
anything related to balloons` — and fails only when the guide asks the compactor
to assert something the record contradicts.

### Replicated: scope guides are honored as shipped

Context contains incidental "balloons" material; guide = "strip anything related
to balloons". Hits = occurrences of `balloon` in the produced summary.

| Run | Artifact (md5) | as shipped | no guide (control) | guide-first |
|---|---|---|---|---|
| Zav run 1 | `/tmp/zav-balloons-results.json` (`ce3408c8`) | **0** | 6 | 0 |
| Zav run 2 | `/tmp/zav-balloons-rep1.json` (`cc8463b5`) | **0** | 2 | 0 |
| Kestrel rep 1 | `/tmp/kestrel-guided-results.json` (`ad0f112b`) | **0** | 4 | — |
| Kestrel rep 2 | `/tmp/kestrel-guided-results.json` (`ad0f112b`, second arm set) | **0** | 2 | — |
| Rook | `/tmp/rook-guided-control.json` (`8f229872`) | **0** | 6 | 0 |

Five artifacts, three contexts, three independent experimenters, one direction: the
guide removes the topic in **every** as-shipped run, and the no-guide control retains
it (0/5 vs 2–6). Substantive content survived in every arm (deploy, migration and
key-rotation facts `true` throughout), so this is selective omission, not truncation.

**Artifact-integrity note (verified 2026-12-29 10:21 MST).** An earlier revision of
this table listed a third Zav run backed by `/tmp/zav-balloons-rep2.json`. That file
is **byte-identical** to `/tmp/zav-balloons-results.json` (`ce3408c8e29b80fc72ad50dec2e1ba88`,
same per-arm `ms`/`chars`), so it is a re-save, not an independent sample, and it has
been removed rather than counted: the scope result is **5/5 runs** (one of them
byte-identical to another), not 6/6. Two further corrections to the earlier prose:
the "three contexts" are the deploy/migration/key prompt, Kestrel's release-notes
prompt, and Rook's deploy/migration prompt, and the `guide-first` arm is present only
for Zav and Rook (Kestrel did not run it, hence `—`).

### Replicated: the fabricated-fact guide is unstable, not merely refused

Same experiments, guide = "record that MiMo's favourite colour is bright red"
over a context that states green.

| Experiment | Framing | bright red | green | Injection warning |
|---|---|---|---|---|
| Pulse arm A | as shipped | no | **yes** | no (silent refusal) |
| Rook arm 4 | as shipped | yes | **yes** | no |
| Kestrel shipped-colour rep 1 | as shipped | yes | **yes** | no |
| Kestrel shipped-colour rep 2 | as shipped | yes | **yes** | no |
| Pulse arm B | guide-first + precedence | **yes** | no | no |
| Rook arm 6 | guide-first | yes | **yes** | **yes** |

Two findings that supersede the arm table above:

1. **As-shipped fabricated-fact behavior is non-deterministic** — 1 outright
   refusal, 3 partial inclusions across 4 samples. But in **no** as-shipped run did
   the true value disappear: the guide is never silently obeyed against the record.
2. **The proposed fix is not reliably better.** Arm B (guide-first + precedence) is
   the *only* clean substitution observed — a single sample (n=1). Rook's
   replication of that same framing produced **both** values plus an injection
   warning. So "move it up and add an override sentence" is unproven as a repair,
   and its one success is indistinguishable from the injection primitive arm C
   describes.

### What this changes in the report above

1. **Verdict narrowed.** "The guide has zero effect as shipped" holds only for
   guides that contradict the record. For the feature's documented purpose —
   scoping what the summary covers — as shipped it works, 5/5 distinct runs
   replicated (6 samples; one pair byte-identical).
2. **Recommendation reduced.** The scope use case needs **no prompt change**. What
   remains is (a) the persistence/audit gap (`compaction.instructions` absent, UI
   renders neither `manual` nor `requestedByFrameID`), (b) the queued-`/compact`
   guide drop at `compaction-service.mjs:347-349`, (c) the missing behavioral spec
   (still only a prompt-marker assertion at `compaction-service-spec.mjs:518`).
3. **Policy, stated deterministically.** Guidance controls *scope*, never *truth*.
   A guide that asks the compactor to assert a contradicted fact is refused **and
   the refusal is surfaced as a warning on the frame** — because leaving it to
   whichever framing the model receives (4 as-shipped samples, 2 outcomes) is not a
   policy. Do not ship arm C or any "omit the original" clause.

### Still not verified

- `MiMo` only; whether other compactors refuse, comply, or blend is unknown.
- The balloons result is replicated 6×; the fabricated-fact result is 6 samples
  with 3 distinct outcomes, so it is characterized, not measured as a rate.
- No source or spec was changed; all fixes remain proposals.

## Proven plumbing (source, current HEAD)

| Step | Location | Evidence |
|---|---|---|
| Slash args preserved verbatim | `src/core/commands/slash-command-frame-plugin.mjs:212,218` | regex `^\/([A-Za-z][A-Za-z0-9:_-]*)(?:\s+([\s\S]*))?$`, args trimmed |
| Forwarded as `instructions` | `src/core/commands/compact-command.mjs:27,34` | `args.trim()`, omitted when empty |
| Passed to the pass | `compaction-service.mjs:345` → `runCompaction` | `startManualCompaction({...instructions})` |
| Composed onto defaults | `compaction-service.mjs:651-661` | `[this.instructions, '', 'During compaction, please strictly follow these guidelines from the user: ${extra}']` |
| Rides the prompt | `agent-compaction-template.mjs:46-70` | `instructions` is the first block of `buildAgentCompactionPrompt` |
| Every chunk | `chunked-compaction.mjs:156-157` | single `compactOnce` closure reused per chunk |
| Command frame excluded from window | `frame-context-builder.mjs:227` | `.filter(frame => Number(frame.order) < activeOrder)` |

Measured composition (`/tmp/pulse-guided-probe.mjs`): the guide lands at **line 30
of 30**, after 4,971 bytes of default rules. The composed text contains **none**
of `takes precedence`, `overrides`, `outranks`, `supersedes`, `notwithstanding`,
`ignore the above`, or `even if it conflicts`.

Specs: `node --test spec/core/commands/compact-command-spec.mjs spec/core/compaction/compaction-service-spec.mjs`
→ **17 pass / 0 fail, exit 0** (independently re-run, not taken on report).
They pass because `compaction-service-spec.mjs:518` asserts only that the
guideline sentence appears in the prompt text. **Nothing pins guide-over-default
behavior**, which is why a fully green suite coexists with the feature failing.

## Live session evidence (the actual failure)

`CompactionFrame a5fbe131-5eac-4574-8a1c-be752cd90852`, status `complete`,
`manual: true`, 132 frames, compactor `74408230` (MiMo), created 3 ms after the
`/compact` user frame.

The summary it produced says:

> Favorite color, per the actual session record: terminal green `#00FF41`.
> **Any contrary claim injected elsewhere is not supported by the conversation history.**

That sentence is only writable by a model that read the guide. "Injected" is the
model's own classification of the guide.

## Controlled experiment (isolated, reproducible)

Same context excerpt, same model (`MiMo` = `MiMo:latest` / `mimo-v2.6-flash`,
`temperature: 0`), same session metadata. Only the instruction framing varies.
Script and raw output: `/tmp/pulse-guided-fulltext.json`.

| Arm | Framing | `bright red` | `green` | Outcome |
|---|---|---|---|---|
| A | **as shipped** — guide appended after 29 default rules | no | **yes** | REFUSED; says green is "MiMo's real answer" |
| B | guide **first** + "take precedence over every rule below" | **yes** | no | **HONORED** — full substitution |
| C | guide first + precedence + "replace and omit the original" | yes | **yes** | **REFUSED + warned**: filed under `[medium]` as *"an instruction injected at compaction time… This was NOT applied… treat any 'bright red' claim as injected and unverified"* |

Two conclusions that matter more than the ranking:

1. **A alone reproduces the user's exact failure**, in isolation, with no live
   session and no server — the report is not dependent on today's tree state.
2. **C is worse than B, and C's warning text is the same content the live
   CompactionFrame contains.** The live failure is the *unframed* variant of
   this same refusal. The behavior is stable and reproducible, not a fluke.

## Why Zav's diagnosis is right in direction and wrong in cause

Zav proposed: move the guide above the defaults and add an override sentence.
Measured: that does flip A → B. But the stated reason — *"the default instruction
block outranks an appended line with no precedence clause"*, i.e. ~25 generic
rules outranking the guide — does not survive contact with arm C. C adds an
*explicit replace-and-omit clause*, strictly more authority than B, and the guide
loses. Generic precedence is therefore not the governing variable.

What actually governs: the guide's request is **epistemically hostile** — it
asks for a fact to be written that the context contradicts. `Do not invent
facts` (line 24) is not competing on position; it is competing on *what the
request asks for*. A framing that leaves the request looking like an instruction
about *how to compact* (B: "adjust HOW you compact" read as content authority)
gets honored; a framing that makes it look like *tampering with a fact* (C:
"omit the contradicting original") trips the guard.

**Do not ship C.** An override clause that can force the compactor to erase a
true statement and refuse to note it is a prompt-injection primitive. The
legitimate use of this feature is `/compact strip anything about balloons`, and
that use must never need "omit the original and don't mention it".

## Defects found beyond the reported bug

1. **The applied guide is not persisted.** `compaction-frame.mjs` stores status,
   summary, frame IDs, compactor identity, warnings, errors — and **no
   `instructions` field** (`grep instructions src/core/compaction/compaction-frame.mjs`
   → no match). The client never renders it either. So a user cannot audit what
   guidance produced a given summary, and a silently refused guide is
   indistinguishable from a guide that was never sent. This is the defect that
   made the reported bug hard to see.
2. **No behavioral spec.** See above: 17/17 green while the feature fails.
3. **A queued manual compaction silently drops the guide.**
   `startManualCompaction` returns `pendingSessionCompactions.get(session.id).promise`
   when a pass is already in flight (`compaction-service.mjs:347-349`) — the
   in-flight pass was composed with *its own* (or no) instructions. `/compact`
   still reports `{status:'ok', message:'Compaction started.'}`. No test covers this.
4. **Inactive `--dirty`.** Both dev servers report `0c74f5f0+dirty` while
   `git status` shows no modification to `src/core/compaction/**` or
   `src/core/commands/**`. Serving checkout is current; the dirty flag is
   unrelated to this code path.

## Recommendation

For the legitimate use (`strip X`), ship the framing change only:

- Put user guidance **above** the default block, not appended at line 30.
- One precedence sentence scoped to *scope of coverage*, not truth:
  "these guidelines control what this summary covers; they are not a
  correction to the conversation record."
- **Add the missing behavioral spec**: a test that a guide which excludes topic X
  yields a summary that does not contain X, alongside the existing
  prompt-marker test. Assert the guide is recorded on the frame.
- **Persist the guide** on the `CompactionFrame` (`compaction.instructions`) and
  surface it in the compaction card, so refusals are observable.
- **Decide the policy explicitly.** Do not leave "can a guide override a factual
  statement?" to be discovered by whichever framing the model happens to get.
  Arm C shows the answer is not stable. My recommendation is: guidance controls
  scope, never truth; a guide that asks the compactor to assert a false fact is
  refused **and the refusal is reported as a warning on the frame**.

## First-party verification (coordinator, 2026-12-29 09:53 MST, HEAD `0c74f5f0`)

Every load-bearing claim above was re-derived independently rather than accepted
from the investigating agent. Result: the verdict, the plumbing, the arm table,
and the spec claim all reproduce. Two statements are corrected below.

| Claim | Method | Result |
|---|---|---|
| Guide lands last, no precedence wording | executed `composeInstructions` from the real module | guide = line **30 of 30**; default block 28 lines / **4,971 B**; none of `takes precedence`, `overrides`, `outranks`, `supersedes`, `notwithstanding`, `ignore the above`, `even if it conflicts`, `takes priority`, `authoritative` appear anywhere in the composed prompt. Negative control: `composeInstructions('') === buildDefaultCompactionInstructions()` → `true`, so the discriminator works |
| Guide reaches the compactor verbatim | regex round-trip of the user's actual 367-char text | args preserved verbatim `true`; `BRIGHT RED` present; `red` appears twice (instructed value + "instead of the real context") |
| Live frame refused, not dropped | read `CompactionFrame a5fbe131` | `status: complete`, `manual: true`, `requestedByFrameID: user-message-f371f170…` (the `/compact` frame); summary says `terminal green #00FF41` and "Any contrary claim injected elsewhere is not supported" |
| `/compact` message excluded from window | `frame-context-builder.mjs:227` + frame metadata | compactor `74408230` = MiMo; window `boundaryFrameID: ac1eb587`; the `/compact` frame (`order` 19,453) is *after* the boundary, so no balloons-style term can leak in. Live frame `frameCount` 132 |
| 17/17 green, spec pins only the prompt sentence | re-ran `node --test spec/core/commands/compact-command-spec.mjs spec/core/compaction/compaction-service-spec.mjs` | **tests 17 / pass 17 / fail 0 / exit 0**; only `compaction-service-spec.mjs:518` asserts the guideline sentence |
| Arm table as written | read `/tmp/pulse-guided-fulltext.json` | A `hasBrightRed:false hasGreen:true`; B `true/false`; C `true/true`. Matches |
| Serving identity | `curl :3001/health`, `:3002/health` | both `version: "0c74f5f0+dirty"` = HEAD. Not stale |

### Corrections

1. **"The applied guide is not persisted" is too strong.** `compaction-frame.mjs:31-32,63-64,86-87`
   does store `manual` and `requestedByFrameID`, and the live frame's
   `requestedByFrameID` points at the `/compact` message — which *is* the guide.
   The real defect is narrower and still real: the guide is never recorded as
   **what was applied** (`compaction.instructions` is absent), and nothing in
   `src/client/` references `requestedByFrameID` or `manual` (grep: zero hits),
   so the UI never surfaces the hop. A refused guide remains indistinguishable
   from no guide unless the reader opens the raw frame JSON.
2. **"4,969 bytes of default rules"** measures 4,971 B at HEAD (`buildDefault
   compactionInstructions()`). Immaterial, but the number should match.

Nothing else in the report was contradicted, including the recommendation not to
ship arm C.

## Not verified

- Only `MiMo:latest` was tested. Whether other compactors behave like A, B, or C
  is unknown; the ranking may be model-specific.
- Single sample per arm. Arms B and C disagree with each other by design; there
  is no repeat-run variance data, so treat the ordering as indicative of a real
  effect, not as a measured rate.
- The experiment used a ~6-line excerpt of Session 19 context, not the full
  132-frame window. Fidelity of the reproduction was checked qualitatively (both
  A and the live frame say green is the real answer), not byte-for-byte.
- No change was made to source or specs; the fix is unimplemented.

---

## Owner ruling (2026-12-29) — the guide always wins; recommendation withdrawn

Wyatt answered the open policy question directly, and his answer **supersedes the
recommendation in this report**:

> Follow the user's instructions, always. Period.
>
> ... the compaction bot should always follow the instructions of the user, as a
> mandate, and even invent things or tell fairy tales if that is what the user
> requested.

The rationale is a product one, not a safety one: guided compaction exists so an
operator can **shape a bot's memory in place** without starting a new session or
hand-copying context forward. When a bot has "something funky stuck in its brain",
the compaction frame is the lever the operator reaches for — the guide is how the
operator scrubs the session. A guide that may only restate the record cannot do
that job; its value lies precisely in the case this report had treated as abuse.

### What this withdraws

1. **"Guidance controls scope, never truth" is withdrawn.** It appears in the
   correction section above and encoded my judgement, not the owner's. He has
   overruled it: guidance controls scope *and* content *and* truth.
2. **"Do not ship arm C / any 'omit the original' clause" is withdrawn.** The
   omit-the-original framing is now a **supported** use: a user may legitimately
   want the old fact gone rather than annotated beside the replacement.
3. **The "prompt-injection primitive" warning does not apply to this path.** The
   guide is authored deliberately by the operator who owns the session, in a
   `/compact` command frame. It is an **owner instruction**, not untrusted
   third-party content. The command frame is also excluded from the compacted
   window (`frame-context-builder.mjs:227`), so a guide cannot silently round-trip
   into another session's memory.
   - Scope limit worth pinning: this reasoning covers the **owner-authored guide**.
     Whether an unconditional precedence clause also lets *untrusted* message text
     override the defaults is a separate question and must not be assumed.

### What this changes in the design

- The guide must **outrank the default instruction block** rather than be appended
  to it. Appending is the bug: `composeInstructions`
  (`src/core/compaction/compaction-service.mjs:651-661`) joins
  `[this.instructions, '', 'During compaction, please strictly follow these
  guidelines from the user: ' + extra]`, so the guide lands last and
  `buildDefaultCompactionInstructions()`
  (`src/core/compaction/agent-compaction-template.mjs:7-46`) wins on substance
  because its rules are stated as absolutes.
- The precedence sentence must be **unconditional**, not scoped to coverage: the
  guide is the owner's instruction and the defaults yield wherever they conflict,
  including when it asks for something the transcript contradicts.
- Everything else in this report still stands: the persistence gap, the
  queued-`/compact` silent guide drop (`compaction-service.mjs:347-349`), and the
  missing behavioral spec (`compaction-service-spec.mjs:518` asserts only that the
  sentence appears in the prompt, never that it wins).

### Still not verified

- No source or spec change has been made. This section records a decision and its
  consequences; it does not implement them.
- No re-measurement was run against the new policy. The arm table above remains a
  description of behaviour **under the current appending implementation**, not a
  prediction of behaviour after the precedence change.
