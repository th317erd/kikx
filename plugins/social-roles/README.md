# kikx-plugin-social-roles

Internal, extensible social-role system for Kikx. It is loaded from the
repository's `plugins/` directory like any other bundled plugin, but it uses the
normal plugin seams (service, tools, prompt injection bridge) so other plugins
can extend it without core edits.

## Why

A role is a stored record, not an `isCoordinator` boolean on an agent. Each role
owns:

- `briefBlock` — instructions injected into an agent's start brief;
- `authority` — names such as `route`, `question-answer`, `role.manage`,
  `mutation.descendants` that core/plugins can consult;
- `script` — optional default behavior script (`{ templateID }` or compiled);
- `rank` — optional precedence when selecting an agent for a role.

Built-ins are `coordinator`, `compaction`, `ocr`, and `drone` (the global
fallback). `coordinator` carries routing/session/question/role/mutation
authority; `compaction` carries `compaction`; `ocr` carries `ocr`. Their
`briefBlock` is empty while core still emits the legacy coordinator/worker
preambles; binding a custom role with a non-empty `briefBlock` adds the role
block to the start brief.

Unbound agents keep backward compatibility through legacy signals:
`isCoordinator` maps to `coordinator`, a positive `compaction_score` or
crowned compaction bot maps to `compaction`, and a positive `ocr_score` maps
to `ocr`. Explicit bindings always win, including binding a formerly flagged
agent to `drone`.

## Bindings and resolution

Per the role-separation design (`docs/reports/2026-12-27-role-script-separation.md`),
resolution for `{ sessionID, agentID }` is first hit wins:

1. `session.rolesByAgentID[agentID]` — explicit per-session override;
2. `session.defaultRoleID` — session fallback;
3. `agent.defaultRoleID` — agent default binding;
4. global default `drone`.

Because bindings are per-session, the same agent can coordinate session A and
drone in session B.

Self-binding to an authority-free role is allowed. Assuming an authority-bearing
role requires the actor's current resolved role to hold `role.manage` (or an
explicitly authorized/user path).

## Core integration

Core consumes the `socialRoles` service through
`src/core/agents/social-role-resolution.mjs`:

- **coordinator** — session coordinator resolution, coordinator authority,
  message routing and the route tool, brief preambles, and upstream mutation
  protection all read the resolved role. A bot bound to `coordinator` (or any
  role carrying `route` authority) coordinates even without the legacy flag.
- **compaction** — compactor selection prefers a participant explicitly bound
  to `compaction` (or a custom role with `compaction` authority) over legacy
  scores; explicit non-compaction bindings suppress legacy score/crown rungs.
- **ocr** — the OCR roster selects agents resolved to `ocr` (or a custom role
  with `ocr` authority) while still requiring a provider with `supportsOcr`.

When the plugin is absent or an agent is unbound, core keeps the legacy flag
and score fallbacks so existing data and tests remain compatible.

## Tools

`role-list`, `role-get`, `role-create`, `role-update`, `role-delete`,
`role-bind`, `role-select`, `role-whoami`.

## Service

The plugin registers the `socialRoles` service. Other plugins may depend on it
and call:

- `listRoles()`, `getRole(id)`, `createRole`, `updateRole`, `deleteRole`;
- `bindRole`, `clearRoleBinding`, `resolveRole({ sessionID, agentID })`;
- `getPromptForAgent`, `hasAuthority`, `getAssignableRoles`;
- `selectAgents({ sessionID, roleID, authority })`;
- `registerRoleProvider({ id, listRoles() })` — add dynamic roles synchronously
  (the provider function should return role records; async providers cannot be
  used by the synchronous brief/selection resolution path).

Persistence uses the plugin's own properties namespace (`/plugins/kikx/social-roles/core/...`)
when the properties facade is available; without it the service runs in memory.
