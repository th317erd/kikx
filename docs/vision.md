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

## The destination in one view

Before the properties, the whole thing, so that a reader who stops here still has
the map.

**Kikx is where a person thinks with a team of minds instead of operating a chat
box.** A person states what they want to be true. One or more agents take that
statement, carry it forward across hours and sessions, ask when the direction is
genuinely forked rather than guessing, and bring back a legible record of what
they did and why. The person's attention is spent on judgement — direction,
approval, the fork in the road — and never on re-explaining, re-prompting,
re-reading transcripts, or supervising machinery.

The finished system has these parts, and a reader should be able to name all of
them without opening a source file:

- **A record that cannot lie.** Every message, tool call, decision, compaction and
  lifecycle change is a durable frame. The UI is a projection of the record, never
  the record itself, so nothing about the work depends on a browser having been
  open or a transcript having been rendered.
- **A team with a decider.** A session holds multiple humans and agents; one agent
  is the coordinator, and the coordinator is where the next step is decided.
  Delegation flows down a session tree with real authority, and a team's spending
  stops when its decider stops.
- **Work that survives.** Durable background processes, background context
  compaction, and recovery after restart, so a thought that takes six hours is not
  a thought that must be restarted at hour five.
- **A seam, not a fork.** The way the system grows is by plugin: providers, tools,
  commands, routers, renderers, drivers, class overrides. Nobody extends Kikx by
  copying it.
- **A quiet surface.** The interface asks for words and shows the state of the
  minds, and does not fill the place a person speaks with buttons, toggles, or
  controls that suggest the conversation itself may need stopping.
- **One place to stand.** The Inbox: questions waiting for judgement and
  milestones delivered as the summary alone, so the front page stays signal.

A note on how to read the seven properties that follow. They are properties of the
**thinking**, not an inventory of screens. The parts listed above are what those
properties require the system to be made of. Both are the map; neither is a plan.

## Seven properties the aim implies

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

**The surface is quiet, and the compromise that used to qualify that is gone.**
The message input carries no Send button and no STOP button at all — the input
row is a textarea, the history button, and nothing beside the words. The
placeholder reads `(Enter sends)`, and that note is the whole affordance.

This paragraph used to describe a split: a send control hidden above a mobile
breakpoint and painted only on touch, because a phone has no Enter key. That
split was an implementer's assumption standing in for a ruling, and its premise
turned out to be false. A phone's soft keyboard return key emits the same
`keydown` with `key: 'Enter'` that a physical keyboard does, and the composer
handles that event rather than the button. The button was never load-bearing on
touch, so the exception was removed rather than argued for. What replaces it is
`enterkeyhint="send"` on the textarea — the native hint that labels a soft
keyboard's return key — so a phone can both send and see that it can. Both halves
are measured in a real browser at a phone viewport
(`spec/ui/playwright/composer-quiet-surface-playwright.mjs`), not argued from the
specification: the assertion is that pressing Enter on an emulated phone actually
produces a message POST.

The brain STOP exists now. Hovering a brain opens its window, and inside that
window sits the hexagon (`kikx-thinking-panel.mjs`, `.kikx-thinking-tip__stop`):
a red six-sided control that stops the one mind whose brain it is. The window
stays transparent to the pointer so it cannot swallow clicks on the thread, and
the hexagon re-enables pointer events on itself — the scoping that makes a
control floating in an inert overlay actually pressable. A short grace period
keeps the window open when the pointer leaves the brain, because without it the
gap between icon and window closes the window before the pointer can cross to the
button.

The blast radius is the property, so it is enforced in one place.
`suspendSessionAgents` (`src/core/agents/agent-cancellation.mjs`) refuses a
target it cannot resolve rather than falling through to the session-wide form: a
mistyped name used to suspend **every** agent, which is the wrong answer to "stop
that one". A stop aimed at the coordinator now suspends the rest of the session
with it. Both are pinned by `spec/core/agents/agent-cancellation-spec.mjs`.

