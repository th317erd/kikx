# Timezone handling in Kikx — handoff to implementation
> **Status: historical** — a 2026-12-28 discussion handoff; its options were superseded by the owner decision of 2026-12-29 (recorded at the top). No code was changed. (Authority banner added 2026-12-29 for documentation-gate compliance.)

**Status:** discussion handed off by Wyatt (2026-12-28); **the decision was made by the owner on 2026-12-29 — see "Owner decision (2026-12-29)" above. No code has been changed.**
**Author of the investigation:** Worker (generic worker agent), at Miri's coordination.
**Code base audited:** `wyatt-desktop:~/Projects/kikx-workspace/kikx` at commit `a0f5acbc`.
**Audit date:** 2026-12-28 (all `file:line` references below were re-read in that working tree that day).

> Read this as a *decision input*, not a design that has been approved. Every claim marked **[verified]** was read directly out of the
> working tree or the runtime on 2026-12-28. Claims marked **[derived]** are arithmetic or reasoning over verified facts.
> Anything marked **[unverified]** must be checked before you build on it.

---

## Owner decision (2026-12-29)

**Status: current** — carries the owner decision of 2026-12-29, which supersedes the framing below where they conflict.

Wyatt, 2026-12-29, verbatim:

> 1. We are going to add a "Timezone" selector to the Kikx "System Page" (the settings page). This will be a "system-level" timezone selector. Defaults to the offset of the host system.
> 2. We are ALSO going to add a "Timezone" selector to the User's Settings Page. This is for the specific USER'S timezone. Defaults to the system timezone.

What this settles, and what it retires:

- The **two-tier selector design** is the decision. **§3 "The three options, ranked as discussed" (:133-137) is SUPERSEDED** — those three options were decision inputs, not the answer; do not implement option (a), (b) or (c) as written.
- Defaults chain: the **system** timezone defaults to the **offset of the host system**; the **per-user** timezone defaults to the **system timezone**.
- Survives unchanged: the UTC process-clock model, `normalizeTimezone` as the zone validator, the DST handling in `utcFromLocal`, and the §5 test plan (including its negative control).
- To be decided at implementation: the config keys and storage for the two selectors.

> Recorded 2026-12-29 from an answered owner question. Do not implement timezone behaviour from the older framing in this file.

## 1. The problem in one paragraph

Kikx has no notion of "the owner's timezone" anywhere in its server code. Every scheduled time and every timestamp an agent
sees is expressed in UTC, while the human operating the system lives in a fixed-offset zone that is not UTC. The result is a
class of silent, plausible-looking mistakes: a timer created "daily at 09:00" without an explicit zone fires at 09:00 **UTC**,
which is 02:00 for the owner, and nothing in the agent's context says so. The goal of this work is not "add timezone support"
in the abstract — it is to make local time *unambiguous* wherever a time is created, echoed, or displayed.

---

## 2. What exists today (verified against `a0f5acbc`)

### 2.1 Scheduling: UTC is a hard default, but the machinery is already zone-capable

- **[verified]** `src/core/scheduling/recurring-rule.mjs:27` — `export const DEFAULT_TIMEZONE = 'UTC';`
- **[verified]** `src/core/scheduling/recurring-rule.mjs:34-48` — `normalizeTimezone(value)`: `null`/`''` → `DEFAULT_TIMEZONE`;
  a non-string → `null`; any string is validated by constructing an `Intl.DateTimeFormat` (throws `RangeError` on an unknown
  zone). **An invalid zone is rejected, never guessed.** Reuse this function as the validator for any new zone setting —
  do not write a second one.
- **[verified]** `recurring-rule.mjs:173-195` — `timezoneOffsetMs` + `utcFromLocal`. `utcFromLocal` resolves the offset
  **twice** so a DST transition between the naive instant and the true one settles. The comment at `:180-188` states the
  known limitation explicitly: a wall-clock time that does not exist (spring-forward gap, e.g. 02:30 on a 02:00→03:00 day)
  resolves to the instant the arithmetic lands on, and v1 deliberately does not invent a substitute time.
- **[verified]** `recurring-rule.mjs:208` — `nextOccurrence(rule, afterMs, timezone = null)` accepts an explicit zone
  override, and recomputes the offset **per occurrence** by calling `utcFromLocal` inside the day loop (`:240`).
- **[verified]** `src/core/scheduling/recurring-timer-frame-plugin.mjs:98` — `nextOccurrence(cont.rule, base, cont.timezone || null)`
  is called at fire time, i.e. the zone is re-resolved for every occurrence rather than frozen at arm time. This is the
  property that makes a running timer DST-correct across a transition; keep it.
