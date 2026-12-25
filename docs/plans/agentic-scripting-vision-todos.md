---
title: Agentic scripting — structured todo-list scripts (Vision campaign)
status: active
doc_type: plan
audience: [developers, maintainers, operators]
applies_to: development-v3
last_verified: 2026-12-21
keywords: [agentic-scripting, todos, coordinator, vision, structured-processing]
---

# Agentic scripting — structured todo-list scripts (Vision campaign)

Owner Vision, 2026-12-21. Two messages: the first set the direction (script
generated as a todo list, forced step-by-step following, coordinator leaning
in); the second added seven explicit requirements. This document is the campaign
record: current state, design, phases, and open rulings.

## 1. Owner requirements (R1–R7)

From the Vision message:

- Move to **structured processing for agents**; the todo system is the lever.
- Update the agentic scripting system to **generate a structured script AS A
  TODO LIST**, and **FORCE bots to follow their todo lists — step by step**.
- Lean more heavily on the **coordinator bot** to keep other bots on their
  tasks; coordinator internal prompting much more verbose on management and
  coordination duties and less hands-on work. The coordinator may compile and
  manage subordinate todo lists at a high level (it knows what every bot is
  doing). Possibly approaching "coordinator runs almost no tools" — **not yet:
  do NOT disallow coordinator tools**. Update the default coordinator agentic
  script with management steps ("Verify your team is in place, or create the
  team you need and invite them…").
- The seven numbered points (verbatim intent, 2026-12-21):

1. **IF** a bot has an Agentic Script configured, the Kikx system **forces** it
   to follow its todo list.
2. Dynamic internal prompts declare current work items: *"You are currently
   working on TODO Item: {description}. Please stay focused on this. If you
   have concerns, or need assistance, please discuss them with the
   coordinator"*.
3. Bots may still manage their own todo lists, but the **coordinator is
   involved**: todo-complete items are frames that enter context, so the
   coordinator automatically gets updates from subordinates; its custom
   coordinator prompting tells it to **verify the work and push back** when it
   is incomplete, undone, or untested.
4. **Questions and Updates ALL go through the Coordinator bot first.** The
   coordinator (plural, at high session levels) manages the user's Inbox (its
   owned portion): auto-answering questions it can handle on the user's behalf,
   and summarizing progress messages into one message/view for the user.
5. The coordinator creates teams, invites teams, creates bots, invites bots,
   tracks progress, ensures proper completion — **all part of its agentic
   script**.
6. **All bots get default agentic scripts by default**: coordinator gets a
   coordinator script; non-coordinators (workers) get a default worker script.
   Scripts can be modified at any time by the bot itself or the coordinator. A
   script can be set to **null** to fully clear it: the forced tie to the todo
   list is severed — the bot can still use a todo list but is no longer driven,
   prompted, or forced by it. A bot without an Agentic Script is "just a bot".
7. The question tool's `summary` argument is misunderstood: bots supply a
   truncated COPY of the full text instead of a summary of the question.
   **Rename it to `summaryOfQuestionItself`** and make the tool definition
   spell out that it MUST be OF THE QUESTION ITSELF — not surrounding context,
   details, or a truncation of the original message.

## 2. Current state (stock-take, 2026-12-21, main `f6af9065`)

**Agentic scripting** (`src/core/scripts/`, `src/core/plugins/script-step-tool.mjs`)
- Source → compiled IR v1 (`script-compiler.mjs`, `script-ir.mjs`,
  `script-compile-on-set.mjs`). Phases with prose, branch arms (free-text
  `when`), three events (`endTurn`, `todoListEmpty`, `userResponded`).
- Cursor `behaviorScriptPC { phase, lap }`; `next-step` advances/gotos.
- Library templates: coordinator-default (auto-applied to coordinators without
  a script), coordinator-loop, coordinator-v6, design, engineer, qa. Workers
  are scriptless by default.
- Brief A injects script text + cursor + active phase prose; Brief B shows a
  one-line todo summary (top-level only). End-turn gate refuses non-permitted
  exits and silence; silent scripted (and open-todo scriptless) agents are
  re-woken. Stall guard counts completed todos at every depth.
