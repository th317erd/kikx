# Role / Agentic-Script Separation — Defect Report and Generic Role Design

> **Current documentation — Kikx v3 (unreleased).** Read-only defect report and design
> proposal for replacing the agent-level `isCoordinator` flag with first-class roles bound to
> Agentic Scripts. Measured at HEAD `9bb03965`; no source or spec file was modified. Every
> finding below is a claim the implementing agent should re-check at its own HEAD before
> acting, because line numbers drift.

**Date:** 2026-12-27
**Author:** Marie (docs lane; owner-level request from Wyatt, dispatched by Zav)
**Measured at:** HEAD `9bb03965`, `git status --porcelain` = **0 lines**, stamped `2026-12-27T13:21:41-07:00` (`date -Is`)
**Scope:** read-only. No source, no specs, no git writes. Every claim below cites a `file:line` or a tool frame.

**Owner's thesis, restated:** moving the "Coordinator" flag onto the agent has become an
obvious hurdle and is causing problems. Agents need a **per-role separation of Agentic
Scripts** — a Coordinator Script and a Non-Coordinator Script ("Drone") — as a
**generic** system (future roles beyond these two). Agents must be able to **CRUD
roles and set both on themselves**, and carry a **per-session role**, including
"Session Coordinator".

**Verdict:** the thesis is correct and the evidence is stronger than the incident that
prompted it. The flag is not merely awkward — it is *one of three uncoordinated copies of
the role*, and the codebase already contains three mutually inconsistent answers to the
question "is this agent a coordinator in this session?". Two of them were patched to be
session-scoped; the one that builds the model prompt still falls back to the agent-level
flag. That fallback is why a second coordinator can still speak with coordinator
authority. Sections 3 and 4 give the failure modes and a generic replacement.

---

## 1. Live incident evidence (case study: this agent)

The owner's requirement is grounded in a live event, not a hypothetical. This agent
(Marie, `0cab9505-0dfc-4c28-88c6-89a59bd744f5`) is the case study.

1. The agent profile shipped with the **coordinator script** and a **top-ranked
   leadership tag**. Demoting her to a worker required **two separate tool calls**:
   `script-set` → `engineer_loop`, then `agent-update` → `isCoordinator:false`.
   - No single call does both. Measured: two of the four reachable single-call paths
     leave the flag and the script disagreeing (§3 R3; probe re-run 2026-12-27T20:41Z).
2. The **ranking tag was never touched by the demotion.** Measured this turn
   (`tag-list`, agent `0cab9505…`, `2026-12-27T20:26Z`): the agent still carries
   `leadership_score = 10` (`createdAt 2026-12-07T22:42:38.336Z`), alongside
   `compaction_score = 5` and `ocr_score = 0`. Three tags, total 3.
   `leadership_score` is exactly what ranks coordinator candidates
   (`src/core/agents/coordinator-scope.mjs:127-136`, `numericTag(agent,
   'leadership_score')`, consumed at `:207`). So a demoted agent keeps the *rank* of a
   coordinator; re-flagging it later would restore it as **primary** coordinator ahead of
   any lower-ranked agent. Demotion was incomplete and nothing detected the residue.
3. Current stored script (measured this turn, `script-get`): `SCRIPT engineer_loop`,
   `hasScript: true`. The script is now worker-shaped while the tag says
   coordinator-ranked — i.e. the profile is internally contradictory *after* the corrective
   action, in a way no tool reports.
4. The session was already established when the agent joined, and the session record has
   **no place to hold a role for her**. Measured `session-get`
   `a5473790-12a8-4894-912a-8b33e0df899b`: fields are `id, title, organizationID,
   createdByUserID, createdByAgentID, parentSessionID, generation, messageCount,
   participantAgentIDs[], participantUserIDs[], teamIDs[], createdAt, updatedAt,
   createdClock, updatedClock`. Four participants, all in `participantAgentIDs`. **No role
   field, no per-participant metadata.** The role can only be inferred later from the
   agent's own flag.

Net: the role lives in the agent's profile and is *reconstructed* per session from that
profile. Nothing records what the agent was supposed to be *in this session*, so the
profile's contradictions propagate into every session the agent joins.

---

## 2. Current architecture (file:line)

### 2.1 Where the flag is defined and stored