STOP is no longer beside it. The composer's hold-to-stop control and its style
rules are gone, so the message surface carries no stop of any kind — the last thing
between the surface and the property. What replaced it is the hexagon above,
proven where it matters: in a real browser, a click on that control issues a
cancel request naming the one agent whose brain it belongs to
(`spec/ui/playwright/brain-stop-playwright.mjs`), and the same hover without a
click issues none. The blast radius is therefore tested as a shape and as a
request, not merely asserted in source.

The other half of the asymmetry is now measured through the interface, not
argued from source: `spec/ui/playwright/coordinator-stop-cascade-playwright.mjs`
drives a real browser, clicks the coordinator's hexagon, and asserts what the
server answered and what the transcript recorded — 200, `cascaded: true`, and
every participant suspended. It carries its own controls, because the assertion
is worthless without them: in the same fixture a specialist's hexagon must
suspend exactly one agent, so a route that always halted everybody cannot pass;
and an unresolvable target must fail closed with a 404 having suspended nobody.
Green 2/2 on `0bc5278b`, and red under a mutation that forces the cascade off —
so the test is load-bearing, not decorative.

That is still not the production claim. The fixture starts its own server
against a scripted session and no agent in it ever runs a real provider turn, so
what is proven is the shape, the request and the server's cascade response. A
team going quiet mid-flight against a deployed instance remains unobserved.

**7. A working memory that stays small enough to think in.** Evidence beats
intuition here, and the evidence is blunt: a full context hurts. Studies of
long-context models find recall degrading as input grows even on simple tasks,
worsened by distractors and by material placed mid-context; of the models
claiming 32K, only four handled it well; and an analysis of 66K data rows found
each model's real effective window falls far short of its advertised one. A
1M-token model is better, not immune — 78.3% on MRCR v2 at 1M tokens is strong
and still not perfect recall. So the destination is not "use the whole window".
It is a mind that thinks from a deliberately small, curated, high-signal memory:
compacting well before the window is full, summarising rather than hoarding, and
keeping the full record so that whatever was shed can be found again. The working
target is roughly a third of the window rather than nine tenths, and the correct
response to that number is to tune it against real tasks, not to assume it. A
mind that forgets at the right moment is the goal; a mind that forgets at an
arbitrary moment is just lossy.

**Partly built, and the hard half is the untested half.** The compaction
machinery exists and is real: a trigger ratio, a hard limit, a background
compaction that never blocks a turn, a summary frame that becomes the new
start-of-memory, and the frames before it retained so nothing is destroyed. What
the research changes is the number and the posture — the trigger now sits at 30%
of the window rather than 70%, which is a tuned starting point, not a solution.
There is still no measurement that a compacted memory preserves the facts its
task still needs, and no cooldown against re-compacting immediately. That second
gap has now been measured rather than assumed: with the trigger at 30%, a
session whose only remaining memory is its own summary stays quiet at every
window size from 32,768 tokens upward, and re-compacts only when its window is
small enough (under about 16.4k) that a maximum-size summary is a quarter of it.
So the re-compaction risk is a narrow small-window case, not a consequence of
lowering the threshold — and the default window sits on the safe side of it.
Whether a compacted memory keeps what the task needs is still unmeasured, and
that is the difference between forgetting well and forgetting.

## Who this is for, and what their day looks like

A Vision that cannot describe its user's ordinary day is a diagram, not a
destination. The person Kikx is built for is not a machine operator and not a
prompt engineer. They are someone with more work in their head than hands, who
wants thinking done and does not want to become the scheduler of it.

The finished experience, described as a day rather than as a feature list:

They **open the Inbox and not a chat window.** What is waiting is the two things
that actually need a human: questions whose answer changes what happens next, and
milestones saying a piece of work is done. Unread sessions are not the front page;
a session is where you go *when you want the detail*, not where you go to find out
whether anything happened.

They **answer, and answering is enough.** The answer reaches the agent that asked,
mid-flight, and work continues. There is no "and now resume", no re-priming, no
"as I mentioned earlier". The act of answering is the whole interaction.

They **give direction instead of instructions.** They can state a goal once at the
level they actually think in — "I want this campaign finished by Friday", "make
this not embarrassing to show a customer" — and get back a decomposition into work
with visible owners, rather than a single agent's attempt at everything.

