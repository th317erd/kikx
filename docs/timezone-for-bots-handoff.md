---
title: Timezone for bots — implementation handoff
status: ready-for-implementation
doc_type: handoff
audience: [developers, maintainers]
applies_to: development-v3
created: 2026-12-28
owner_handoff: 2026-12-28 (Wyatt: "hand this discussion off to the implementation team")
design_record: docs/plans/timezone-for-bots.md
---

# Timezone for bots — implementation handoff
> **Status: current** — the implementation handoff from 2026-12-28; implementation has not started. (Authority banner added 2026-12-29 for documentation-gate compliance.)

This document is the brief for whoever implements timezone support in Kikx. The
design reasoning lives in `docs/plans/timezone-for-bots.md`; this file is the
buildable version: what to build, how to know it works, and what is deliberately
left open.

## Owner decision (2026-12-29)

**Status: current — supersedes §2 (The decision) below where they conflict; the rest of this handoff remains the buildable brief.**

Wyatt, 2026-12-29, verbatim:

> 1. We are going to add a "Timezone" selector to the Kikx "System Page" (the settings page). This will be a "system-level" timezone selector. Defaults to the offset of the host system.
> 2. We are ALSO going to add a "Timezone" selector to the User's Settings Page. This is for the specific USER'S timezone. Defaults to the system timezone.

Effect on this handoff:

- **§2 "The decision" (:34-47) is SUPERSEDED in the parts that conflict.** The single-zone, property-of-the-speaker model is replaced by the two-tier selector design above.
- Implementation is confirmed as intended — this file keeps its `status: ready-for-implementation` framing.
- **To be reconciled at implementation:** the `/core/user/timezone` key in §3 is likely the **user** selector; a new configuration key is needed for the **system** selector; defaults chain **system -> host offset** and **user -> system timezone**.
- Unchanged and still binding: process clocks stay UTC; the scheduling gate in §5 requires an explicit zone; nothing guesses silently when the zone is unknown.

## 1. The failure this fixes

A bot was asked to set an alarm for a given wall-clock time. It assumed **UTC**.
The alarm fired at the wrong hour.

The bot did not fail at ringing the alarm. It failed at **accepting** the
request: "9am" was stored without the caller or the tool knowing *which* 9am was
meant. The defining property of the defect is that **the ambiguity was invisible
at write time** and only became an incident at fire time. Any fix that adds a
guess — even a good guess — preserves that property.

Kikx currently has no notion of a user's timezone anywhere. Process clocks are
UTC and should stay UTC.

## 2. The decision

**SUPERSEDED IN PART (2026-12-29):** a two-tier selector design replaces the single-zone model below — see "Owner decision (2026-12-29)" above. The conflict is the number of zones, not the UTC clock rule.

**A timezone is a property of the speaker, not of the runner.**

- Process clocks stay **UTC**. Bots do not get a "local time" derived from their
  host and presented as the user's.
- A **user's** zone is stored data, resolved per request, and **passed
  explicitly** into anything that schedules.
- Nothing derives a wall-clock time from nothing. If the zone is unknown, the
  system says so and asks.

Owner-agreed in the 2026-12-26 exchange. Owner's stated preference was that the
**scheduling tool itself must require an explicit zone**, so a bot cannot guess
by accident.

## 3. Deliverable 1 — store the preference

Use the existing properties store (`docs/plans/properties-store.md`). No new
table.

| item | value |
| --- | --- |
| key | `/core/user/timezone` |
| scope | `account` (scope_id = account id) |
| value | `{"value": "America/Phoenix"}` |

Rules:

- **IANA zone name only.** Reject offsets (`-07:00`, `UTC-7`). An offset is
  correct today and wrong after a DST transition; `America/Phoenix` survives
  the year. Store the name, compute the offset at use.
- **Absence is a state, not a default.** A missing property must resolve to
  `unset` and surface as `unset`. Do **not** fall back to UTC in the store or in
  the resolver — a silent default is the original bug.
- Validation belongs in the core property registry (sensitivity `internal` or
  `public` as the registry decides), not in each caller.