| Concern | Location |
|---|---|
| Field persisted on the agent record | `src/core/aeordb/aeordb-agent-store.mjs:92` (create, coerced `=== true`), `:307` (update), `:602`, `:631` (serialize) |
| Field written by the `agent-update` tool | `src/core/tools/agent-tools.mjs:318-319` (`patch.isCoordinator = params.isCoordinator === true`) |
| Field declared in that tool's schema | `src/core/tools/agent-tools.mjs:244` (update), `:128` (create) |
| Exposed to the client form | `src/client/state/kikx-state.mjs:677`, `src/client/components/kikx-modals.mjs:262` ("Coordinator Checkbox"), `src/client/components/kikx-agent-controller.mjs:114` |
| Migrated at boot | `src/server/boot-repair.mjs:138-150` — legacy `session.coordinatorAgentID` pointers are force-converted to `updateAgent(agentID, { isCoordinator: true })` at `:148` |

The session-level pointer it replaced is retired: `src/core/agents/coordinator-scope.mjs:5-25`
documents that `coordinatorAgentID` is no longer stored on the session. Confirmed by the
live manifest (§1.4).

### 2.2 Where the role is *derived*

Coordinator identity is computed on every read, never stored:

- `src/core/agents/coordinator-scope.mjs:124-125` — `isCoordinatorAgent(agent)` returns
  `agent?.isCoordinator === true`.
- `:200-215` — candidates = participants filtered by that predicate, sorted by
  `leadership_score` descending, tie-break earliest `createdAt` then `id`.
- `:9-25` — the rule, including "no forced promotion" and ancestor walk-up.

The doc comment at `:43` states the record shape the whole subsystem reads:
`{ id, isCoordinator, enabled, createdAt, tags?, crownedAt?, crownedClock? }`.
**Role is a scalar boolean plus a ranking tag.** There is no role *object*.

### 2.3 The four authority surfaces that gate on it

1. **Frame routing** — `src/core/agents/agent-route-frame-plugin.mjs:70-75`:
   `isCoordinatorRole = (agentID) => Boolean(coordinatorAgentID) && agentID === coordinatorAgentID`.
   Session-scoped and single-winner by construction. The comment at `:72-75` explicitly
   names the *"Kikx2 'TWO coordinators' incident"* as the reason.
2. **Participant roster / party count** — `src/core/plugins/agent-participants.mjs:48-53`:
   `options.coordinatorAgentID ? id === options.coordinatorAgentID : agent?.isCoordinator === true`.
   Session-scoped **when the resolved id is known**, profile-flag fallback otherwise.
3. **Prompt + tool exposure** — `src/core/plugins/agent-interface.mjs:256-261`:
   ```js
   isCoordinator: params.isCoordinator ?? (coordinatorAgentID
     ? agentID === coordinatorAgentID
     : params.agent?.isCoordinator === true),
   ```
   Session-scoped **when the resolved id is known**, profile-flag fallback otherwise.
   Consumed by `src/core/plugins/agent-loop-tools.mjs:206` (adds the `route` handler),
   `:249-253` (`shouldExposeLoopTool`: gates `route`, `session-control`, `session-merge`,
   `session-merge-status`), `:240-244` (the `requiredToolNamesFor` call keeping `route` in
   the budget floor; the function itself is `tool-exposure-budget.mjs:132-141`), and
   `src/core/plugins/agent-brief-template.mjs:229` (coordinator vs worker preamble).
4. **Mutation authority** — `src/core/agents/mutation-authority.mjs:29-30` (self always
   allowed), `:44-68` (coordinator-over-descendants), `:65`
   (`targetAgent?.isCoordinator === true` protects upstream coordinators).
   Callers: `src/core/tools/agent-tools.mjs:48-68`, `src/core/plugins/agent-self-tools.mjs:163-175`.

Also gated directly on the flag elsewhere: `src/core/tools/question-tools.mjs:39`
(answer/escalate), `src/core/tools/session-merge-tools.mjs:12`,
`src/core/tools/question-list-tool.mjs:124` (`scope=all`),
`src/core/tools/session-control-tool.mjs:72`, `src/core/tools/process-manager-queries.mjs:39`.

### 2.4 Where the script is bound

- Field names: `src/core/agents/script-limits.mjs:3-7` (`behaviorScript`,
  `behaviorScriptIR`, `behaviorScriptCompiledAt`, `behaviorScriptPC`,
  `behaviorScriptOrigin`).
- **The flag selects the script.** `src/core/scripts/script-registry.mjs:41-47`:
  ```js
  export function defaultBehaviorScriptIDForRole(isCoordinator = false) {
    return isCoordinator === true ? DEFAULT_COORDINATOR_SCRIPT_ID : DEFAULT_WORKER_SCRIPT_ID;
  }
  ```
  with `DEFAULT_COORDINATOR_SCRIPT_ID = 'coordinator-default'` and
  `DEFAULT_WORKER_SCRIPT_ID = 'worker-default'` at `:26-27`.
