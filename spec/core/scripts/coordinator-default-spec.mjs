'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_BEHAVIOR_SCRIPT_ID,
  getBehaviorScript,
  listBehaviorScripts,
} from '../../../src/core/scripts/script-registry.mjs';
import { validateScriptIR } from '../../../src/core/scripts/script-ir.mjs';
import { AgentManager } from '../../../src/core/agents/agent-manager.mjs';
import { AgentInterface, PluginRegistry } from '../../../src/core/plugins/index.mjs';
import { createLoopTools, setAgentBehaviorScript } from '../../../src/core/plugins/agent-loop-tools.mjs';
import { createLoopState } from '../../../src/core/plugins/agent-loop-state.mjs';
import { refuseScriptedEndTurn } from '../../../src/core/agents/turn-completion.mjs';
import { buildStartBrief } from '../../../src/core/plugins/agent-brief-template.mjs';

// Why this template exists: neither existing coordinator carried the whole job.
// coordinator-v6 had the Vision spine but was team-blind (no dispatch, no
// monitor, no validate); coordinator-loop had the team phases but no Vision
// spine and degenerate branch rotation. This spec pins that the default
// coordinator carries BOTH, so a coordinator bot and the team it runs are not
// two different disciplines.

const PHASES = [
  '1_set_vision',
  '2_plan_mission',
  '3_confirm_plan',
  '4_dispatch',
  '5_monitor',
  '6_prove',
  '7_check_vision',
];

class CoordTestProvider extends AgentInterface {
  static pluginID = 'coord-default-test';
  static displayName = 'Coordinator Default Test';
  static description = 'Provider for the default coordinator template tests';
  static configFields = [];
}