- **[verified]** `src/core/scheduling/recurring-timer-schedule.mjs:73,235` — the persisted continuation carries
  `timezone`, so an already-armed timer remembers what it was armed with.
- **[verified]** `src/core/scheduling/schedule-tools.mjs:125-128` — `const timezone = params.timezone || params.rule?.timezone || null;`
  then normalizes. An omitted zone therefore falls through to `DEFAULT_TIMEZONE`.
- **[verified]** `src/core/scheduling/schedule-tools.mjs:53` — the tool schema's own description says *"IANA zone, e.g.
  America/Los_Angeles. Default UTC."* — this is user-facing text that would be **wrong** if the default changes.

**Concrete consequence [derived]:** a `daily` rule at `time: '09:00'` with no `timezone` fires at 09:00 UTC. In
`America/Phoenix` (MST, −07:00, no DST) that is 02:00 local. Nothing in the tool's return value or the agent's brief
says "UTC", so the agent and the owner can both believe the timer is a 9am timer.

### 2.2 What the agent actually sees each turn: a bare UTC ISO string

- **[verified]** `src/core/plugins/agent-brief-template.mjs:263` — `let stamp = resolveBriefTimestamp(context);`
- **[verified]** `agent-brief-template.mjs:281` (approximately; the `Turn context` line) — rendered as
  `` `Turn context — from ${sender} ${stamp}:` ``
- **[verified]** `agent-brief-template.mjs:432-449` — `resolveBriefTimestamp` returns `date.toISOString()` (always UTC, always
  a `Z` suffix) and falls back to `new Date().toISOString()` when the frame carries no timestamp. It converts frame
  microseconds to milliseconds using `MICROSECOND_TIMESTAMP_THRESHOLD = 100_000_000_000_000` (`:429`).

So the brief already tells the agent the time — but only in UTC, with no zone name, no offset, and no local rendering.
This is the cheapest insertion point in the whole system: one function, one line of output, every turn.

> **Caching constraint to respect:** the comment at `agent-brief-template.mjs:276-279` notes the raw user message must stay
> first in the brief because the next turn replays it as a history turn and anything before it breaks the provider's cached
> prefix. The stamp sits *after* the message, so changing its format does not break that prefix — but do not move it.

### 2.3 There is no timezone setting anywhere in config

- **[verified]** `grep -rn -i "timezone\|timeZone" src/core/config/*.mjs` → **zero hits.** The config layer
  (`config-store.mjs`, `config-providers.mjs`, `config-paths.mjs`, `env-loader.mjs`, `env-refresh.mjs`, `index.mjs`,
  `transcribe-config.mjs`, …) has no timezone key, no default, and no schema entry.
- **[verified]** `grep -rn "process.env.TZ\b" src/ spec/` → **zero hits.** Kikx never reads the `TZ` variable itself; it relies
  entirely on the host's zoneinfo through `Intl`/`Date`.
- **Consequence for option (a):** the zone is *not* "already configurable, just unread". A persisted setting has to be
  introduced. Budget for that; do not assume a one-line change.

### 2.4 There is no clock or `local-time` tool

- **[verified]** `registerTool(` appears only at `src/core/tools/register-built-in-tools.mjs:194` (the loop that registers the
  in-repo built-ins), `src/core/transcribe/transcribe-tools.mjs:94` (`'transcribe'`), and the registry itself
  (`src/core/plugins/plugin-registry.mjs:263`).
- **[verified]** A grep for tool names `local-time` / `local_time` / `clock` / `now` across `src/` and `spec/` finds no such
  tool. Agents have no way to ask "what time is it here?".

### 2.5 The container and the desktop disagree about "local", so host-derived local time is not trustworthy

- **[verified, container]** `/etc/localtime → /usr/share/zoneinfo/Etc/UTC`; `date` prints UTC;
  `Intl.DateTimeFormat().resolvedOptions().timeZone` → `UTC`; `process.env.TZ` unset.
- **[verified, desktop]** `timedatectl`: `Time zone: America/Phoenix (MST, -0700)`, `System clock synchronized: yes`,
  `NTP service: active`, `RTC in local TZ: no`; `/etc/localtime → /usr/share/zoneinfo/America/Phoenix`;
  desktop `node -e 'Intl…timeZone'` → `America/Phoenix`.

**This is the trap in the whole design:** any solution that derives "local" from the process host will give an agent in the
container `UTC` and the same agent on the desktop `America/Phoenix`. Whatever you build must take the zone from an explicit
configuration value (validated by `normalizeTimezone`), and must **print the zone name and offset next to the time** so a
wrong configuration is visible rather than silent.

### 2.6 The client already has an unfed `timeZone` seam