- Applied at creation: `src/core/agents/agent-manager.mjs:96-103` — if no `behaviorScript`
  was supplied, `getDefaultBehaviorScriptForRole(normalized.isCoordinator === true)`.
- Applied on flag toggle, **conditionally**: `src/core/agents/agent-manager.mjs:204-221`.
- Provenance vocabulary is exactly two roles wide:
  `src/core/agents/script-limits.mjs:28-33` — `['default-coordinator', 'default-worker',
  'custom', 'none']`.
- Script writing doors: `agent-manager.mjs:250-294` (`updateAgentScript`, used by
  `script-set` at `agent-self-tools.mjs:181`), `agent-manager.mjs:196-201` (explicit source
  on update), `agent-manager.mjs:89-121` (create).
- The swap rule is **implemented twice**: server at `agent-manager.mjs:204-221`, client at
  `src/client/state/agent-script-form-state.mjs:53-75` — same `origin === 'default-worker'`
  / `'default-coordinator'` conditions, re-implemented against form state.

### 2.5 Start-brief derivation

`src/core/plugins/agent-brief-template.mjs:229` selects `COORDINATOR_PREAMBLE_LINES` vs
`WORKER_PREAMBLE_LINES` on `context.isCoordinator === true`, i.e. on the value produced by
§2.3 item 3. Persona text comes from `character` / `characterCompressed`
(`src/core/agents/character-limits.mjs`, set via `agent-self-tools.mjs:56-104`), which is a
**fourth** independently-writable role-adjacent field with no linkage to any of the others.

---

## 3. Defect analysis

Severity: **high** = wrong authority, wrong prompt, or privilege escalation; **medium** =
drift, duplication, or unmigratable state; **low** = docs/observability.

### R1 — HIGH — Role state is split across three stores that must be changed in lockstep, and nothing enforces the lockstep

The role is encoded redundantly in:

| Store | Field | Written by |
|---|---|---|
| flag | `agent.isCoordinator` | `agent-update`, boot-repair |
| script + provenance | `agent.behaviorScript`, `behaviorScriptOrigin` | `script-set`, `agent-update`, create |
| rank | tag `leadership_score` | tag tools only |

Measured consequence in §1.2: the corrective demotion changed two of the three, leaving
`leadership_score = 10` on a now-worker agent. No code path reconciles them; no tool
reports the contradiction. A coordinator reading the agent list sees a worker with
coordinator rank.

### R2 — HIGH — The flag is wired to the script as a *defaulting rule*, not a role binding

`script-registry.mjs:41-47` + `agent-manager.mjs:96-103` mean "coordinator" is not an
entity that *carries* a script; it is a boolean that *selects* a built-in template at
write time. The moment the script is written, the two facts become independent rows in the
record and the relationship is only reconstructible by string-comparing text against the
registry (`scriptOriginForText`, `src/core/agents/agent-script-defaults.mjs:22-34`). Any
edit to a built-in template silently makes every stored copy "custom" — the identity is
literal text equality.

### R3 — HIGH — Single-call correctness is impossible for most states; drift is the normal outcome

`agent-manager.mjs:204-221` only swaps the script when the text is an **untouched** default:

```js
let untouchedWorker      = currentOrigin === 'default-worker'      && currentText === workerTemplate.script;   // :213-214
let untouchedCoordinator = currentOrigin === 'default-coordinator' && currentText === coordinatorTemplate.script; // :215-216
if (nextCoordinator && untouchedWorker && coordinatorTemplate)          // :218
else if (!nextCoordinator && untouchedCoordinator && workerTemplate)   // :220
```

Measured on the real modules (throwaway probe in `/tmp`, importing
`script-registry.mjs` + `agent-script-defaults.mjs`; output quoted verbatim):

```
A. default script id by ROLE FLAG (the hard coupling):
   isCoordinator=true  -> coordinator-default
   isCoordinator=false -> worker-default

B. scriptOriginForText() recognition (gates the agent-update auto-swap):
   coordinator-default text -> default-coordinator
   worker-default text      -> default-worker
   engineer text (built-in) -> custom
   empty                    -> none

D. Single-call swap matrix — what agent-update {isCoordinator:x} alone can do:
   flag=true,  origin=default-coordinator | flag -> true | NO SWAP (script left as-is) -> flag/script disagree
   flag=true,  origin=default-worker      | flag -> true | swap -> coordinator-default
   flag=true,  origin=custom (engineer)   | flag -> true | NO SWAP (script left as-is) -> flag/script disagree
   flag=false, origin=default-coordinator | flag -> false | swap -> worker-default
```

