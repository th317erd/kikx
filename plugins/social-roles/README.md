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

Built-ins are `coordinator` and `drone`. Their `briefBlock` is empty while core
still emits the legacy coordinator/worker preambles; binding a custom role with a
non-empty `briefBlock` adds the role block to the start brief.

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