## 4. Deliverable 2 — preamble context

Every bot's system preamble carries the resolved zone **and its provenance**:

```
Zone: America/Phoenix (source: account preference)
Zone: America/Phoenix (source: host default — not confirmed by the user)
Zone: unset (ask the user; do not assume)
```

Two hard rules:

1. **Context, never the record.** A prompt cannot bind a tool call. The preamble
   exists so the model writes the right argument; the tool still enforces it.
2. **Zone name, never an offset** — same reason as §3.

## 5. Deliverable 3 — the scheduling gate

Every tool that creates a scheduled thing must require **one of**:

- `zone: "<IANA name>"` — an explicit choice, **or**
- `assumeUTC: true` — an explicit acknowledgement that UTC is intended.

Refuse otherwise, with a distinct error code (suggested:
`timezone_ambiguous`) whose message says how to fix it. **Refusing an ambiguous
schedule at creation costs one message. Discovering it at fire time is an
incident.**

When a schedule is created:

- persist the zone **name** and its provenance with the schedule;
- **echo both back in the confirmation** the user sees:
  `alarm set for 9:00 America/Phoenix (account preference)` or
  `… (server default — change it with /timezone)`.

Disclosure costs one line. Silence is what made the original defect invisible.

## 6. Host default (owner's zero-config request)

Accepted, with two constraints:

1. Derive the **IANA name** from the host — the `/etc/localtime` symlink target,
   or `TZ` — never the numeric offset.
2. **Mark it as a default** in storage and in the confirmation. A default that
   is indistinguishable from a choice is the same bug wearing a different hat.

**Caveat for the implementing team:** Kikx already runs on more than one host —
the owner's laptop, atlas, and the fleet instance. "The system Kikx is running
on" has several answers that need not agree. Treat the host default as a
single-user starting point, not an authority.

## 7. Acceptance tests

The first one is the incident, encoded:

1. **No zone, no `assumeUTC`** → refused with `timezone_ambiguous`; **no
   schedule row created**. (This is the regression test for 2026-12-26.)
2. **Explicit zone** → stored as given; confirmation echoes the name and
   `source: account`.
3. **Host default present, caller passes nothing** → still refused. The resolver
   may *offer* a candidate; the gate must not accept it silently.
4. **DST survival** → a schedule created with `America/Denver` in January fires
   at the same **local** time in July (offset must be computed at fire time).
5. **Offset input** (`-07:00`) → rejected, message points at zone names.
6. **Unset account** → preamble reports `unset`; the bot asks rather than
   assumes; no schedule is created in the meantime.
7. **Provenance round-trip** → a schedule created from a host default reports
   `source: host-default` when read back, not `source: account`.

## 8. Out of scope

- Per-schedule zone overrides that differ from the account zone (nice later).
- Localised confirmation strings.
- Migrating any existing schedules — audit first; there should be none carrying
  a wall-clock time without a zone, but that assumption is worth checking before
  anyone relies on it.

## 9. Open questions for the team

1. **Where does the gate live** — one shared scheduling core, or a helper each
   tool calls? A helper is easier to enforce centrally; per-tool invites drift.
2. **Does a host default require one-time user confirmation** to become an
   account preference? Leaning yes: it converts a guess into a choice with a
   single prompt.
3. **Multi-host**: when several Kikx instances run with different host zones,
   which one supplies a default? Simplest honest answer: none does, unless the
   account preference is unset *and* exactly one host serves that user.
4. **Should `assumeUTC` ever be offered by a bot spontaneously?** If yes, it will
   be used, and the incident returns wearing a badge. Recommend: only when the
   user's own words said UTC.

## 10. References

- `docs/plans/timezone-for-bots.md` — design record and rejected alternatives
  (commit `456fbce1`).
- Owner report and voice discussion, 2026-12-26: alarm set for a wall-clock time,
  fired at the wrong hour because UTC was assumed.
- Properties store design: `docs/plans/properties-store.md` (§1 schema, §6
  migration precedent for a `/core/user/...` key).
