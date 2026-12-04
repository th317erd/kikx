'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { FrameRuntime } from '../../../src/core/runtime/frame-runtime.mjs';
import { SessionInviteAgentsTool } from '../../../src/core/tools/session-tools.mjs';
import { AgentManager } from '../../../src/core/agents/agent-manager.mjs';
import { AgentInterface, PluginRegistry } from '../../../src/core/plugins/index.mjs';
import { getBehaviorScript } from '../../../src/core/scripts/script-registry.mjs';

// WHY THIS SPEC EXISTS
//
// The owner's instruction was plain: "New coordinators should start with it by
// default." Measured at HEAD 6b1a4a28, two doors honoured that and one did not.
// `session-create` (session-tools.mjs) and `/set-coordinator-bot`
// (designation-command.mjs) both call applyCoordinatorDefaultScript. The third
// door is the most common one of all: a root session with no coordinator gains
// its FIRST bot through `inviteAgentToSession`, which crowns that bot by
// promoting the first participant. That path re-resolves the tree, records the
// promotion, and applied no template at all.
//
// The author of that commit knew and deliberately left it: "inviting the first
// bot into a root session promotes it to coordinator through
// applyTreeCoordinator, which has no agent store and is synchronous on purpose.
// Wiring that needs an injected store, so it is a separate change rather than a
// silent partial here." The premise is half right -- `applyCoordinatorResolution`
// IS synchronous on purpose -- but the store is already reachable:
// create-server.mjs builds FrameRuntime with `services: { context }`, and
// `services.agentManager` is what both other doors pass. So this is the separate
// change, and it does not need new plumbing.
//
// Two properties are load-bearing here and both are asserted below:
//   1. The default applies when the invite PROMOTES someone to coordinator.
//   2. It never applies when the invite does not promote -- an ordinary worker
//      joining a team must not be handed a coordinator's discipline, and an
//      existing coordinator's authored script must never be replaced.

class InviteTestProvider extends AgentInterface {
  static pluginID = 'coord-invite-test';
  static displayName = 'Coordinator Invite Test';
  static description = 'Provider for the invite-door coordinator default tests';
  static configFields = [];
}

function createMemoryStore(seed = []) {
  let agents = new Map(seed.map((agent) => [ agent.id, agent ]));
  let next = seed.length + 1;
  return {
    agents,
    async createAgent(input) {
      let id = `agent_${next++}`;
      let agent = { id, enabled: true, createdAt: 1, updatedAt: 1, ...input };
      agents.set(id, agent);
      return agent;
    },
    async getAgent(id) {
      return agents.get(id);
    },
    async updateAgent(id, patch) {
      let agent = agents.get(id);
      Object.assign(agent, patch, { updatedAt: 2 });
      return agent;
    },
    async listAgents() {
      return [ ...agents.values() ];
    },
  };
}

function createManager(store) {
  let pluginRegistry = new PluginRegistry({ logger: { warn() {} } });
  pluginRegistry.registerAgentProvider('coord-invite-test', InviteTestProvider);
  return new AgentManager({ pluginRegistry, agentStore: store });
}

function createClient() {
  let files = new Map();
  return {
    files,
    async putFile(path, body) {
      files.set(path, body);
      return { path };
    },
    async getFile(path) {
      return files.get(path) || null;
    },
    async listDirectory() {
      return { items: [] };
    },
  };
}

// A real FrameRuntime, because the door under test is a real runtime method and
// the whole question is whether the runtime can reach an agent store. A stub
// runtime would have answered that question for me instead of measuring it.
function createRuntime({ agentManager, sessionIDs = [] }) {
  let index = 0;
  let idGenerator = () => sessionIDs[index++] || `id_${index}`;
  return new FrameRuntime({
    aeordb: createClient(),
    clock: () => 1000,
    runnerID: 'runtime',
    idGenerator,
    services: { agentManager },
  });
}

async function createRootSession(runtime, sessionID) {
  return runtime.createSession({ id: sessionID, title: 'Root' });
}

test('inviting the first bot into an uncoordinated root session crowns it AND gives it the default template', async () => {
  let store = createMemoryStore();
  let manager = createManager(store);
  let runtime = createRuntime({ agentManager: manager, sessionIDs: [ 'ses_root' ] });
  let session = await createRootSession(runtime, 'ses_root');

  let worker = await manager.createAgent({ name: 'Worker', pluginID: 'coord-invite-test' });
  let before = await manager.getAgent(worker.id);
  // A managed agent carries '' for "no script" (agent-manager.mjs:389-396 sets
  // behaviorScript '' on create), and that empty string is exactly what
  // apply-coordinator-default.mjs:30 treats as scriptless. Asserting undefined
  // here measured the raw store shape, not the thing the feature depends on.
  assert.equal(before.behaviorScript, '', 'precondition: the bot starts scriptless');

  let result = await runtime.inviteAgentToSession(session.id, worker, {});

  assert.equal(
    result.session.coordinatorAgentID,
    worker.id,
    'precondition: the invite really did promote this bot, or this spec measures nothing',
  );
  assert.equal(result.promotedToCoordinator, true, 'the promotion is reported, not inferred later');

  let after = await manager.getAgent(worker.id);
  assert.ok(
    typeof after.behaviorScript === 'string' && after.behaviorScript.includes('SCRIPT coordinator_default'),
    'a bot crowned by invitation must receive the default coordinator template',
  );
  assert.equal(result.coordinatorDefault?.applied, true, 'and the outcome is reported, not swallowed');
  assert.equal(result.coordinatorDefault?.scriptID, 'coordinator-default');
  assert.equal(
    after.behaviorScriptIR?.phases?.length,
    7,
    'compiled too, or next-step cannot step it',
  );
  // The template must be the registry's, not a hand-rolled copy.
  assert.equal(after.behaviorScript, getBehaviorScript('coordinator-default').script);
});

