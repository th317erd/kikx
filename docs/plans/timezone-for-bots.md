---
title: Timezone for bots — resolving the speaker's zone, not the runner's
status: proposal
doc_type: plan
audience: [developers, maintainers, operators]
applies_to: development-v3
last_verified: 2026-12-28
---

# Timezone for bots
> **Status: historical** — a 2026-12-28 design proposal kept for discussion; not current implementation guidance. (Authority banner added 2026-12-29 for documentation-gate compliance.)

## Why

Owner, 2026-12-26 (voice note): "we asked a bot to alarm us at a certain time,
and it assumed that we were requesting in UTC time... in Kikx there is no time
zone at all. The bots have no idea what time zone they're running in."

The bot did not fail at ringing the alarm. It failed at **accepting** an
ambiguous request: "9am" was stored without anyone — caller or tool — knowing
which 9am was meant. The wrongness was invisible at write time and only became
an incident at fire time.

## Decision (owner-agreed 2026-12-26)

**A timezone is a property of the speaker, not of the runner.**

Process clocks stay **UTC** and stay boring. Nothing derives a bot's "local
time" from its host and presents that as the user's time. Two people in two
zones must both be served correctly by the same fleet.

Owner's stated preference in that exchange: keep the **scheduling tool gating
on an explicit zone** (his "I like number three"), accept a **host-derived
default** only to keep setup at zero config, and put the zone in the **system
preamble** as context.

## The three surfaces

### 1. Store — the preference

- Key: `/core/user/timezone`, scope `(account, uid)`, value `{"value": "America/Phoenix"}`.
- Uses the existing properties store (`docs/plans/properties-store.md`); no new table.
- Value is an **IANA zone name**, never an offset. `-07:00` is correct today and
  wrong in April; `America/Phoenix` survives the year.
- **Absence is a real state.** A missing property must surface as
  `timezone: unset`, never as a silent UTC default. Silent defaulting is the
  original defect.

### 2. Preamble — the context

Every bot's system preamble carries the resolved zone **and its provenance**:

```
Zone: America/Phoenix (source: account preference)
Zone: America/Phoenix (source: host default — not confirmed by the user)
Zone: unset (ask; do not assume)
```

Rationale: the model needs the zone to *write* the right argument. The preamble
is a hint, never the record — a prompt cannot bind a tool call. It must carry
the name, not an offset.

### 3. Scheduler — the gate

Any tool that creates a scheduled thing requires one of:

- an explicit zone argument (IANA name), or
- `assumeUTC: true`, which records "this was chosen, not guessed".

Refuse otherwise. An ambiguous schedule refused at creation costs one message;
discovered at fire time it is an incident.

**The confirmation must echo the zone and its provenance**, e.g. "alarm set for
9:00 America/Phoenix (account preference)" or "(server default — change it with
…)". Disclosure costs one line; silence is what made the defect invisible.

## Host default (owner's zero-config idea), with two constraints

1. Derive the **IANA name** from the host (`/etc/localtime` symlink or `TZ`),
   not the offset, so it survives DST.
2. Mark it as a **default** in storage and in the confirmation. A default that
   is indistinguishable from a choice is the bug wearing a different hat.

**Caveat the owner should weigh:** Kikx already runs on more than one host — the
laptop, atlas, and the fleet instance. "The system Kikx is running on" has
several answers that need not agree, so a host default is a starting point for
a single-user install, not an authority.

## Explicitly rejected

- **A bot-settable "my timezone".** Bakes one user's assumption into a shared
  process and makes bots non-deterministic across hosts.
- **Storing or reasoning in offsets.** Only zone names, with offsets computed at
  use.
- **Silent UTC.** Never a fallback; always a visible `unset`.
- **Implicit conversion inside a prompt.** The tool decides, and it decides by
  refusing.

## Status

Agreed in principle 2026-12-26. Nothing implemented. Next step is the gate in
§3 (scheduling tools) plus the store key in §1, which is the smallest change
that would have prevented the incident.
