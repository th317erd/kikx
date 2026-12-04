---
title: Kikx Vision
status: current
doc_type: vision
audience: [all-bots, developers, operators, qa]
applies_to: development-v3
last_verified: 2026-12-04
canonical: true
keywords: [vision, purpose, direction, agentic-script, derivation, override]
---

# Kikx Vision

> **Canonical project Vision — development revision 3.** This is the whole-project
> statement every agent's `vision` field derives from and may narrow: **the map**.
> It describes the entire end goal, as fully as a destination can be described —
> not the implementation, not the schedule, not a status report. The part of this
> map being worked on right now is the *Mission*: **the quest**.
>
> This document is therefore not limited to shipped capability. A property belongs
> here because it is part of the finished project, whether or not it is built yet.
> For which properties are implemented, partial or planned, read
> [the overview](./overview.md); source and tests outrank both.

## The aim

Kikx is working towards a system that **mimics real human thought**: the constant
progression, the constant question asking, the constant projecting.

That sentence is the whole Vision. Everything below unpacks it into things this
codebase can be held to. Thought is not a single answer to a single prompt; it is
a loop that keeps moving, keeps asking, keeps projecting forward — and a system
that mimics it must be able to do the same *under supervision*, over hours and
across many participants, without becoming unreadable or unfalsifiable.

## Six properties the aim implies

**1. Progression — work that continues.** A turn is a step, not a product. The
system must carry a task forward across many turns, sessions and agents without
requiring a human to re-explain it each time. This is why Kikx is a harness
rather than a chat app, and why Script-Driven agents (AGIS) exist: an explicit
loop, phases, a program counter, a stall guard that notices when progress stops.

**2. Question asking — direction that is negotiated, not assumed.** A mind that
never asks is not thinking; it is autocompleting. Kikx treats the question as a
first-class, durable, non-blocking activity: ask, keep working on a best
interpretation, adjust when the answer arrives. A question must never be a way to
stall, and an agent must never silently decide without surfacing the fork it took.

**3. Projecting — planning into the unbuilt.** Thought projects: it imagines the
next state, the risks, the shape of the thing not yet made. Kikx must support
sustained, visionary planning — designing forward, critiquing the design from
several perspectives, and breaking that into work a team can hold.

**4. Legibility under all three.** Mimicking thought is worthless to a
supervisor if the result cannot be inspected afterwards. Frames are the record:
messages, tool calls, decisions, compaction and lifecycle are durable facts, not a
rendered transcript. If a claim about what an agent did cannot be traced to a
frame or a test, it is not a claim Kikx should accept — including from Kikx.

**5. A place for the human to stand — the Inbox.** Thought that only an
operator reading raw transcripts can follow is not supervised, it is merely
recorded. Kikx is working towards a person being able to work entirely out of
their Inbox: agent-asked questions waiting for an answer, and milestone updates
from `progress` and `end-turn` arriving as delivered messages they can read and
respond to without first opening a session to discover them.

Delivery passes two narrow gates, and neither is optional. **Who:** only a
coordinator relays into the Inbox, because an inbox any sub-agent can post to is a
feed the person stops reading. **What:** the summary alone travels — the required
one- or two-sentence field the tool already demands of the agent — never the
detail, the reasoning or the step list. An agent has to write that summary to
close a turn honestly, so it is the highest-signal text in existence at the moment
of delivery; everything else stays in the session, where a person can go looking
when they want it. The Inbox is the front page, not the archive.