Two of the four reachable states leave the flag and the script disagreeing on a single
call, and they are the two that matter most: a custom-script agent promoted to
coordinator, and a coordinator-default agent re-flagged coordinator (a no-op that is
mistaken for a role change). Only "worker-default → coordinator" and
"coordinator-default → worker" are atomic.
An agent running `engineer` who is then flagged coordinator keeps an engineer script while
gaining `route`, `session-control`, and the coordinator preamble — precisely the state that
must be cleaned up by hand.

### R4 — HIGH — There is no per-session role, and no schema in which to put one

`grep -rEn "participantRoles|roleInSession|sessionRole|session_role|rolesBySession" src/`
returns **zero matches** (RC=1) across the whole source tree — re-verified
2026-12-27T20:44Z. (An earlier draft of this report scoped the same grep to
`src/core/sessions`, which does not exist in this checkout; that invocation
exited 2 with a "No such file or directory" error and proved nothing. The claim
itself is unchanged and is now backed by a command that runs.) The session record carries only
`participantAgentIDs` (§1.4). Role is re-derived per session from the agent profile
(`coordinator-scope.mjs:200-215`). Therefore:

- An agent cannot be a coordinator in session A and a drone in session B.
- "Session Coordinator" is not a storable fact; it is a recomputation that changes if the
  agent's flag or any `leadership_score` tag changes mid-session.
- Ranking is global, so a high-ranked drone invited anywhere is one flag-write away from
  seizing sessions it was never meant to lead.

### R5 — HIGH — Three inconsistent answers to "is this agent a coordinator?", and the loser is the prompt

| Surface | Scoping | Anchor |
|---|---|---|
| Frame routing | session-resolved, single winner | `agent-route-frame-plugin.mjs:70-75` |
| Roster / party count | session-resolved **if resolved id known**, else profile flag | `agent-participants.mjs:48-53` |
| Prompt preamble + tools | session-resolved **if resolved id known**, else profile flag | `agent-interface.mjs:256-261` → `agent-brief-template.mjs:229`, `agent-loop-tools.mjs:206,240-244,249-253` |

The "TWO coordinators" fix (§2.3 items 1-2) was applied to routing and the roster. The
prompt/tool path kept a `??`/ternary **fallback to the agent-level flag**. So in any session
where `coordinatorAgentID` is null or unresolved, a second coordinator-flagged participant
receives `route`, `session-control`, `session-merge`, and the coordinator preamble, while
routing treats it as an ordinary participant. The router no longer double-speaks; the
*model* is still told it is a coordinator. This is the residual half of the incident the
comment at `agent-route-frame-plugin.mjs:72-75` claims to have closed, and it is the single
clearest justification for deleting the flag in favour of a resolved role.

Also a live defect in that path: `agent-loop-tools.mjs:210-215` contains a comment stating
the opposite of its own code — it says "`isCoordinator` is checked once in
`shouldExposeLoopTool` and again three lines above … One selection, one answer", yet `:206`
and `:253` are two independent flag reads and `:243` a third. The mitigation is
documented as complete while the duplicate gates remain.

### R6 — HIGH — Any worker can grant itself coordinator authority in one call (self-promotion)

Path, read in full:

1. `agent-update` is exposed to non-coordinators: the coordinator gate at
   `agent-loop-tools.mjs:249-253` lists only `route`, `session-control`,
   `session-merge`, `session-merge-status`. `agent-update` is not gated.
2. `agent-tools.mjs:48-50` (`assertAgentMutation`) returns early when
   `actor === targetAgentID` — no session, no authority check.
3. `mutation-authority.mjs:29-30` independently returns `{ allowed: true, reason: 'self' }`.
4. `agent-tools.mjs:318-319` writes `patch.isCoordinator = params.isCoordinator === true`.

A worker calling `agent-update` on itself with `isCoordinator: true` gains routing
targeting, `route`/`session-control`/`session-merge` tools, the coordinator preamble, and
mutation authority over descendants. There is no privileged-role guard, no audit frame, no
approval.

**Measured, not merely read.** An earlier draft stopped at code-path verification. A
tollow-up probe (2026-12-27T20:48Z, throwaway workspace, nothing in the tree touched) drove
the real `checkAgentMutationAllowed` / `hasCoordinatorAuthority` /
`resolveCoordinatorCandidatesOnChain` with a two-agent session (`c1` flagged, `w1` not):

    STEP 1  w1 authority over S1:      {allowed:false, reason:"not-coordinator"}
             w1 may mutate itself:      {allowed:true,  reason:"self"}
    STEP 2  after agent-update {isCoordinator:true} on SELF:
             w1 authority over S1:      {allowed:true,  reason:"self"}
             w1 may now mutate c1:      {allowed:true,  reason:"coordinator-descendant"}
    NEGATIVE CONTROL  same call, w1 unflagged: {allowed:false, reason:"not-coordinator"}

