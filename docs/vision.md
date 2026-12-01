---
title: Kikx Vision
status: current
doc_type: vision
audience: [all-bots, developers, operators, qa]
applies_to: development-v3
last_verified: 2026-12-01
canonical: true
keywords: [vision, purpose, direction, agentic-script, derivation, override]
---

# Kikx Vision

> **Canonical project Vision — development revision 3.** This is the whole-project
> statement every agent's `vision` field derives from and may narrow. It states
> direction and purpose, not shipped capability. For what is implemented, partial
> or planned, read [the overview](./overview.md); source and tests outrank both.

## The aim

Kikx is working towards a system that **mimics real human thought**: the constant
progression, the constant question asking, the constant projecting.

That sentence is the whole Vision. Everything below unpacks it into things this
codebase can be held to. Thought is not a single answer to a single prompt; it is
a loop that keeps moving, keeps asking, keeps projecting forward — and a system
that mimics it must be able to do the same *under supervision*, over hours and
across many participants, without becoming unreadable or unfalsifiable.

## Four properties the aim implies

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

## What this Vision is not

It is not a release plan, a feature list, or a promise about dates. It does not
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