test('an ordinary invite that crowns nobody leaves the newcomer scriptless', async () => {
  // The over-application control. Without this test, "apply the default on
  // invite" would also pass if the code applied it to every invitee, handing a
  // coordinator's discipline to every worker who ever joined a team.
  let store = createMemoryStore();
  let manager = createManager(store);
  let runtime = createRuntime({ agentManager: manager, sessionIDs: [ 'ses_root', 'id_x', 'id_y' ] });
  let session = await createRootSession(runtime, 'ses_root');

  let boss = await manager.createAgent({ name: 'Boss', pluginID: 'coord-invite-test' });
  let worker = await manager.createAgent({ name: 'Worker', pluginID: 'coord-invite-test' });

  // First invite crowns Boss and gives Boss the default.
  let first = await runtime.inviteAgentToSession(session.id, boss, {});
  assert.equal(first.session.coordinatorAgentID, boss.id);
  assert.equal(first.coordinatorDefault?.applied, true);

  // Second invite must not crown or template the worker.
  let second = await runtime.inviteAgentToSession(session.id, worker, {});
  assert.equal(second.session.coordinatorAgentID, boss.id, 'the existing coordinator stays');
  assert.equal(second.promotedToCoordinator, false, 'no promotion happened');
  assert.equal(second.coordinatorDefault, undefined, 'and no template was considered');

  let after = await manager.getAgent(worker.id);
  assert.equal(after.behaviorScript, '', 'a plain worker is not handed a coordinator script');
  assert.ok(
    !String(after.behaviorScript).includes('SCRIPT coordinator_default'),
    'and specifically not the coordinator template',
  );
  assert.equal(after.behaviorScriptIR ?? null, null, 'and no compiled script either');
});

test('a bot crowned by invitation keeps an authored script instead of the default', async () => {
  let store = createMemoryStore();
  let manager = createManager(store);
  let runtime = createRuntime({ agentManager: manager, sessionIDs: [ 'ses_root' ] });
  let session = await createRootSession(runtime, 'ses_root');

  let own = 'SCRIPT mine\n\nphase 1_own {\n  >>>mine<<<\n  END\n}\n';
  let worker = await manager.createAgent({ name: 'Worker', pluginID: 'coord-invite-test' });
  await manager.updateAgentScript(worker.id, own);

  let result = await runtime.inviteAgentToSession(session.id, worker, {});
  assert.equal(result.session.coordinatorAgentID, worker.id, 'the promotion still happens');
  assert.equal(result.coordinatorDefault?.applied, false, 'the default declines');
  assert.match(String(result.coordinatorDefault?.reason), /own behavior script/i);

  let after = await manager.getAgent(worker.id);
  assert.ok(after.behaviorScript.includes('SCRIPT mine'), 'an authored script is the override');
  assert.ok(!after.behaviorScript.includes('SCRIPT coordinator_default'), 'never silently replaced');
});

test('a runtime with no reachable agent store still crowns the bot and reports why it is scriptless', async () => {
  // The invite must never fail because the template could not be applied: by the
  // time this runs the session already points at the bot. The failure has to be
  // visible in the result, though, or the door is silently partial again.
  let runtime = createRuntime({ agentManager: undefined, sessionIDs: [ 'ses_root' ] });
  let session = await createRootSession(runtime, 'ses_root');
  let store = createMemoryStore();
  let manager = createManager(store);
  let worker = await manager.createAgent({ name: 'Worker', pluginID: 'coord-invite-test' });

  let result = await runtime.inviteAgentToSession(session.id, worker, {});
  assert.equal(result.session.coordinatorAgentID, worker.id, 'the promotion is not blocked');
  assert.equal(result.promotedToCoordinator, true);
  assert.equal(result.coordinatorDefault?.applied, false);
  assert.match(String(result.coordinatorDefault?.reason), /cannot set behavior scripts/i);
});

test('session-invite-agents surfaces the coordinator default it caused', async () => {
  // The tool is where a person or a coordinator actually sees the outcome. If
  // the runtime applies the template but the tool drops the field, the door is
  // still silent from the outside.
  let store = createMemoryStore();
  let manager = createManager(store);
  let runtime = createRuntime({ agentManager: manager, sessionIDs: [ 'ses_root', 'id_x', 'id_y' ] });
  let session = await createRootSession(runtime, 'ses_root');

  let inviter = await manager.createAgent({ name: 'Inviter', pluginID: 'coord-invite-test' });
  let invited = await manager.createAgent({ name: 'Invited', pluginID: 'coord-invite-test' });

  let context = {
    agent: { id: inviter.id, name: 'Inviter' },
    session,
    frame: { id: 'frm_1', sessionID: session.id },
    services: { frameRuntime: runtime, agentManager: manager },
  };

  let result = await new SessionInviteAgentsTool(context).execute({
    session_id: session.id,
    agents: [ invited.id ],
    wake: false,
  });

  assert.equal(result.session.coordinatorAgentID, invited.id, 'inviting into an empty root crowns the invitee');
  assert.equal(result.coordinatorDefault?.applied, true, 'and the tool reports the template it caused');
  assert.equal(result.coordinatorDefault?.scriptID, 'coordinator-default');

  let after = await manager.getAgent(invited.id);
  assert.ok(after.behaviorScript.includes('SCRIPT coordinator_default'));
});