The negative control is the point: the identical call is refused while the flag is false and
permitted the instant the agent writes the flag on itself. Self-promotion is therefore
confirmed as an authority transition, not a bookkeeping change. The probe did **not** touch
the live agent records — the mutation was simulated in memory — so what remains unproven is
only that a live worker would choose to make that call.

This defect is the mirror image of the owner's requirement. Wyatt wants agents to *set
their roles on themselves* — but as a **role binding with defined authority**, not as a
flag write that mints authority. Today it is the latter.

### R7 — MEDIUM — The swap policy is implemented twice, in two languages of state

Server `agent-manager.mjs:204-221` and client
`src/client/state/agent-script-form-state.mjs:53-75` implement the same
`origin === default-*` rule. The client copy also cannot validate IR (it assigns
`agentFormBehaviorScript` text only, `:64`/`:72`) while the server path must produce a
compiled IR (`agent-script-defaults.mjs:55`). Two copies of one rule in two storage models
is a drift generator, and it means the "what script does this role get" question is
answered in the UI before the server ever sees it.

### R8 — MEDIUM — Role can change without operator action, through the same conditional path

`src/server/boot-repair.mjs:138-150` force-sets `isCoordinator: true` for any agent named
by a legacy `session.coordinatorAgentID`, via `updateAgent` — which routes through the
conditional swap at `agent-manager.mjs:204-221`. So boot migration promotes the *flag*
unconditionally while the *script* follows only if it was untouched. The migration can
therefore manufacture exactly the contradiction of R3, at startup, with a `logger.warn` and
no other signal.

### R9 — MEDIUM — None of it is documented