- **Gap:** phases and the todo list are disconnected — no phase↔todo binding,
  `next-step` optional, nothing forces work on the focused item, no todo
  events, no script generation from a plan.

**Todos** (`src/core/agents/agent-todo-store.mjs`, `src/core/tools/todo-tools.mjs`)
- Per-agent JSON tree, arbitrary depth, focus `{path[], targetID, itemID, childID}`;
  items carry `id, title, notes, status, createdAt, updatedAt, completedAt,
  children` — no structured definition-of-done/proof/owner fields.
- Todo tools are **self-only** (no target-agent parameter, no coordinator
  authority). `todo-focus-index` stamps frames with `focus_todo_id` and adds
  `todo-frames`.

**Coordinator**
- Prompting: `COORDINATOR_PREAMBLE_LINES` (Brief A, only when ≥3 parties),
  `COORDINATOR_DELEGATION_NUDGE_LINES` (Brief B) — currently mild;
  coordinator-default script prose is team-aware but nothing forbids direct
  work.
- Plumbing exists: `coordinator-scope.mjs` (authority down the tree),
  `mutation-authority.mjs` (self or coordinator over descendants),
  `end-turn-notification.mjs` (posts a validation notice to the nearest
  coordinator on end-turn with a summary), question-answer tool is
  coordinator-only.
- No read/write access to subordinate todo lists; no todo-complete notice to
  the coordinator; questions/updates still land in the user's Inbox directly.

## 3. Design

### 3.1 Scripted vs unscripted (R1, R6)

**Owner ruling follow-up (2026-12-21): scripts are AGENT-BASED, not
session-based — default configuration is assigned at agent create/edit time
(option 2), never at session invite.**

- `AgentManager.createAgent()` is the single choke point (the `agent-create`
  tool and `POST /api/v1/agents` both go through it). When `behaviorScript` is
  OMITTED at create, the manager applies the default script (`worker-default`
  for a new agent), compiles its IR, initializes the PC, and records
  provenance. Explicit `null`/`''` means a deliberately scriptless agent
  (option 6: "just a bot") and is never auto-re-defaulted.
- **Provenance on the agent record** — `behaviorScriptOrigin`:
  `'default-worker' | 'default-coordinator' | 'custom' | 'none'`. Explicit sets
  by the bot itself, its coordinator, `agent-update`, PATCH, or `script-set`
  become `'custom'`; clearing becomes `'none'`. This lets a pristine default
  be upgraded safely without ever overwriting an authored or cleared script.
- **Coordinator is AGENT-level** (see §3.1.2 — Coordinator Checkbox): the
  default script follows the agent's role at create/edit time —
  coordinator => `coordinator-default`, worker => `worker-default`. There is no
  session-time worker->coordinator script upgrade: `applyCoordinatorDefaultScript`
  (designation/session-create/promotion) is retired with the session-level
  coordinator pointer. Toggling the checkbox in the editor proposes the matching
  template only while the text is still an untouched default
  (`behaviorScriptOrigin` = default-* and text equals the template); a custom or
  cleared script is never overwritten.
- **One door for script setting:** `agent-create` currently sends
  `behaviorScript: ''` when omitted (losing omitted-vs-cleared), and
  `POST /api/v1/agents` bypasses `resolveScriptIRForSet`. P1 makes the tool
  omit the key when undefined and routes create-time scripts through the same
  compile/validate door as `script-set` and PATCH.
- Scripts remain editable at any time: each bot may set its own script
  (template, authored source, or null); a coordinator may set descendants'
  scripts (mutation authority unchanged). Legacy behavior for a cleared script:
  no todo forcing, no focus prompting, no todo gates.

### 3.1.1 Agentic Script UI — Select Box + Textarea (owner ruling 2026-12-21)