function createMemoryStore() {
  let agents = new Map();
  return {
    async createAgent(input) {
      let id = `agent_${agents.size + 1}`;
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

function createManager() {
  let pluginRegistry = new PluginRegistry({ logger: { warn() {} } });
  pluginRegistry.registerAgentProvider('coord-default-test', CoordTestProvider);
  return new AgentManager({ pluginRegistry, agentStore: createMemoryStore() });
}

test('the registry designates exactly one default coordinator template', () => {
  assert.equal(DEFAULT_BEHAVIOR_SCRIPT_ID, 'coordinator-default');
  let defaults = listBehaviorScripts().filter((entry) => entry.isDefault);
  assert.equal(defaults.length, 1, 'exactly one template may be the default');
  assert.equal(defaults[0].id, 'coordinator-default');
  let byId = listBehaviorScripts().find((entry) => entry.id === 'coordinator-default');
  assert.equal(byId.isDefault, true);
  assert.equal(typeof byId.description, 'string');
  assert.ok(byId.description.length > 0);
});

test('the default coordinator source compiles to a valid seven-phase IR', () => {
  let template = getBehaviorScript('coordinator-default');
  assert.ok(template, 'template must resolve');
  assert.ok(template.script.includes('SCRIPT coordinator_default'));
  let validation = validateScriptIR(template.ir);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));
  assert.deepEqual(validation.labels, PHASES);
});

test('every phase carries prose, because prose is the only guidance the brief renders', () => {
  let { ir } = getBehaviorScript('coordinator-default');
  for (let phase of ir.phases) {
    assert.ok(Array.isArray(phase.prose) && phase.prose.length > 0, `${phase.id} carries no prose`);
    assert.ok(phase.prose.join(' ').trim().length > 40, `${phase.id} prose is too thin to guide`);
    assert.ok(Array.isArray(phase.branch) && phase.branch.length > 0, `${phase.id} has no branch arms`);
  }
});

test('the default coordinator carries the Vision spine', () => {
  let { script } = getBehaviorScript('coordinator-default');
  assert.match(script, /Your Vision lives in your record field/);
  assert.match(script, /derived project Vision/, 'it must teach that an empty field inherits the project Vision');
  assert.match(script, /Mission = |narrow to a Mission/, 'Vision must narrow into a Mission');
  assert.match(script, /expand the Vision into new territory/);
  assert.ok(script.includes('question-create'), 'questions are non-blocking, not a stall');
});

test('the default coordinator carries the team discipline coordinator-v6 lacked', () => {
  let { script } = getBehaviorScript('coordinator-default');
  // Dispatching is not enough: each item must carry the delegation contract.
  assert.match(script, /owner, cwd,\s+the files or seam it owns, definition of done, required proof/);
  assert.match(script, /Delegation transfers\s+work, not accountability/s);
  assert.match(script, /Never infer team status from\s+memory or from a stale snapshot/s);
  // Measurement, and the response to each worker outcome.
  assert.match(script, /Measure worker state with evidence/);
  assert.match(script, /do not silently\s+do its work in the same file/s);
  // Anti-race and producer-before-consumer, both of which v6 never stated.
  assert.match(script, /Two\s+workers in one file is a plan defect/s);
  assert.match(script, /never start a consumer before its\s+producer exists/s);
  // Evidence discipline, matching the project's own standard.
  assert.match(script, /a check that\s+passes with and without the fix is not evidence/s);
});

test('the default coordinator does not instruct the bare word done as an end-turn reason', () => {
  // The gate accepts `done` as a task-complete spelling (turn-completion.mjs),
  // but only with a fully complete list. A template that says `reason=done`
  // teaches an exit the gate may refuse; the contract wording must not.
  let { script } = getBehaviorScript('coordinator-default');
  assert.doesNotMatch(script, /reason=done/);
  assert.match(script, /permitted exit/);
});

test('the coordinator own Vision narrows the project aim and never replaces it', () => {
  // The override rule is real and sharp: while an agent's own vision field is
  // non-empty, the start brief stops showing the project Vision entirely. A
  // coordinator that writes 'ship feature X' there has swapped the project's
  // purpose for a task.
  let { script } = getBehaviorScript('coordinator-default');
  assert.match(script, /Your own Vision field is an OVERRIDE/);
  assert.match(script, /narrow, never to replace/, 'the override must be taught as narrowing');
  assert.match(script, /project aim must survive inside it/);
  assert.match(script, /docs\/vision\.md/, 'it must point at the document, not just say vision');
});

test('the coordinator is told that workers do not inherit its Vision or Mission', () => {
  // Verified in source: vision is assigned at createAgent and through the
  // update tool only. Nothing copies it on delegation or child-session create.
  // A coordinator that assumes inheritance hands out slices with no relation
  // to the aim, and each worker derives the full project Vision instead.
  let { script } = getBehaviorScript('coordinator-default');
  assert.match(script, /workers do NOT inherit your Vision or your Mission/);
  assert.match(script, /put the slice into the handoff yourself/);
});

test('both Vision-hygiene additions survive compilation into the rendered brief', () => {
  // Source prose is not what a model reads: the brief renders the active
  // phase's compiled prose. If the compiler drops these lines, the template
  // looks correct and teaches nothing.
  let { ir } = getBehaviorScript('coordinator-default');
  let setVision = ir.phases.find((phase) => phase.id === '1_set_vision');
  let dispatch = ir.phases.find((phase) => phase.id === '4_dispatch');
  assert.ok(setVision, 'phase 1 must exist in the IR');
  assert.ok(dispatch, 'phase 4 must exist in the IR');
  assert.match(setVision.prose.join(' '), /narrow, never to replace/);
  assert.match(dispatch.prose.join(' '), /workers do NOT inherit your Vision/);
});

test('script-set by id materializes source, IR, and the phase-1 cursor', async () => {
  let manager = createManager();
  let agent = await manager.createAgent({ name: 'Coord', pluginID: 'coord-default-test' });
  let ctx = { services: { agentManager: manager }, agent: { id: agent.id }, isCoordinator: true };
  let result = await setAgentBehaviorScript({ scriptID: 'coordinator-default' }, ctx);
  assert.equal(result.action, 'script-set');
  assert.equal(result.content.scriptID, 'coordinator-default');
  let stored = await manager.getAgent(agent.id);
  assert.ok(stored.behaviorScript.includes('SCRIPT coordinator_default'));
  assert.equal(stored.behaviorScriptIR.phases.length, 7);
  assert.equal(stored.behaviorScriptPC.phase, '1_set_vision');
  assert.equal(stored.behaviorScriptPC.lap, 1);
});

test('movement walks all seven phases and wraps to lap 2', async () => {
  let manager = createManager();
  let agent = await manager.createAgent({ name: 'Coord', pluginID: 'coord-default-test' });
  await setAgentBehaviorScript({ scriptID: 'coordinator-default' }, {
    services: { agentManager: manager },
    agent: { id: agent.id },
    isCoordinator: true,
  });
  let tools = createLoopTools(createLoopState(), {
    services: { agentManager: manager },
    agent: { id: agent.id },
    isCoordinator: true,
  });
  let seen = [];
  for (let i = 0; i < PHASES.length; i++) {
    let r = await tools['next-step']({});
    seen.push(r.content.phase);
  }
  assert.deepEqual(seen, PHASES.slice(1).concat([ '1_set_vision' ]));
  let final = await manager.getAgent(agent.id);
  assert.equal(final.behaviorScriptPC.phase, '1_set_vision');
  assert.equal(final.behaviorScriptPC.lap, 2);
});

test('the end-turn refusal is the script own global handler text', async () => {
  let manager = createManager();
  let agent = await manager.createAgent({ name: 'Coord', pluginID: 'coord-default-test' });
  await setAgentBehaviorScript({ scriptID: 'coordinator-default' }, {
    services: { agentManager: manager },
    agent: { id: agent.id },
    isCoordinator: true,
  });
  let stored = await manager.getAgent(agent.id);
  let message = refuseScriptedEndTurn({ agent: stored, reason: 'done' });
  assert.equal(typeof message, 'string');
  assert.match(message, /question-create/);
  assert.match(message, /not complete/i);
  assert.equal(refuseScriptedEndTurn({ agent: stored, reason: 'blocked' }), null);
});

test('the brief carries cursor and the derived Vision for a default coordinator', async () => {
  let manager = createManager();
  let agent = await manager.createAgent({ name: 'Coord', pluginID: 'coord-default-test' });
  await setAgentBehaviorScript({ scriptID: 'coordinator-default' }, {
    services: { agentManager: manager },
    agent: { id: agent.id },
    isCoordinator: true,
  });
  let stored = await manager.getAgent(agent.id);
  let text = buildStartBrief({ agent: stored, pluginRegistry: { listPromptSections: () => [] } }).text;
  assert.match(text, /Cursor — phase: 1_set_vision \(lap 1\)/);
  assert.ok(text.includes('mimics real human thought'), 'a default coordinator starts with the project aim');
  assert.ok(text.includes('Your Vision lives in your record field.'), 'phase prose rides the cursor');
});

// Owner addition to the Vision (2026-12-01): a person should be able to work
// entirely out of their Inbox — questions to answer and milestone updates to
// read — and the update that travels is the SUMMARY alone, so the signal
// survives and the feed does not. Property 5 of docs/vision.md states this;
// before these tests the default coordinator never mentioned it, so the
// template a coordinator actually runs contradicted the Vision it inherits.
test('the default coordinator delivers a milestone to the Inbox as the summary alone', () => {
  let { script } = getBehaviorScript('coordinator-default');
  assert.match(script, /Inbox/);
  assert.match(script, /summary/i, 'the thing that travels is the summary');
  // The relay is coordinator-gated: an inbox any sub-agent can post to is a feed.
  assert.match(script, /coordinator/i);
});

test('the Inbox duty compiles into the rendered prose, not just the source', () => {
  // Source prose is not what a model reads; the brief renders compiled prose.
  let { ir } = getBehaviorScript('coordinator-default');
  let prose = ir.phases.map((phase) => phase.prose.join(' ')).join('\n');
  assert.match(prose, /Inbox/);
  assert.match(prose, /summary/i);
});

test('a child session created with includeSelf leaves its new coordinator on the default template', async () => {
  // The designation command applies the default, but session-create designates
  // a coordinator directly (session-tools.mjs: includeSelf), and that path had
  // no template application at all — a brand new coordinator with a role and no
  // discipline, which is exactly what the owner asked us to stop shipping.
  let manager = createManager();
  let creator = await manager.createAgent({ name: 'Creator', pluginID: 'coord-default-test' });
  let child = await manager.createAgent({ name: 'Child', pluginID: 'coord-default-test' });

  let session = { id: 'ses_1', title: 'Parent', participantAgentIDs: [ creator.id ], generation: 0 };
  let sessions = new Map([ [ 'ses_1', session ] ]);
  let engines = new Map();

  let frameRuntime = {
    async createSession(input) {
      let created = {
        id: 'ses_2',
        title: input.title || '',
        participantAgentIDs: input.participantAgentIDs || [],
        teamIDs: input.teamIDs || [],
        coordinatorAgentID: input.coordinatorAgentID || null,
        createdByAgentID: input.createdByAgentID || null,
        parentSessionID: input.parentSessionID || null,
        generation: input.generation || 0,
        messageCount: 0,
      };
      sessions.set(created.id, created);
      return created;
    },
    async ensureSessionEntry(sessionID) {
      let found = sessions.get(sessionID);
      if (!found) throw new Error('unknown session ' + sessionID);
      if (!engines.has(sessionID)) {
        engines.set(sessionID, {
          frames: [],
          merge(frames) { this.frames.push(...frames); },
        });
      }
      return { session: found, frameEngine: engines.get(sessionID) };
    },
    syncSessionManifestFromEngine(entry) { return entry.session; },
    async updateSession(sessionID, patch) {
      let found = sessions.get(sessionID);
      Object.assign(found, patch);
      return found;
    },
  };

  let context = {
    agent: { id: creator.id, name: 'Creator' },
    session,
    frame: { id: 'frm_1', sessionID: 'ses_1', interactionID: 'int_1' },
    services: { frameRuntime, agentManager: manager },
  };

  let { SessionCreateTool } = await import('../../../src/core/tools/session-tools.mjs');
  let created = await new SessionCreateTool(context).execute({
    title: 'Child',
    includeSelf: true,
    participantAgents: [ child.id ],
    freshContext: true,
  });

  assert.equal(created.session.coordinatorAgentID, creator.id, 'the creator stays accountable');
  let stored = await manager.getAgent(creator.id);
  assert.ok(
    stored.behaviorScript && stored.behaviorScript.includes('SCRIPT coordinator_default'),
    'a newly designated coordinator must receive the default template',
  );
  assert.equal(created.coordinatorDefault?.applied, true, 'the application outcome is reported, not swallowed');
  assert.equal(created.coordinatorDefault?.scriptID, 'coordinator-default');
  assert.equal(stored.behaviorScriptIR.phases.length, 7, 'and compiled, or next-step cannot step it');
});

test('the creator own script is never replaced by the session-create default', async () => {
  let manager = createManager();
  let own = 'SCRIPT mine\n\nphase 1_own {\n  >>>mine<<<\n  END\n}\n';
  let creator = await manager.createAgent({ name: 'Creator', pluginID: 'coord-default-test', behaviorScript: own });
  await manager.updateAgentScript(creator.id, own);

  let session = { id: 'ses_1', title: 'Parent', participantAgentIDs: [ creator.id ], generation: 0 };
  let sessions = new Map([ [ 'ses_1', session ] ]);
  let engines = new Map();
  let frameRuntime = {
    async createSession(input) {
      let created = { id: 'ses_2', participantAgentIDs: input.participantAgentIDs || [], coordinatorAgentID: input.coordinatorAgentID || null, generation: input.generation || 0 };
      sessions.set(created.id, created);
      return created;
    },
    async ensureSessionEntry(sessionID) {
      if (!engines.has(sessionID)) engines.set(sessionID, { frames: [], merge() {} });
      return { session: sessions.get(sessionID), frameEngine: engines.get(sessionID) };
    },
    syncSessionManifestFromEngine(entry) { return entry.session; },
    async updateSession(sessionID, patch) { Object.assign(sessions.get(sessionID), patch); return sessions.get(sessionID); },
  };
  let context = {
    agent: { id: creator.id, name: 'Creator' },
    session,
    frame: { id: 'frm_1', sessionID: 'ses_1' },
    services: { frameRuntime, agentManager: manager },
  };
  let { SessionCreateTool } = await import('../../../src/core/tools/session-tools.mjs');
  await new SessionCreateTool(context).execute({ title: 'Child', includeSelf: true, participantAgents: [], freshContext: true });

  let stored = await manager.getAgent(creator.id);
  assert.ok(stored.behaviorScript.includes('SCRIPT mine'), 'an authored script is the override');
  assert.ok(!stored.behaviorScript.includes('SCRIPT coordinator_default'), 'never silently replaced');
});

test('the default also lands when a same-titled child is reused, not created', async () => {
  // The reuse branch returns early, so a rule placed after it silently misses
  // the most common delegation shape: asking for the same titled child twice.
  // Measured before the fix: reusedExisting true, no template, no report.
  let manager = createManager();
  let creator = await manager.createAgent({ name: 'Creator', pluginID: 'coord-default-test' });

  let parent = { id: 'ses_1', title: 'Parent', participantAgentIDs: [ creator.id ], generation: 0 };
  let existingChild = {
    id: 'ses_9',
    title: 'Child',
    parentSessionID: 'ses_1',
    createdByAgentID: creator.id,
    participantAgentIDs: [ creator.id ],
    generation: 1,
    messageCount: 0,
  };
  let sessions = new Map([ [ 'ses_1', parent ], [ 'ses_9', existingChild ] ]);
  let engines = new Map();
  let frameRuntime = {
    async listSessions({ limit = 100, offset = 0 } = {}) {
      return [ ...sessions.values() ].slice(offset, offset + limit);
    },
    getSession(sessionID) { return sessions.get(sessionID) || null; },
    async createSession() { throw new Error('a reuse must not create a session'); },
    async ensureSessionEntry(sessionID) {
      if (!engines.has(sessionID)) engines.set(sessionID, { frames: [], merge() {} });
      return { session: sessions.get(sessionID), frameEngine: engines.get(sessionID) };
    },
    syncSessionManifestFromEngine(entry) { return entry.session; },
    async updateSession(sessionID, patch) {
      Object.assign(sessions.get(sessionID), patch);
      return sessions.get(sessionID);
    },
  };
  let context = {
    agent: { id: creator.id, name: 'Creator' },
    session: parent,
    frame: { id: 'frm_1', sessionID: 'ses_1' },
    services: { frameRuntime, agentManager: manager },
  };

  let { SessionCreateTool } = await import('../../../src/core/tools/session-tools.mjs');
  let result = await new SessionCreateTool(context).execute({
    title: 'Child',
    includeSelf: true,
    participantAgents: [],
    freshContext: true,
  });

  assert.equal(result.reusedExisting, true, 'the reuse path was actually taken');
  assert.equal(result.coordinatorDefault?.applied, true, 'the default still applies on reuse');
  let stored = await manager.getAgent(creator.id);
  assert.ok(stored.behaviorScript.includes('SCRIPT coordinator_default'));
});

// Defect 7 (found 2026-12-01 by dogfooding this template as a live coordinator):
// the template told the agent "stopping requires a permitted exit" and then never
// named one. When an agent used a reason the gate refuses, the teleprompter rule
// echoed the global endTurn line -- "you are at your active phase" -- which points
// at the PHASE when the real cause was the REASON. Four consecutive refusals in
// one session came from exactly that blind spot. The prose must name the exits,
// because the teleprompter text is the only steering a refused agent receives.
test('the end-turn refusal names the permitted exits the coordinator must use', async () => {
  let manager = createManager();
  let agent = await manager.createAgent({ name: 'Coord', pluginID: 'coord-default-test' });
  await setAgentBehaviorScript({ scriptID: 'coordinator-default' }, {
    services: { agentManager: manager },
    agent: { id: agent.id },
    isCoordinator: true,
  });
  let stored = await manager.getAgent(agent.id);
  let message = refuseScriptedEndTurn({ agent: stored, reason: 'paused-for-now' });
  assert.equal(typeof message, 'string');

  // The exits themselves, not just the existence of a rule.
  assert.match(message, /responding-to-user/, 'a coordinator must be told it can stop to answer the user');
  assert.match(message, /task-complete/, 'a coordinator must be told a fully-complete list is an exit');
  assert.match(message, /blocked/, 'a coordinator must be told a real blocker is an exit');

  // The reply requirement is the part agents get wrong: the reason alone is not
  // enough, the summary IS the evidence. Naming the exit without its condition
  // would swap one blind spot for another.
  assert.match(message, /summary|reply/i, 'the responding-to-user exit must state it needs the reply itself');

  // Negative control on the wrong diagnosis: the old text blamed the PHASE, which
  // is what misled a live agent. Keep it from coming back.
  assert.doesNotMatch(message, /you are at your active phase/);
});