- **[verified]** `src/client/components/frame-labels.mjs:105-106,116,130-131,137` — both the full and short timestamp
  formatters accept `options.timeZone` and cache one `Intl.DateTimeFormat` per `` `${locale}\u0000${timeZone}` ``.
- **[verified]** `src/client/components/chat-view-model.mjs:151` — same optional `timeZone` spread.
- **[verified]** `grep -rn "timeZone:" src/client` returns **only** those three definition sites. **No caller passes a zone.**
  Frame labels therefore render in the *browser's* zone by default.

So the seam exists and is unfed. If the decision is "the UI should show the owner's zone", the client work may be as small
as supplying this option from the same config value — **[unverified]** I did not trace the full prop path from user state
to `frameTimestamp`, so confirm that before estimating.

---

## 3. The three options, ranked as discussed

**SUPERSEDED (2026-12-29):** the owner chose a two-tier selector design — see "Owner decision (2026-12-29)" above. The options below are retained as decision inputs only.

Wyatt asked for these three to be laid out; he has **not** picked one. Ranking below is the investigator's
recommendation, not a decision.

### Option (a) — Config-sourced zone + a local-time line in the agent brief

Introduce one persisted, validated zone setting and have the per-turn brief print the time in that zone **alongside** the
existing UTC ISO, with the zone name and offset.

- **Touches:** new setting in `src/core/config/` (storage + default + docs); `agent-brief-template.mjs:263` and
  `resolveBriefTimestamp` (`:432`) for rendering; optionally the client via `options.timeZone` (§2.6);
  `schedule-tools.mjs:53` description text.
- **Effort:** medium. The setting is genuinely new (§2.3). Rendering itself is small; the spec surface is not.
- **Risk:** low at runtime (a pure formatting addition), but it changes the brief text on **every turn of every agent**,
  and it forces you to answer "whose zone?" — global server setting vs per-agent vs per-session. There is no existing
  per-agent storage for such a value, so per-agent turns this into a schema question.
- **Why it ranks first:** it creates the single validated source of truth the other two options need, and it puts the
  unambiguous form (`2026-12-28 16:44 MST (-0700)`) in front of the agent without requiring the agent to do anything.

### Option (b) — Mandatory echo of local time

Require that whenever an agent states or acts on a time, it echoes the local time **and** the zone/offset — either as an
instruction in the brief or as a mechanical line the brief injects.

- **Touches:** brief text / agent instructions, plus a spec asserting the line is present if made mechanical.
- **Effort:** low if it is the mechanical brief line (which overlaps almost entirely with (a) — (a) *is* the echo);
  low-to-medium if it is instruction-only.
- **Risk:** instruction-only depends on model compliance and can produce a *confidently wrong* echo, which is worse than
  silence. As a standalone option it does not fix scheduling correctness at all — it only makes errors visible.
- **Best read:** treat (b) as the presentation half of (a), not as a competing design. If you want (b) without (a), you
  first have to decide where the trustworthy local time comes from anyway.

### Option (c) — A `local-time` tool

Register a built-in tool that returns the configured zone, the local ISO time, the offset, and the DST state, computed via
`Intl` with `normalizeTimezone` validation.

- **Touches:** a new tool class following `transcribe-tools.mjs:94`'s registration pattern; a spec.
- **Effort:** medium. Straightforward code, but a new tool is a permanent addition to the tool budget every agent carries —
  see `docs/plans/small-window-tool-budget.md`.
- **Risk:** adoption. A tool nobody calls changes nothing; the agent has to *remember* to ask. It also does not make the
  brief's existing bare-UTC stamp any less misleading.
- **Best read:** a good *supplement* for on-demand precision (e.g. "what is 14:00 Phoenix in UTC?"), poor as the primary fix.

### Recommendation (for the implementers to overrule)

Land (a) as the foundation — one validated config value, surfaced in the brief with zone name **and** offset — and fold the
mandatory-echo requirement (b) into that same brief line rather than treating it separately. Hold (c) until there is a
concrete need for on-demand conversion. Do **not** change `DEFAULT_TIMEZONE` from `'UTC'` as part of this work without
deciding §4.1 below; UTC-as-default is defensible *once the zone is visible next to every time*, and changing it silently
re-interprets every zone-less recurring rule that already exists.

---

## 4. Open questions the implementers must answer (not answerable from the code)

1. **Scope of the setting.** One server-wide zone; one zone per agent; or one per session? The code has no home for
   per-agent or per-session timezone today. Global is the smallest step and probably right for a single-owner fleet.