`grep -rn "Coordinator" docs/reference/*.md` returns **one** hit in the entire reference
set: `docs/reference/agent-behavior.md:125`, a prose clause ("Coordinators assign, monitor,
correct drift, verify"). `grep -rn "isCoordinator\|Coordinator Checkbox\|coordinator flag"
docs/*.md docs/reference/*.md` returns **zero** hits. There is no `docs/reference/agents.md`
at all (index: `agent-behavior.md`, `authentication.md`, `configuration.md`,
`database-drivers.md`, `http-api.md`, `plugins.md`, `properties.md`,
`source-map.md`, `storage.md`, `tools.md`). The single most authority-bearing field in the
system is undocumented, including its interaction with scripts.

### R10 — MEDIUM — The coupling is deliberately pinned by tests, so this is a design change, not a bug fix

52 spec files reference `isCoordinator`; the flag→script swap is asserted explicitly, e.g.
`spec/core/agents/agent-default-scripts-spec.mjs:42-63` (new worker / new coordinator
defaults), `:105-112`, `:130-139` (promote/demote swap expected), and
`spec/client/agent-script-form-state-spec.mjs:85-127` for the client duplicate. Any
replacement must migrate these assertions; they will correctly fail the old contract.
No spec asserts a per-session role (none exists), and none asserts R6's
self-promotion refusal.

### R11 — LOW — `leadership_score` is a role fact stored in a generic tag table

Ranking reads it via `numericTag` (`coordinator-scope.mjs:127-136`), but it lives in the
generic tags subsystem alongside `compaction_score` / `ocr_score` (measured
`tag-list` §1.2), is settable independently, and is not cleared by demotion. Role-scoring
data should not be a free-floating tag when it determines coordinator precedence.

---

## 4. Proposed generic design

Design only — no source changes proposed here as edits, only shapes and seams.

### 4.1 Roles as first-class entities

A role is a stored record, not a boolean:

```
Role {
  id            : string            // 'coordinator', 'drone', or custom
  name          : string            // display
  builtIn       : boolean
  script        : { templateID } | { source, ir, compiledAt }   // the role's default script
  authority     : Set<string>       // e.g. 'route', 'session-control', 'session-merge',
                                    //      'question-answer', 'role.manage', 'mutation.descendants'
  briefBlock    : string            // preamble injected when this role is active
  rank          : number | null     // optional precedence for "who coordinates"
  createdAt, updatedAt
}
```

`coordinator` and `drone` ship as built-ins holding today's `coordinator-default` and
`worker-default` scripts plus today's authority sets, extracted from
`coordinator-scope.mjs` / `agent-loop-tools.mjs:206,249-253` / `question-tools.mjs:39` /
`mutation-authority.mjs`. Roles beyond these are added by CRUD; no code change is needed to
introduce a role, which is the whole point of "generic".

**Authority is derived from the active role, never stored on the agent.** This deletes
`isCoordinator` as a stored field and with it the class of defect in R1/R3/R5: there is
nothing left to keep in lockstep, because there is only one row.

### 4.2 Two bindings per agent: default role, and per-session role

```
AgentBinding {
  agentID
  defaultRoleID           // used in any session with no override
  scriptOverrides?        // optional per-role custom script, keyed by roleID
}
SessionBinding {
  sessionID
  rolesByAgentID: { [agentID]: roleID }   // explicit per-session assignment
  defaultRoleID: string | null            // session-level fallback
}
```

Resolution for "what role is agent X in session S", first hit wins:

1. `SessionBinding.rolesByAgentID[X]` — explicit override.
2. `SessionBinding.defaultRoleID` — session default.
3. `AgentBinding.defaultRoleID` — agent default.
4. Global default (`drone`).

This is a single pure function, replacing the three inconsistent predicates of §2.3 with
one. "Session Coordinator" is then not a special case: it is the ordinary result of
resolving `{ sessionID, agentID }` to the `coordinator` role — a session-scoped role
instance, exactly as the owner described. Because the resolution is per-session, an agent
can coordinate session A and drone in session B, which is impossible today by construction
(R4).

### 4.3 Agents CRUD roles and set both on themselves

- `role-create` / `role-list` / `role-get` / `role-update` / `role-delete` — role CRUD.
  Deletion of a built-in is refused; deletion of a role still bound is refused or requires
  re-binding.
- `role-bind` — set the agent's own `defaultRoleID` (and its own `scriptOverrides`). This is
  Wyatt's "set both on themselves".
- `role-bind` with an explicit `sessionID` — set `SessionBinding.rolesByAgentID[self]` for
  that session. This is the per-session role assignment.
- Guard: a *self* write is permitted for the agent's own bindings only, and **only for a
  role the agent is allowed to assume**. That last clause is what today's path is missing
  (R6): self-service must not be self-authorisation into `role.manage` or into a role that
  outranks the writer. Suggested rule: `role-bind(self, R)` is allowed when `R` is in the
  session's *assignable* set; assuming an authority-bearing role requires either an
  existing `role.manage` (from the current role) or a user action.

The distinction matters and should be stated plainly in the implementation brief: the
owner's requirement is "agents set roles on themselves", not "agents mint authority".

### 4.4 The script is derived, not copied

The critical structural change. Today `behaviorScript` is a *stored copy* of the role's
template, so it can disagree with the role (R2/R3). Instead: when an agent runs under role
`R`, its effective script is `AgentBinding.scriptOverrides[R] ?? Role[R].script`. Storing an
override is an explicit act; not storing one means the agent tracks the role's script
automatically. `behaviorScriptOrigin` and the whole `default-coordinator` /
`default-worker` vocabulary (`script-limits.mjs:28-33`) collapse into
`{ roleID, overridePresent: boolean }`, and `scriptOriginForText`'s literal-text comparison
(`agent-script-defaults.mjs:22-34`) disappears.

Consequence: the client copy of the swap rule (R7) is deleted, because there is no swap —
the form shows the role's script, and editing it writes an override. One rule, one place.

### 4.5 Start brief and tool exposure read the resolved role

`agent-brief-template.mjs:229` and `agent-loop-tools.mjs:206,240-244,249-253` become
`authority.includes('route')` etc. against the resolved role, with **no profile fallback**.
Deleting the fallback (R5) is the fix for a second coordinator still receiving coordinator
instructions. The preamble becomes `Role.briefBlock`, so a new role gets its own brief
without touching the brief template.

### 4.6 Mutation authority reads the same resolution

`mutation-authority.mjs:29-68` keeps its shape (self, then descendant coordinators,
upstream protected) but tests `hasAuthority(actor, sessionID, 'mutation.descendants')`
instead of `agent.isCoordinator === true`, and protects upstream agents carrying that
authority rather than the raw flag.

---

## 5. Migration and impact

### 5.1 Data migration (one shot, idempotent, logged)

For each agent:

| Current state | New state |
|---|---|
| `isCoordinator === true` | `defaultRoleID = 'coordinator'` |
| `isCoordinator !== true` | `defaultRoleID = 'drone'` |
| `behaviorScriptOrigin === 'default-coordinator'` / `'default-worker'` | no override (script comes from the role) |
| `behaviorScriptOrigin === 'custom'` and text differs from the role's template | `scriptOverrides[defaultRoleID] = {source, ir, compiledAt}` |
| `behaviorScriptOrigin === 'none'` (cleared) | explicit `overridePresent: false, cleared: true` — preserve "just a bot" |
| tag `leadership_score = N` | `Role.rank` for the bound role, or drop the tag from role ranking |

Keep `isCoordinator` as a **read-only derived** field in API output for one release so the
client form and existing specs keep reading something sane, but stop accepting it as input
(return `400` with a pointer to `role-bind`). The client checkbox becomes a role selector.

`boot-repair.mjs:138-150` is replaced by this migration and must not force flags afterwards
(R8).

### 5.2 What breaks

- 52 spec files reference `isCoordinator`; the swap assertions in
  `spec/core/agents/agent-default-scripts-spec.mjs` and
  `spec/client/agent-script-form-state-spec.mjs` encode the old contract and must be
  rewritten against role binding. Expect a large but mechanical red block.
- Any external caller of `agent-create` / `agent-update` passing `isCoordinator` (HTTP
  clients, the browser form) — needs the deprecation window above.
- Anything reading `behaviorScriptOrigin` for provenance (e.g.
  `agent-tools.mjs:361-362` echo) now reads `{roleID, overridePresent}`.

### 5.3 Open questions for Wyatt

1. **Who may assign which role?** My recommendation: self-assignment is free among roles
   the session allows; assuming an authority-bearing role requires `role.manage` in the
   *current* role, or a user action. Otherwise R6 becomes a documented feature.
2. **Does a custom script detach the role?** My recommendation: no — it is an override. If
   the role's script later changes, the override keeps the agent stable, and the UI must
   show "customized for this role".
3. **Should `route` be role-derived or session-derived?** Today routing is session-resolved
   (single winner) while tools come from the flag. I recommend role-derived authority *plus*
   the existing single-winner rule for who may act as coordinator in a given session, so a
   second coordinator-role agent is a legal participant that simply does not own the
   session.
4. **Can a session have no coordinator?** Today yes, explicitly and deliberately
   (`coordinator-scope.mjs:17-21`). The role model preserves that; confirm it stays true
   when the default role is `drone`.
5. **Retire `leadership_score` as a tag?** Role precedence would move into the role record
   (R11). If user-visible ranking elsewhere depends on the tag, keep the tag but stop
   reading it for coordinator precedence.

---

## 6. Summary of findings

| ID | Severity | Finding |
|---|---|---|
| R1 | HIGH | Role split across flag + script + rank tag; no reconciliation, no report |
| R2 | HIGH | Flag selects a script *template at write time*; identity is literal text equality |
| R3 | HIGH | Single-call flag toggle leaves script unchanged in 2 of 4 reachable states (measured) |
| R4 | HIGH | No per-session role and no schema for one; "Session Coordinator" is not storable |
| R5 | HIGH | Three inconsistent coordinator predicates; prompt/tools keep the profile fallback |
| R6 | HIGH | Any worker can self-promote via `agent-update` (`assertAgentMutation` self short-circuit) — **probe-confirmed**, with negative control |
| R7 | MEDIUM | Swap rule implemented twice (server + client), client cannot validate IR |
| R8 | MEDIUM | Boot migration force-sets the flag through the same conditional swap |
| R9 | MEDIUM | `docs/reference/` has zero mentions of the flag; no agents doc exists |
| R10 | MEDIUM | 52 specs pin the coupling; this is a contract change, not a bug fix |
| R11 | LOW | Coordinator precedence depends on a freely-settable generic tag |

---

## 7. Index rows (one per finding — 11 total)

| ID | Title | File:line | Severity | Report section | Fix direction |
|---|---|---|---|---|---|
| R1 | Role state split across flag, script and rank tag with no reconciliation | `src/core/agents/agent-manager.mjs:204-221`; `src/core/agents/coordinator-scope.mjs:127-136` | high | §3 R1 | One role row per (agent, session); delete the redundant copies |
| R2 | Flag selects a script template at write time; role identity is literal text equality | `src/core/scripts/script-registry.mjs:41-47`; `src/core/agents/agent-manager.mjs:96-103`; `src/core/agents/agent-script-defaults.mjs:22-34` | high | §3 R2 | Bind the script by role reference instead of copying template text |
| R3 | Single-call flag toggle leaves the script unchanged in 2 of 4 reachable states | `src/core/agents/agent-manager.mjs:204-221` | high | §3 R3 | Make role and script a single atomic write |
| R4 | No per-session role and no schema for one; "Session Coordinator" is not storable | `src/core/plugins/agent-interface.mjs:252-261`; `src/core/agents/coordinator-scope.mjs:200-215` | high | §3 R4 | Per-session role assignment with default inheritance and explicit override |
| R5 | Coordinator predicate inconsistent; prompt and tools fall back to the agent flag | `src/core/plugins/agent-interface.mjs:256-261`; `src/core/plugins/agent-brief-template.mjs:229` | high | §3 R5 | Resolve the role once per session; remove the profile fallback |
| R6 | Any worker can self-promote to coordinator via `agent-update` | `src/core/tools/agent-tools.mjs:48-50`; `src/core/agents/mutation-authority.mjs:29-30` | high | §3 R6 | Gate self role-binding on an assignable-role set, not a bare flag write |
| R7 | Swap policy implemented twice (server + client); client copy cannot validate IR | `src/client/state/agent-script-form-state.mjs:53-75`; `src/core/agents/agent-script-defaults.mjs:55` | medium | §3 R7 | One server-side resolver; client sends intent only |
| R8 | Boot migration can force the flag through the same conditional swap | `src/server/boot-repair.mjs:138-150` | medium | §3 R8 | Route migration through the same atomic role write |
| R9 | `docs/reference/` never mentions the flag; no agents reference doc exists | `docs/reference/agent-behavior.md:125` | medium | §3 R9 | Document the role model once it exists |
| R10 | 52 specs pin the flag→script coupling; this is a contract change, not a bug fix | `spec/core/agents/agent-default-scripts-spec.mjs:42-63`; `spec/client/agent-script-form-state-spec.mjs:85-127` | medium | §3 R10 | Migrate the pinned assertions together with the role model |
| R11 | `leadership_score` is a role fact stored in a freely-settable generic tag | `src/core/agents/coordinator-scope.mjs:127-136` | low | §3 R11 | Move rank into the role binding |

---

## 8. Method and reproduction

Every claim above was produced read-only at HEAD `9bb03965` with `git status --porcelain`
empty (`2026-12-27T13:21:41-07:00`).

- Architecture: direct reads of `coordinator-scope.mjs` (1-135, 492 lines total),
  `agent-manager.mjs` (80-240, 275-300), `agent-interface.mjs` (235-275, 563 lines),
  `agent-loop-tools.mjs` (198-262, 579 lines), `agent-participants.mjs` (40-70),
  `agent-brief-template.mjs` (215-260), `tool-exposure-budget.mjs` (125-150),
  `agent-script-defaults.mjs` (scriptPatch*, `scriptOriginForText`), `script-limits.mjs`
  (1-60), `script-registry.mjs` (1-80), `agent-self-tools.mjs` (56-215),
  `agent-tools.mjs` (36-80, 255-330), `mutation-authority.mjs` (1-90),
  `boot-repair.mjs` (130-160), `agent-route-frame-plugin.mjs` (55-150),
  `coordinator-update-routing.mjs` (1-120).
- R3's matrix: throwaway probe importing `script-registry.mjs` and
  `agent-script-defaults.mjs` and evaluating the `untouchedWorker` / `untouchedCoordinator`
  conditions exactly as `agent-manager.mjs:213-221` states them. Output quoted verbatim in
  §3 R3. Probe was created outside the checkout and removed; nothing in the tree changed.
- R4: `grep -rEn "participantRoles|roleInSession|sessionRole|session_role|rolesBySession" src/`
  → no output, RC=1. There is no `aeordb-session-store.mjs` either; session records are
  held by the runtime (`src/core/runtime/frame-runtime-sessions.mjs`), so scoping the
  search to `src/core/aeordb` would have been the wrong place to look.
- R6: executed against the real modules in a throwaway workspace (2026-12-27T20:48Z), with a
  negative control; the live agent records were **not** mutated (the promotion was simulated
  in memory). Verbatim output in §3 R6.
- Live case study: `script-get` (returns `SCRIPT engineer_loop`), `tag-list` on agent
  `0cab9505…` (3 tags, `leadership_score = 10`), `session-get` on
  `a5473790-12a8-4894-912a-8b33e0df899b` (no role field; 4 participants).
- Docs gap (R9): `grep -rn "Coordinator" docs/reference/*.md` → 1 hit,
  `docs/reference/agent-behavior.md:125`; `grep -rn "isCoordinator\|Coordinator Checkbox\|coordinator flag"
  docs/*.md docs/reference/*.md` → 0 hits.
- Spec coupling (R10): `grep -rln "isCoordinator" spec` → 52 files;
  `grep -rn "default-coordinator\|default-worker" spec` → assertions in
  `agent-default-scripts-spec.mjs`, `agent-behavior-script-spec.mjs`,
  `coordinator-default-spec.mjs`, `client/agent-script-form-state-spec.mjs`.

Not done, not claimed: any live mutation test of R6; the full unit suite (out of this lane);
browser verification of the form (the client code was read, not exercised).