They **look at the team, not the transcript, to see state.** Who is working, on
what, how long, whether anything is stuck, and which mind is currently deciding.
The brain is the unit of attention: an icon per mind that shows it is thinking and
can be stopped where it is.

They **trust the record without reading it.** If they ask "why did it do that?",
the answer exists — a frame, a test, a probe — and can be produced. Trust comes
from the record being genuinely unfalsifiable-by-omission, not from the agent
sounding confident.

They **can be away.** Leave for a day, come back, and the work is where it should
be: continued, paused with a reason, or waiting on them by name. Nothing requires
that they were watching.

And they **are never asked to trust a claim.** Every statement the system makes
about its own work is something the person could check, in the same breath and
from the same surface. An interface that asks for belief is a downgrade, however
capable the thing behind it.

## The team is part of the destination

Multi-agent work is not an implementation detail of Kikx. A single very good agent
answering one prompt at a time is precisely the thing this project exists to get
past, so the team is on the map.

In the finished system:

- **Work is decomposed deliberately.** "Here is the goal, here is the plan, here
  are the owners" is a normal shape for a response — not a single agent doing
  everything because delegating is awkward.
- **A coordinator decides, and that is a real role.** It holds the plan, routes
  the work, and is the only one that speaks into the Inbox. Its halting is
  meaningful rather than decorative: the team's spending follows the decider.
- **Specialists exist side by side.** A researcher, a builder, a reviewer, a
  tester working the same problem at once, each with its own character, its own
  context, and its own record — not one agent pretending to be four.
- **Coordination is legible.** A person can see the shape of a team without
  reading every message: who owns what, which branch of work is blocked, and which
  decision is actually pending.
- **Disagreement is allowed.** Two minds may examine the same question from
  different premises and say so. Convergence is a result of the work, not a
  constraint imposed at the start.

The honest boundary today is stated, not hidden: the authority model supports
deep trees, while agent-facing delegated creation is deliberately limited, and
plugin actors are not yet first-class routable participants. The map contains the
whole team; the overview reports how much of it is walkable.

## What "finished" looks like

A Vision is only a map if it can be compared against the terrain. These are not
release criteria and they are not scheduled; they are the conditions under which a
person could fairly say the destination has been reached. Each is stated so it
could be checked, because a condition that cannot be checked is a slogan.

1. **A person can run a real, multi-hour piece of work entirely from the Inbox** —
   answering questions, reading milestones, watching the team — without opening a
   session, and without ever needing to know which agent did which part unless
   they ask.
2. **The message surface carries no Send and no STOP**, and every stop in the
   interface lives on a mind: per-agent scalpel, coordinator circuit breaker.
3. **Any claim the system makes about its own work can be traced to a frame or a
   test and checked by the person**, including the claim that something is done.
4. **A team of distinct agents works one problem concurrently and the result is
   legible** — decomposition, ownership, and pending decisions visible without
   reading transcripts.
5. **Work survives interruption.** Restart the server, close the browser, leave
   for a day: nothing is lost, nothing silently stops, and anything that did stop
   says why.
6. **Direction is given once at the level a person thinks in** and arrives as a
   plan with owners, rather than decaying into repeated instruction.
7. **Extension does not fork.** New capability arrives as a plugin, and the core
   stays one thing.
8. **Working memory stays small, and forgetting is deliberate.** A long session
   compacts well before its window fills, and what it sheds is shed on purpose.
   The check names which memory answers, because otherwise it passes while the
   mind is ignorant: after a compaction, an agent must still *know* what it knew
   before — and that answer may not be produced by reading the raw frames, since
   those are retained by design and would prove nothing about the summary. The
   raw record answering is the fallback, not the goal, and it is a different
   claim from the summary answering. Two things are therefore true and must stay
   distinct: **nothing is destroyed** (the frames before a boundary stay in
   storage, re-readable and re-compactable) and **nothing needed is lost from
   the small memory the mind actually works in**. The first is built and pinned;
   the second is unmeasured.

None of these is met today in full. Stating them is the point: the Mission can
then be chosen *against* the map rather than against whatever is nearest to hand.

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