2. **Does the *default* for zone-less recurring rules change?** If `DEFAULT_TIMEZONE` becomes the configured zone, every
   `daily`/`weekly` rule that omitted a zone changes meaning — including already-armed ones whose stored continuation
   carries `timezone: 'UTC'` (they would keep firing in UTC, §2.1). Decide explicitly, and say so in the release note.
3. **Existing armed timers.** They store their zone (`recurring-timer-schedule.mjs:73,235`), so they will not silently move —
   confirm that with a test before relying on it.
4. **Should the UI adopt the configured zone?** The seam exists (§2.6) but is unfed; browser-local may be preferable for
   humans in other zones. Decide rather than defaulting by accident.
5. **Whose responsibility is "the owner's zone"?** `America/Phoenix` was observed on the desktop (§2.5). Is that the fleet's
   canonical zone, or one participant's zone among several?

---

## 5. Test plan (so a change can be proven, not assumed)

- **Validator:** `normalizeTimezone` still rejects an unknown zone (`null`) and accepts `America/Phoenix` — extend the
  existing spec rather than adding a parallel one.
- **DST correctness:** assert a `daily` rule across a spring-forward and a fall-back transition in a *DST-observing* zone
  (e.g. `America/Los_Angeles`) keeps the same wall-clock time; assert the documented gap behavior at `recurring-rule.mjs:180-188`
  is unchanged. Note `America/Phoenix` cannot exercise DST — it has none — so use a DST zone for this test.
- **Brief rendering:** the `Turn context` line contains the UTC ISO, the local time, the zone name **and** the offset, and
  still begins with the raw message.
- **Negative control (required):** revert the change under test and confirm the new assertion *fails*. A test that passes
  with and without the change is not evidence.
- **Unit/µs trap:** keep feeding millisecond values into rule math — `schedule-tools.mjs:120-124` documents that a microsecond
  "now" arms the year 57,000. Any new code path that touches timestamps must respect the same threshold.
- **Locate the specs yourself** (do not trust a remembered path): `ls spec/core/scheduling/` and
  `ls spec/core/plugins/*brief*`; run with `node --test spec/core/scheduling/*-spec.mjs`.
- **[unverified]** I did not audit every scheduling spec for hard-coded UTC arithmetic that a default change would break.
  `spec/core/scheduling/recurring-timer-spec.mjs:15,63` compares against the `DEFAULT_TIMEZONE` constant itself, so that
  assertion survives a constant change — but other fixtures may not. Grep before you assume.

---

## 6. Non-goals / things not asked for

- No schema change is required for options (a) or (b) at global scope. Per-agent zone (open question 4.1) would require one.
- Nothing here authorizes changing `DEFAULT_TIMEZONE`, editing `src/core/scheduling/*`, or touching the running server.
  This document is a design input.
- No commits were made and nothing was pushed in the course of producing this document.

---

## Appendix — evidence trail

Read directly on 2026-12-28 against `wyatt-desktop:~/Projects/kikx-workspace/kikx` @ `a0f5acbc`:

| Fact | Evidence |
|---|---|
| `DEFAULT_TIMEZONE = 'UTC'` at `recurring-rule.mjs:27`; `normalizeTimezone` semantics `:34-48` | `2C7E7CDE603A3CB4`, `1855E5CB71CEBB77` |
| `utcFromLocal` double-resolution + documented DST gap behavior `:180-195` | `1855E5CB71CEBB77` |
| `nextOccurrence` per-occurrence recompute `:208-250`; fire-time call `recurring-timer-frame-plugin.mjs:98` | `1855E5CB71CEBB77`, `4335892FF4608787` |
| `resolveBriefTimestamp` bare `toISOString()` `:432-449`; call site `:263` | `1855E5CB71CEBB77` |
| Zero timezone keys in `src/core/config/*.mjs`; zero `process.env.TZ` reads | `2C7E7CDE603A3CB4`, `6E1A8B5ADE337908` |
| No clock / `local-time` tool; `registerTool` sites | `4335892FF4608787` |
| Client `options.timeZone` seam defined but never supplied | `4B60DF1C5C4E30E2` |
| Container `Etc/UTC`, `Intl` → `UTC`, `TZ` unset | `5B174D99040C8479` |
| Desktop `America/Phoenix (MST, -0700)`, NTP synced, desktop `Intl` → `America/Phoenix` | `D917DFE59D7C6FBF` |

**Note on repository state:** the checkout I audited is at `a0f5acbc`. An earlier line of work in this fleet referenced a
merge head `9ee44235`; if that is ahead of `a0f5acbc`, re-verify the line numbers above against the branch you actually
build on before treating them as exact. The *structure* described here (UTC default, zone-capable `Intl` math, bare-UTC
brief stamp, no config key, no clock tool) is what matters, and each item is a small grep away from re-confirmation.