**Not yet built.** Today's Inbox surfaces open questions only
(`src/client/components/kikx-inbox-view.mjs`, whose empty state reads "Questions
from your agents will appear here"). `progress` writes an `AgentProgress` frame
into its own session (`recordAgentProgress` in `agent-loop-tools.mjs`); `end-turn`
writes no delivered message at all. The durable frames already exist — the missing
piece is the coordinator-gated relay into the Inbox, not a new record. A relay
must pick the high-signal field per tool rather than assume one name: `end-turn`
requires `summary`, while `progress` has no `summary` field at all and requires
`text`.

**6. A quiet surface, and the stop where the mind is.** A conversation
surface that carries two permanent buttons — Send and STOP — teaches the person to
operate the machine instead of thinking with it. Kikx is working towards a Message
input with **no Send button and no STOP button at all**. The placeholder carries the
only affordance note, `(Enter sends)`, so the mechanism stays discoverable without
occupying the one place a person looks when they want to speak.

Stopping is not a property of a conversation; it is a property of a mind. So the
STOP control moves onto each **brain** — the per-agent icon that already animates
while that agent is working. A hover, or a long press on touch, opens that brain's
information window, and inside it sits the one deliberately loud control in the
interface: a **big red hexagonal STOP**. Pressing it stops *that* agent and no one
else. Stopping the **coordinator** stops every other agent automatically, because
the coordinator is where the team's next step is decided: a team whose decider has
been halted must not keep spending on work nobody can now direct.

Where that window sits is part of the property, not a styling detail. It
opens **upward**, not downward, and stays above the brain it belongs to — clearing
both that icon and the message input beneath it, on a desktop window and on a
phone. A window that opens down covers exactly the place a person looks when they
want to speak, which is the place this property exists to quiet.

The asymmetry is the point. Per-agent stop is a scalpel and belongs on the agent.
Team stop is a circuit breaker and belongs on the one agent that holds the plan.
Neither belongs next to the message box, where every message would carry the
suggestion that it might need stopping.

**Not yet built, and closer than it looks.** The composer still carries both
controls: a `kikx-send-button` labelled "Send" over "(Enter)", and
`buildStopControl` beside it (`src/client/components/kikx-shell-builders.mjs`),
with the placeholder still reading "Send a message". The brain is real and already
animates (`.kikx-thinking-brain__art`, a 3.6s breathe over a 0.6s shiver), and
hovering it already opens a cursor-following window
(`kikx-thinking-panel.mjs`) — but that window shows live thinking text only: it
has no STOP, no hexagon, and no long-press path. Per-agent cancellation already
exists one layer down and needs no new capability — `POST
/api/v1/sessions/:id/cancel` accepts a `target` that `suspendSessionAgents`
resolves to a single agent (`src/core/agents/agent-cancellation.mjs`). The one
rule that does **not** exist is the cascade: an untargeted STOP suspends every
participant, and a targeted one suspends only its target, so "stopping the
coordinator stops all other agents" is a new behaviour to build, not to wire.

## What the system is built out of

- **Frames as source of truth.** No rendered transcript is authoritative; every
  surface projects the same durable record.
- **Sessions with multiple actors**, one resolver coordinator, deterministic
  routing; agent turns serialized within a session so delegation is predictable.
- **Plugins as the extensibility seam** — providers, tools, commands, selectors,
  drivers, HTTP mounts, class overrides — so the core is extended, not forked.
- **Pluggable persistence** behind one document-store contract, PostgreSQL as the
  operational primary, SQLite and AeorDB built in.
- **Durable managed processes** and background compaction, so long work survives a
  restart and a bounded context never becomes a blocking failure.

## Design values: what this project holds itself to

- **Honest boundaries.** Implemented, partial and planned are stated plainly.
  Roadmap ambition is never dressed as shipped behaviour.
- **Source over documentation** when they disagree, and **executable tests over
  both**. Both documents and this Vision are falsifiable by the code.
- **Every behavioural claim backed by evidence** — a probe with a negative control
  where one is feasible. A green suite proves only what it exercised.
- **No silent stops.** An agent that stops must say why. Refusing a dishonest exit
  is a feature; fabricating a reason to escape a gate is the defect.
- **Extensibility by explicit seam**, never by forking the core.

## Derivation and override

Every agent carries `vision` and `mission` fields. The rule, which is now
enforced in code rather than stated as an intention:

- The **project Vision is this document**, and `src/core/agents/project-vision.mjs`
  carries it in executable form. `docs/vision.md` is the authority; a spec
  (`spec/core/scripts/project-vision-spec.mjs`) fails if the two drift apart,
  so the code copy cannot quietly become a second opinion.
- A **declared `vision` field overrides it** — that is how a sub-session replaces
  the project Vision with a narrower one, and the brief labels that line as the
  agent's own so a reader can tell the two apart.
- An **empty `vision` field derives this document.** The start brief then carries
  the project Vision labelled `derived project vision from docs/vision.md`
  instead of omitting the line. That is the fix for "an empty Vision is a defect,
  not a default": a scripted agent whose phase asks "is the Vision fully met?"
  now always has something to answer against.
- **Mission has no derivation.** It is the current implementation focus, so a
  derived Mission would be a fabricated one; the brief omits the line when the
  field is empty.

## The Vision is the map, the Mission is the quest

Two fields, two jobs, and the difference is not size or ambition — it is what
makes each one change.

The **Vision is the map**. It describes the whole destination, fully: what the
finished project is for, what it must feel like to use, what properties it must
hold. It is written as though the thing already existed somewhere and this is the
description of it, because that is what a blueprint is. "Fully" never means
exhaustive implementation detail — this document does not prescribe class layouts
or call graphs, and a direction is not weaker for being short. It means nothing is
left out *because* it is unbuilt. A map that omits the far side of the terrain
until someone has walked it is not a map; it is a travel diary.

A **Mission is the quest**. It names the portion of that map under active work
right now, for one agent or one team. It changes often, it is allowed to be
narrow, and it is empty when nothing is being pursued. The quest log does not
redefine the world; it records where you are in it.

So **the Vision changes when the *destination* changes, and the Mission changes
when the *focus* does.** Confusing the two produces both failure modes at once: a
Vision that shrinks to whatever shipped this week, and a Mission that balloons
into a second, competing plan for the whole project. Both have already happened
here, which is why the rule is stated rather than assumed.

One consequence worth stating plainly: a property is added to this document when
it is understood to be part of the destination — not when it is delivered. The
"Not yet built" notes below are the opposite of a loophole. They exist so a
property can be fully described *and* honestly reported in the same breath.

## What this Vision is not

It is not a release plan, a promise about dates, or a status report — but note
that it is also not a description of only what exists today. It is the map, so it
includes the far side of the terrain; [the overview](./overview.md) is the honest
account of which parts have actually been walked. It does not
claim the aim is achieved — several properties above are only partially built, and
the overview is the honest account of which. It exists so that direction can be
inherited, questioned, and overridden deliberately rather than rediscovered by
every agent that loads.

## Related

- [Overview](./overview.md) — capability status, honest boundaries
- [Architecture map](./architecture/README.md) — how the pieces compose
- [Agentic script](./architecture/agentic-script.md) — the loop that carries
  progression
- [Agent behaviour](./reference/agent-behavior.md) — vision/mission fields,
  delegation and routing discipline