- The agent Create/Edit dialog gets an **Agentic Script** section: a **Select
  Box above a Textarea**. The **Textarea is the source of truth** (saved as the
  agent's `behaviorScript`; server compiles/validates it). The Select Box ONLY
  copies the chosen source into the Textarea — nothing more.
- Options are **built-ins injected from code** (always present, even on a
  brand-new instance with zero agents), then **copy-from-agent entries**
  aggregated from existing agents' scripts:

  ```
  Kikx Built-in: Coordinator      (coordinator-default)
  Kikx Built-in: Worker           (worker-default)
  Copy from Agent: <name1>        (that agent's current behaviorScript text)
  Copy from Agent: <name2>
  ...
  ```

- Copy-from-agent is a **snapshot copy, not a link**: the saved agent stores
  the textarea text; the source agent is untouched and later changes to it do
  not propagate. Only agents with a non-empty `behaviorScript` are listed, in
  name order; the agent being edited is excluded from its own list.
- Selection display derives from the text: exact match to a built-in or an
  agent's current script shows that option; an edited text shows Custom /
  "(edited)" — the text always wins. Explicit None/empty = "just a bot".
- **No new AgenticScripts table** (owner ruling 2026-12-21): built-ins live in
  code and copy-from-agent aggregates from agents. A persisted template store
  can be added later if named user-curated templates are wanted.
- Surface: `GET /api/v1/agent-scripts` returns built-ins + copy-from-agent
  entries for the Select Box (no such route exists today).
- The properties store (`src/core/properties/`) is NOT used for templates: it
  is a settings/secret store (global+account over HTTP; session/plugin 403),
  with no session inheritance and no bot-facing property tools.

### 3.1.2 Agent-level coordinator role — Coordinator Checkbox (owner ruling 2026-12-21)

- `isCoordinator` moves from SESSION level (`session.coordinatorAgentID` /
  `agent.id === coordinatorAgentID`) to AGENT level: the agent record carries a
  boolean coordinator flag, edited by a **Coordinator Checkbox** in the Agent
  Create/Edit dialog (and `agent-create` / `agent-update` / POST / PATCH).
  A coordinator is a coordinator everywhere it participates — consistent with
  characters being static, reusable, agent-scoped.
- **Keep the "coordinator score" system alongside the checkbox** (owner
  ruling 2026-12-21, revised): the score/crown system's job is to *select a
  coordinator when the session does not have one*. It stays in place:
  `leadership_score` (CORE_TAG_DEFINITIONS "Agent roles", priority integer
  0-10, crown agentAction "Crown as master agent"), `crownedAt`/`crownedClock`,
  master-agent ranking (`agent-list-model.mjs` rankByTag, client "Masters"
  filter/crown button), `/api/v1/agents/masters`, `/agents/:id/crown|uncrown`,
  and `resolveDefaultAgent`'s master selection. `compaction_score` and
  `ocr_score` also stay.
  - **Two mechanisms, two jobs:**
    - `isCoordinator` (Coordinator Checkbox, agent-level): explicit role
      identity — this character IS a coordinator; coordinator script, prompts,
      authority, badge.
    - `leadership_score` + crown/master: preference ranking the user controls
      (score + crown) so Kikx can PICK a coordinator when none is present.
  - **Coordinator resolution algorithm (owner ruling 2026-12-21):**
    per session `agents.filter(isCoordinator).sort(agentRank).first`, where
    `agentRank` is the score/crown ranking (`leadership_score` priority,
    crown/master order), **tie-breaker: earliest agent creation time**. If the
    session has no coordinator-flagged participant, walk up to the parent
    session, repeat the same algorithm, and continue upward until the closest
    coordinator is found; if none anywhere => none (user-owned root). The
    resolved agent is the session's **primary coordinator** — it routes
    messages and is in charge of the session (route-or-answer, notifications,
    steering/halt targeting). There is no arbitrary `participantAgentIDs[0]`
    promotion and no non-coordinator acting coordinator.
  - **Multiple coordinator characters:** several `isCoordinator` agents may
    participate; all are coordinators (role/prompts/authority), and the
    algorithm's first match is the session's primary coordinator for
    single-target machinery (routing/notifications/halt/steering).
  - **Resolved (owner, 2026-12-21): no script rewrite, no acting-coordinator
    override.** Every selected coordinator is a fully configured coordinator
    character — the user configures coordinator characters with their agentic
    script and everything else. Selection just points the session coordinator
    role at that existing character; Kikx never rewrites its script or supplies
    a coordinator prompt in place of its own.
- The Coordinator checkbox drives the default script selection: checked =>
  Coordinator template, unchecked => Worker template (user/textarea can still
  override; text remains source of truth).
- Session-level machinery that must be reworked (today `coordinatorAgentID` is
  read in ~30 files / 128 places): prompt gating (`isCoordinator` for
  preamble/nudge), tool gating (route, question-answer/dismiss,
  session-control, session-merge, question-list scope=all, first-generation
  delegation rules, tool exposure), authority (`coordinator-scope.mjs`
  resolveSessionCoordinator/chain/hasCoordinatorAuthority,
  `mutation-authority.mjs`, `coordinator-tree-halt.mjs`), notifications
  (`end-turn-notification.mjs`), suspension semantics, `session-create`
  includeSelf stamping `coordinatorAgentID` + `applyCoordinatorDefaultScript`,
  `/set-coordinator-bot` and `/clear-coordinator-bot` commands, client
  participants/activities UI.
- Planned semantics: a session's coordinators are its participating agents
  with the coordinator flag (plural allowed), resolved by the algorithm above
  walking ancestors; authority still flows to descendant sessions. Migration:
  backfill `isCoordinator` on agents that were session coordinators (so
  existing sessions keep a coordinator after the session pointer is removed);
  existing agents keep a null agentic script (no script backfill — the owner
  will set scripts as needed); keep crowns/scores as-is.
- **Primary coordinator stays (owner ruling 2026-12-21):** the resolved primary
  coordinator routes messages and is in charge of the session — this is not
  dropped. The `hasCoordinatorParties` (>=3 parties) check was a separate,
  prose-only gate on Brief A's coordinator preamble; it did not affect the
  coordinator role, resolution, or routing. **Dropped** (owner delegated to my
  AGIS critical-thinking call, 2026-12-21): a coordinator agent ALWAYS gets the
  coordinator preamble — the role is agent-level and the preamble carries the
  team-building duty, which is most needed with 1-2 parties. Token cost is a
  brief-once block. `hasCoordinatorParties` still gates the multiparty-silence
  note only.

### 3.1.3 Role-based dynamic prompt layer (non-coordinator gap, scout 2026-12-21)

- Today the ONLY role fork in prompts is the `isCoordinator` boolean in two
  places: `COORDINATOR_PREAMBLE_LINES` (Brief A, gated also on >=3 parties)
  and `COORDINATOR_DELEGATION_NUDGE_LINES` (Brief B). All other dynamic Brief B
  injections (todo line, open questions, cwd, parties, autonomous-run line,
  suspension/compaction warnings) are role-agnostic. Plugin prompt sections
  (`registerPromptSection`) are static strings in Brief A only — not a dynamic
  hook. There is NO worker/non-coordinator prompt path.
- Add a role-driven dynamic prompt layer keyed on the agent-level coordinator
  flag: Coordinator blocks (existing preamble/nudge) + new Worker blocks
  (worker preamble in Brief A, worker dynamic lines in Brief B), plus
  role-aware per-turn dynamic producers for the new TODO-focus line ("You are
  currently working on TODO Item: {description}...") and related forced-todo
  guidance. Dynamic per-turn content belongs in Brief B (Brief A is sent once
  per (re)start).

### 3.2 Structured todos and the todo-as-script model (R1, R2)
- **Script steps bind to todo items (owner ruling 2026-12-21: "bind to script
  steps — it is literally a script and the bot is itself the runtime").**
  Script phases ARE the steps; each step binds 1:1 to a todo item. Generated
  plan scripts get one phase per todo node (depth-first order), with prose =
  instructions + definitionOfDone + requiredProof. The runtime cursor is ONE
  cursor seen two ways: active phase <-> focused todo. Completing the step's
  todo advances the script step and the focus together (auto-advance
  depth-first; `next-step` moves the same step); PC and focus cannot diverge.
  The todo tree is the plan state + proof ledger for the script; the bot is the
  runtime executing it step by step.
- Extend todo items with optional structured fields: `owner`, `cwd`,
  `definitionOfDone`, `requiredProof`, `proof` (evidence recorded on
  completion). Tools accept and persist them; brief and notices render them.
- **Focus is the step pointer.** For a scripted agent:
  - Brief B (every turn/tool round) injects the owner's line when a focus item
    exists: *"You are currently working on TODO Item: {title — notes /
    definition of done}. Please stay focused on this. If you have concerns, or
    need assistance, please discuss them with the coordinator."*
  - Scripted + todos exist + no focus ⇒ brief instructs `todo-focus-set` on the
    next open item; scripted + empty list ⇒ brief instructs to plan as todos.
  - Completing the focused item **auto-advances focus** depth-first (first open
    child, else next open sibling, else next open ancestor sibling; clear when
    exhausted). Focus moves are visible in the brief.
  - **Step discipline gates**: scripted agents may not complete an item that is
    not on the focused path (must set focus first); end-turn with open todos is
    already refused; `todo-complete` for the focused item requires the item's
    `requiredProof` to be satisfied by recorded `proof` when the item declares
    one.
- **Script generation as a todo list (R1):** a plan compiler materializes a
  structured plan (tree of steps: instructions, definition of done, required
  proof, children) into the agent's todo tree and a behavior script whose
  phases follow the plan (step phases in document order); the coordinator uses
  it to compile subordinate plans (Phase 5).
- **Structured branch predicates — DONE 2026-12-25:** branch arms may be written
  `@focus.complete`, `@focus.open`, `@focus.set`, `@focus.unset`,
  `@focus.hasOpenChildren`, `@focus.noOpenChildren`, `@todos.empty`,
  `@todos.open`, `@todos.allComplete`; the runtime evaluates them against live
  todo state on a no-target `next-step` / todo auto-advance, before falling back
  to document order. Free-text arms remain for model interpretation; explicit
  `to` targets still win. `script-predicates.mjs` owns the vocabulary + pure
  evaluator; `plan-compiler` emits `@focus.complete` for generated steps.

### 3.3 Coordinator visibility and verification (R3)
- Subordinate todo completion posts a notice to the nearest parent coordinator
  (same plumbing as `notifyCoordinatorOfEndTurn`): item title, notes,
  definition of done, recorded proof, agent/session IDs, and an explicit
  verification/push-back directive. The completion tool frame already enters
  the session context; the notice makes it reach the coordinator's context.
- Todo tools gain an optional target-agent parameter guarded by the same
  `mutation-authority` rule as `script-set`/`next-step` (self, or coordinator
  over descendants): a coordinator can read and manage subordinate todo lists.
- Coordinator prompt (Brief B dynamic lines and coordinator-default script)
  carries the verification duty: prove claims, push back/reopen when
  incomplete, undone, or untested.

### 3.4 Coordinator prompting and script (R3, R5)
- Rewrite `COORDINATOR_PREAMBLE_LINES` / `COORDINATOR_DELEGATION_NUDGE_LINES`
  to be much more verbose on management: **you are NOT to do direct work
  related to the task at hand — you are mandated to work through your team;
  invite the bots you need if they are not present**; verify, unblock, narrow,
  reassign, escalate. Coordinator tools remain allowed (owner undecided on
  forbidding; do not forbid).
- Rewrite `coordinator-default` script phases (and update the specs that pin
  its labels): verify team in place → create/invite missing team → plan
  Mission → compile subordinate todo lists → dispatch → monitor/verify
  completions → synthesize one report → check Vision.

### 3.5 Questions and Updates through the coordinator (R4)
- Descendant questions route to the nearest coordinator first: the coordinator
  triages; answers on the user's behalf via `question-answer` when within its
  authority; escalates to the user's Inbox only when the decision belongs to
  the user.
- Progress/Update and end-turn summary traffic from subordinates aggregates to
  the coordinator, which posts ONE consolidated update per user-facing unit
  instead of each bot's stream reaching the Inbox.
- The user's Inbox shows the coordinator's owned portion (per coordinator /
  session subtree). Needs a design pass with the client Inbox/ownership
  semantics; open owner rulings: escalation rule, per-coordinator ownership
  boundaries.

## 4. Phases

- **P0 — question summary rename (R7) — DONE 2026-12-21** (`summaryOfQuestionItself`
  schema + help + brief map; rejects a truncated copy of the question text;
  legacy `summary` key still accepted at runtime).
- **P1a — agent-level coordinator role + resolution algorithm (3.1.2) — DONE
  2026-12-21 (`2616f28c` flag+checkbox, `fc21887a` resolution/retirement).**
  `isCoordinator` agent field + Coordinator checkbox + API/tool fields;
  `session.coordinatorAgentID` retired; resolution =
  `filter(isCoordinator).sort(rank, created).first` walking up ancestors;
  primary-coordinator targeting; role-based prompt blocks; migration backfill
  of the flag only (boot repair, no script backfill).
- **P1b — default script system (R6, 3.1, 3.1.1) — DONE 2026-12-21.**
  `worker-default` template; manager-level default at create (omitted vs
  explicit null/''); provenance (`behaviorScriptOrigin`); null-clear severs the
  todo tie; Select+Textarea UI + built-ins + copy-from-agent;
  `GET /api/v1/agent-scripts`; create-route compile door.
- **P1c — structured todos + scripted step discipline + focus prompt (R1, R2)
  — DONE 2026-12-21.** Todo structured fields (owner, cwd, definitionOfDone,
  requiredProof, proof); post-order focus auto-advance; scripted completion
  gates (focused item only, open-children refused, requiredProof needs proof);
  completion advances focus + script PC together; Brief B owner focus line +
  no-focus/empty-list guidance. (Phase<->todo 1:1 binding for generated plans
  is finalized in P5; existing templates bind via focus = step + PC advance.)
- **P1d — role-based dynamic prompt layer (3.1.3) — DONE 2026-12-21.**
  Coordinator blocks (Brief A preamble / Brief B nudge) + Worker blocks
  (WORKER_PREAMBLE_LINES / WORKER_DELEGATION_NUDGE_LINES); focus lines apply to
  scripted agents of both roles.
- **P2 — coordinator todo visibility + completion notices + verification
  prompt (R3) — DONE 2026-12-21.** Target-agent todo tools under mutation
  authority (coordinator manages subordinate lists; scripted gates apply to the
  target's script); todo-complete notice to the nearest coordinator with
  verification/push-back directive; coordinator nudge updated with the
  verification duty.
- **P3 — coordinator prompting + coordinator-default script rewrite (R5) —
  DONE 2026-12-21.** Verbose management doctrine in prompt constants ("NOT to
  do direct work… work through your team", invite/create team, subordinate todo
  lists, verify/push back); coordinator-default gains `0_verify_team` first
  phase + management prose in plan/dispatch/monitor; vision loop returns there.
- **P4 — questions and updates through the coordinator; Inbox management (R4)
  — DONE 2026-12-21.** Questions from subordinates route to the nearest
  coordinator first (triage pending, hidden from the user's Inbox until
  answered or escalated; new coordinator-only question-escalate tool);
  subordinate Update frames (AgentProgress / EndTurn) are coordinator-routed
  (hidden from the Inbox facet, coordinator notified to verify and summarize
  into ONE consolidated update); coordinator nudge teaches both duties.
  Client Inbox question-list refresh on escalation relies on the existing
  question.updated event (client handler tolerates minimal payload).
- **P5 — todo-tree script generation (R1) — DONE 2026-12-21.** plan-compiler
  compiles a structured plan tree (title/notes/owner/cwd/definitionOfDone/
  requiredProof/children) into a todo tree + an AGIS script with one phase per
  todo step in post-order, bound 1:1; `script-from-plan` installs the script,
  seeds the todos, and focuses the first step; completion advances focus + PC
  in lockstep. Plan-generated steps use the structured `@focus.complete`
  branch predicate (implemented 2026-12-25), so completion picks the next
  phase through the runtime evaluator rather than relying on free text alone.

## 5. Verification

- Failing-first specs per slice; full unit lane green before every commit;
  side-path push to `origin/main`; deploy wave after owner authorization.
- Specs to extend: `agent-todo-store-spec`, `script-step-tool`/`agent-loop-tools`
  specs, `ask-user-tool-spec`, `coordinator-default-spec`,
  `coordinator-visionary-prompt-spec`, `turn-completion-spec`, brief specs.
- Expected intentional churn (P1a/P1b): `coordinator-scope-spec` (forced
  promotion), designation/set-clear-coordinator specs, `session-create`
  coordinator stamping specs, `apply-coordinator-default` specs,
  `agent-interface-spec`, `agent-model-context-spec`, brief cursor specs.
  Master-agent / `leadership_score` specs stay green.

## 6. Changelog
- 2026-12-21 (owner incident: "a very confused session where there are TWO coordinators", Kikx2) — root cause: boot migration inferred `isCoordinator` from crowned masters (Zav) and re-ran on every boot, resurrecting legacy session pointers next to the real coordinator (Marie). Fixed: migration never promotes crowned masters, runs once (DB marker + already-configured guard) so an explicitly unticked agent is never re-flagged; and only the resolved PRIMARY coordinator acts with the coordinator role per session (route/prompt/tool context/participant roster) even if another participant carries the flag. Specs: coordinator-flag-migration-spec (4), single-primary-coordinator-spec (2); unit 4560/0.

- 2026-12-21 — plan created; P0 implemented (question summary rename).
- 2026-12-21 — owner rulings folded: script steps bind 1:1 to todo items (one
  cursor), coordinator resolution `filter(isCoordinator).sort(rank, created)`
  walking ancestors, primary coordinator kept, no script backfill, P1 split
  P1a-P1d, P4/P5 design-gated. Coordinator preamble party gate dropped.
- 2026-12-21 — P1a landed: agent-level `isCoordinator` + Coordinator Checkbox,
  agent-level coordinator resolution (ancestor walk, ranked, tie-break earliest
  creation), session pointer retired, designation commands + apply-coordinator-
  default removed, boot flag migration, specs updated (unit 4485/0).
- 2026-12-21 — P1b landed: worker-default built-in, role defaults at create
  with compiled IR/PC, behaviorScriptOrigin provenance, explicit null/'' clear
  (script-set + agent tools), Coordinator checkbox swaps untouched default only,
  Agentic Script Select Box + Textarea in the agent editor with built-ins +
  copy-from-agent, GET /api/v1/agent-scripts (unit 4510/0).
- 2026-12-21 — P1c/P1d landed: structured todo fields, post-order focus
  auto-advance, scripted step gates (focus/children/proof) + focus/PC advance
  on complete, Brief B TODO focus prompt, worker role prompt blocks
  (unit 4527/0).
- 2026-12-21 — P2 landed: target-agent todo tools under mutation authority,
  coordinator todo-complete notices + verification/push-back duty (unit
  4537/0).
- 2026-12-21 — P3 landed: management-first coordinator preamble/nudge +
  coordinator-default script rewrite (0_verify_team first phase, subordinate
  todo compilation, verify/push back) (unit 4540/0).
- 2026-12-21 — P4 landed: subordinate questions routed to coordinator first
  with triage pending/escalate + Inbox hiding; coordinator-routed progress /
  end-turn updates hidden from Inbox facet with consolidation notice
  (unit 4552/0).
- 2026-12-21 — P5 landed: plan-compiler + script-from-plan (structured plan
  -> todo tree + phase-per-step script bound 1:1); UI fixtures updated
  (unit 4556/0, playwright 37/37). All Vision phases P0–P5 implemented.
