'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AGENT_TOOL_DEFINITIONS,
  MAX_END_TURN_SUMMARY_LENGTH,
  REVIEW_ONLY_TOOL_DENYLIST,
} from '../../../src/core/plugins/agent-tool-definitions.mjs';
import {
  createLoopToolDefinitions,
  createLoopTools,
  shouldExposeLoopTool,
} from '../../../src/core/plugins/agent-loop-tools.mjs';
import { createLoopState } from '../../../src/core/plugins/agent-loop-state.mjs';

test('every built-in agent tool definition carries its own help text', () => {
  assert.ok(AGENT_TOOL_DEFINITIONS.length > 0);
  for (let definition of AGENT_TOOL_DEFINITIONS) {
    assert.equal(typeof definition.name, 'string');
    assert.ok(definition.help.trim() !== '', `${definition.name} has help text`);
  }

  let helpDefinition = AGENT_TOOL_DEFINITIONS.find((definition) => definition.name === 'help');
  assert.ok(helpDefinition, 'help tool is defined');
});

test('model-facing tool descriptions carry the communication contract', () => {
  let descriptions = new Map(AGENT_TOOL_DEFINITIONS.map((definition) => [ definition.name, definition.description ]));

  assert.match(descriptions.get('progress'), /before a new phase or related batch/);
  assert.match(descriptions.get('progress'), /after a meaningful result/);
  assert.match(descriptions.get('end-turn'), /REQUIRED short summary of the goals completed/);
  assert.match(descriptions.get('end-turn'), /detail/);
  assert.match(descriptions.get('end-turn'), /nearest coordinator responsible for you is notified/);
  let endTurn = AGENT_TOOL_DEFINITIONS.find((definition) => definition.name === 'end-turn');
  assert.match(
    endTurn.parameters.properties.summary.description,
    /This summary is the first thing the user will see when you end your turn/,
  );
  assert.match(descriptions.get('continue-turn'), /visible progress report/);
});

test('end-turn keeps a goals paragraph before the step bullets and long details expandable', () => {
  let state = createLoopState();
  let tools = createLoopTools(state, { isCoordinator: false });
  let control = tools['end-turn']({
    summary: 'Synced the branch and verified it with the focused spec.\n\n- Synced the branch.\n- Ran the focused spec.',
    details: 'Full evidence:\n\n| Step | Result |\n| --- | --- |\n| fetch | 0 0 |',
  });

  assert.equal(control.type, 'LoopControl');
  assert.equal(control.action, 'finalize');
  // Filter-system §1: the end-turn report IS the Update message — it rides
  // the EndTurnToolFrame type (inbox + agent categories, Update card in the
  // client). content shape is untouched: same summary/details/turnReport.
  assert.equal(state.finalFrame.type, 'EndTurnToolFrame');
  assert.equal(
    state.finalFrame.content.summary,
    'Synced the branch and verified it with the focused spec.\n\n- Synced the branch.\n- Ran the focused spec.',
  );
  assert.doesNotMatch(state.finalFrame.content.summary, /^- Synced the branch and verified/m, 'the goals paragraph stays prose');
  assert.match(state.finalFrame.content.text, /Full evidence/);
  assert.equal(state.finalFrame.content.turnReport, true);
  assert.equal(state.endTurnNotice.summary, 'Synced the branch and verified it with the focused spec.\n\n- Synced the branch.\n- Ran the focused spec.');
  assert.equal(state.endTurnNotice.details, 'Full evidence:\n\n| Step | Result |\n| --- | --- |\n| fetch | 0 0 |');

  let definition = AGENT_TOOL_DEFINITIONS.find((entry) => entry.name === 'end-turn');
  assert.deepEqual(definition.parameters.required, [ 'summary' ]);
  assert.ok(definition.parameters.properties.summary);
  assert.ok(definition.parameters.properties.details);
  assert.equal(definition.parameters.properties.text, undefined);
});

test('a silent end-turn does not queue a coordinator notice', () => {
  let state = createLoopState();
  let tools = createLoopTools(state, { isCoordinator: false });
  tools['end-turn']({});
  assert.equal(state.finalFrame, null);
  assert.equal(state.endTurnNotice, null);
});

test('progress and continue-turn require a mood score', () => {
  let defs = new Map(AGENT_TOOL_DEFINITIONS.map((definition) => [ definition.name, definition ]));
  for (let name of [ 'progress', 'continue-turn' ]) {
    let definition = defs.get(name);
    assert.ok(definition.parameters.required.includes('mood'), `${name} requires mood`);
    assert.ok(definition.parameters.required.includes('moodWord'), `${name} requires moodWord`);
    assert.equal(definition.parameters.properties.moodWord.type, 'string');
    assert.equal(definition.parameters.properties.mood.minimum, -3);
    assert.equal(definition.parameters.properties.mood.maximum, 3);
  }
});

test('the help tool lists all exposed tools with their help', () => {
  let definitions = createLoopToolDefinitions({ isCoordinator: true });
  let names = definitions.map((definition) => definition.name);
  assert.ok(names.includes('help'));

  let tools = createLoopTools(createLoopState(), { isCoordinator: true });
  let listed = tools['help']({});

  assert.equal(listed.type, 'ToolResult');
  assert.equal(listed.action, 'help');
  assert.ok(listed.content.tools.length > 0);
  assert.equal(listed.content.tools.every((tool) => tool.help.trim() !== ''), true);
  assert.ok(listed.content.tools.some((tool) => tool.name === 'help'));
  assert.match(listed.content.text, /- end-turn: /);
});

test('the help tool returns the full help for a single named tool', () => {
  let tools = createLoopTools(createLoopState(), { isCoordinator: true });
  let described = tools['help']({ tool: 'end-turn' });

  assert.equal(described.action, 'help');
  assert.equal(described.content.found, true);
  assert.equal(described.content.tool, 'end-turn');
  assert.match(described.content.help, /when the request is satisfied/);
  assert.equal(described.content.parameters.type, 'object');
  assert.deepEqual(described.content.parameters.required, [ 'summary' ]);
});

test('the help tool fails loud for an unknown tool name', () => {
  let tools = createLoopTools(createLoopState(), { isCoordinator: true });
  let missing = tools['help']({ tool: 'does-not-exist' });

  assert.equal(missing.content.found, false);
  assert.match(missing.content.message, /Unknown tool: does-not-exist/);
  assert.match(missing.content.message, /Available tools: .*end-turn/);
});

test('the help tool includes plugin-registered tools', () => {
  let ToolClass = class {
    static description = 'Echo a value.';
    static help = 'Echo one value back to the caller.';
    static inputSchema = { type: 'object', properties: {}, additionalProperties: false };
  };
  let context = {
    isCoordinator: false,
    pluginRegistry: {
      getTools() {
        return new Map([ [ 'global-echo', ToolClass ] ]);
      },
    },
  };
  let tools = createLoopTools(createLoopState(), context);
  let described = tools['help']({ tool: 'global-echo' });

  assert.equal(described.content.found, true);
  assert.equal(described.content.help, 'Echo one value back to the caller.');
});


test('write tools make an explicit session target part of the model schema', () => {
  let ToolClass = class {
    static description = 'Write into one session.';
    static help = 'Resolve the session id first.';
    static requiresTargetSessionID = true;
    static inputSchema = {
      type: 'object',
      properties: {
        text: { type: 'string' },
      },
      required: [ 'text' ],
      additionalProperties: false,
    };
  };
  let definitions = createLoopToolDefinitions({
    isCoordinator: true,
    session: { id: 'ses_1', generation: 0 },
    pluginRegistry: {
      getTools() {
        return new Map([ [ 'session-message', ToolClass ] ]);
      },
    },
  });
  let definition = definitions.find((entry) => entry.name === 'session-message');
  assert.ok(definition, 'the write tool is exposed');
  assert.deepEqual(definition.parameters.required, [ 'text', 'session_id' ]);
  assert.match(definition.parameters.properties.session_id.description, /Required target Kikx session ID/);
  assert.match(definition.parameters.properties.session_id.description, /session-list/);
});


test('session merge tools are hidden unless the agent is the coordinator', () => {
  for (let name of [ 'session-merge', 'session-merge-status' ]) {
    assert.equal(shouldExposeLoopTool(name, { isCoordinator: false }), false);
    assert.equal(shouldExposeLoopTool(name, { isCoordinator: true }), true);
  }
});

test('script tools follow the noun-first naming convention', () => {
  let names = AGENT_TOOL_DEFINITIONS.map((definition) => definition.name);
  assert.ok(names.includes('script-get'), 'script-get is defined');
  assert.ok(names.includes('script-set'), 'script-set is defined');
  assert.equal(names.includes('set-script'), false, 'the old verb-first name is gone');
  assert.equal(names.includes('list-script'), false, 'the old verb-first name is gone');
  assert.ok(REVIEW_ONLY_TOOL_DENYLIST.has('script-set'));
  assert.equal(REVIEW_ONLY_TOOL_DENYLIST.has('script-get'), false, 'reads stay available to review-only agents');
});

function scriptTestContext(agents = {}) {
  return {
    isCoordinator: false,
    agent: { id: 'self-bot' },
    services: {
      agentManager: {
        async getAgent(id) {
          return agents[id];
        },
      },
    },
  };
}

test('script-get reads your own script when no agent is given', async () => {
  let state = createLoopState();
  let tools = createLoopTools(state, scriptTestContext({
    'self-bot': { id: 'self-bot', name: 'Self', behaviorScript: 'SCRIPT self\nEND' },
  }));

  let result = await tools['script-get']({});
  assert.equal(result.action, 'script-get');
  assert.equal(result.content.agentID, 'self-bot');
  assert.equal(result.content.behaviorScript, 'SCRIPT self\nEND');
  assert.equal(result.content.hasScript, true);
});

test('script-get reads any agent by id without authority checks', async () => {
  let state = createLoopState();
  let tools = createLoopTools(state, scriptTestContext({
    'self-bot': { id: 'self-bot', name: 'Self', behaviorScript: '' },
    'other-bot': { id: 'other-bot', name: 'Other', behaviorScript: 'SCRIPT other\nEND' },
  }));

  let result = await tools['script-get']({ agent: 'other-bot' });
  assert.equal(result.content.agentID, 'other-bot');
  assert.equal(result.content.name, 'Other');
  assert.equal(result.content.behaviorScript, 'SCRIPT other\nEND');
  assert.equal(result.content.hasScript, true);

  let own = await tools['script-get']({});
  assert.equal(own.content.behaviorScript, '');
  assert.equal(own.content.hasScript, false);
});

test('script-get fails clearly for unknown agents and missing targets', async () => {
  let state = createLoopState();
  let tools = createLoopTools(state, scriptTestContext({}));

  await assert.rejects(() => tools['script-get']({ agent: 'ghost' }), /Unknown agent: ghost/);

  let noContext = createLoopTools(createLoopState(), {
    isCoordinator: false,
    services: { agentManager: { async getAgent() { return null; } } },
  });
  await assert.rejects(() => noContext['script-get']({}), /script-get requires an agent id/);
});

test('end-turn refuses an over-long summary and forces the overflow into details', () => {
  let state = createLoopState();
  let tools = createLoopTools(state, { isCoordinator: false });

  // Owner-directed hard cap: summary is the collapsed line the user reads, so it
  // must be a summary, not a book. details is deliberately uncapped.
  let overLong = 'x'.repeat(MAX_END_TURN_SUMMARY_LENGTH + 1);
  assert.throws(
    () => tools['end-turn']({ summary: overLong }),
    (error) => error instanceof TypeError
      && error.message.includes(String(MAX_END_TURN_SUMMARY_LENGTH + 1))
      && error.message.includes(String(MAX_END_TURN_SUMMARY_LENGTH))
      && /details/.test(error.message),
  );
  assert.notEqual(state.finalized, true, 'an over-long summary must not finalize the turn');
  assert.equal(state.finalFrame, null, 'an over-long summary must not produce a frame');
  assert.equal(state.endTurnNotice, null, 'an over-long summary must not queue a notice');

  // Exactly at the cap passes (Markdown included in the count). The cap judges
  // the ARGUMENT, per the owner's directive; a bullet-form summary is stored
  // unchanged by the normalizer, so the visible line is 1024 here.
  let atCap = '- ' + 'y'.repeat(MAX_END_TURN_SUMMARY_LENGTH - 2);
  let allowed = tools['end-turn']({ summary: atCap, details: 'z'.repeat(MAX_END_TURN_SUMMARY_LENGTH * 4) });
  assert.equal(allowed.action, 'finalize');
  assert.equal(state.finalized, true);
  assert.equal(state.finalFrame.content.summary.length, MAX_END_TURN_SUMMARY_LENGTH);
  assert.ok(state.finalFrame.content.details.length > MAX_END_TURN_SUMMARY_LENGTH, 'details stays uncapped');

  // The model-facing schema carries the same number.
  let definition = AGENT_TOOL_DEFINITIONS.find((entry) => entry.name === 'end-turn');
  assert.equal(definition.parameters.properties.summary.maxLength, MAX_END_TURN_SUMMARY_LENGTH);
  assert.equal(definition.parameters.properties.summary.type, 'string');
  assert.equal(definition.parameters.properties.details.maxLength, undefined);
  assert.match(definition.parameters.properties.summary.description, /1024/);
});

test('P5(c): end-turn refuses a scripted agent with the §12.1 message', () => {
  let state = createLoopState();
  let tools = createLoopTools(state, {
    agent: { id: 'a1', behaviorScript: 'SCRIPT coordinator_v6 ... END', behaviorScriptPC: { phase: '4_implement', lap: 1 } },
    isCoordinator: false,
  });
  assert.throws(
    () => tools['end-turn']({}),
    (error) => error instanceof TypeError
      && /not complete/i.test(error.message)
      && /4_implement/.test(error.message)
      && /question-create/.test(error.message),
  );
  assert.notEqual(state.finalized, true, 'a refused end-turn must not finalize the state');
});

test('P5(c): end-turn passes for unscripted agents and for permitted exits', () => {
  let state = createLoopState();
  let tools = createLoopTools(state, { isCoordinator: false });
  let result = tools['end-turn']({ text: 'bye' });
  assert.ok(result, 'unscripted end-turn must succeed');
  assert.equal(state.finalized, true);

  let scriptedState = createLoopState();
  let scriptedTools = createLoopTools(scriptedState, {
    agent: { id: 'a1', behaviorScript: 'SCRIPT v6 ... END', behaviorScriptPC: { phase: '4_implement', lap: 1 } },
    isCoordinator: false,
  });
  let blocked = scriptedTools['end-turn']({ reason: 'blocked', text: 'waiting on upstream' });
  assert.ok(blocked, 'blocked must remain a permitted exit');
  assert.equal(scriptedState.finalized, true);
});

// --- Invocation coverage for the self-record handlers -----------------------
//
// These three were built, graded, advertised to the model and NEVER invoked in
// this lane. That gap is not hypothetical: splitting `agent-loop-tools.mjs`
// orphaned `resolveFrameEngine`/`resolveClock` inside `recordAgentProgress`, and
// 217/217 stayed green here while the wider unit lane went red. A handler that
// is only ever CONSTRUCTED is untested, however many times it is listed.
//
// The wrappers are `async`, so every call here is awaited -- the first draft of
// these tests asserted against an unawaited promise and "passed" nothing.
//
// Stubs mirror the REAL collaborator contracts (`merge([frame], meta)`,
// `updateAgentScript(agentID, script, { ir, compiledAt })`), so a handler that
// drifts from its neighbours fails here, not only one that throws.

function progressTestContext() {
  let merged = [];
  return {
    merged,
    context: {
      isCoordinator: false,
      agent: { id: 'self-bot', name: 'Self Bot' },
      session: { id: 'ses_progress' },
      frame: { id: 'msg_1', sessionID: 'ses_progress' },
      responseFrameID: 'resp_1',
      services: {
        frameEngine: {
          idGenerator: (() => { let n = 0; return () => `frame_${++n}`; })(),
          get: () => null,
          merge(frames, meta) { merged.push({ frames, meta }); },
        },
        clock: () => 1_000_000,
      },
    },
  };
}

test('progress actually writes an AgentProgress frame through the frame engine', async () => {
  let { merged, context } = progressTestContext();
  let tools = createLoopTools(createLoopState(), context);

  let result = await tools['progress']({
    text: 'Halfway through the change.',
    summary: 'Halfway: the change is in flight.',
    mood: 1,
    moodWord: 'Focused',
  });

  assert.equal(result.action, 'progress');
  assert.equal(result.content.visible, true, 'a real progress report must be visible');
  // Owner ruling 2026-12-06: the collapsed line of an Update is the agent's
  // OWN compressed summary — the tool must carry it onto the frame.
  assert.equal(merged[0].frames[0].content.summary, 'Halfway: the change is in flight.',
    'the agent-provided summary rides the frame verbatim');

  // The point of the test: the frame reached the ENGINE, not just the return value.
  assert.equal(merged.length, 1, 'progress must persist through frameEngine.merge');
  let frame = merged[0].frames[0];
  assert.equal(frame.type, 'AgentProgress');
  assert.equal(frame.content.text, 'Halfway through the change.');
  assert.equal(frame.content.mood, 1);
  assert.equal(frame.content.moodWord, 'Focused');
  assert.equal(frame.sessionID, 'ses_progress');
  assert.equal(frame.authorID, 'self-bot');
  assert.equal(frame.hidden, false, 'a progress frame the user cannot see is not a progress report');
  assert.equal(result.content.frameID, frame.id);
  assert.deepEqual(merged[0].meta, { authorType: 'agent', authorID: 'self-bot' });
});

test('progress degrades to an invisible result when it has no frame engine', async () => {
  // The documented fallback: no engine means no frame, and the result says so
  // rather than silently pretending the report was published.
  let tools = createLoopTools(createLoopState(), {
    isCoordinator: false,
    agent: { id: 'self-bot' },
    session: { id: 'ses_progress' },
  });

  let result = await tools['progress']({ text: 'Nothing to attach.', mood: 0, moodWord: 'Meh' });
  assert.equal(result.content.visible, false);
  assert.equal(result.content.frameID, undefined, 'no engine must mean no frame id is invented');
});

test('set-character writes the persona through the agent manager', async () => {
  let seen = null;
  let tools = createLoopTools(createLoopState(), {
    isCoordinator: false,
    agent: { id: 'self-bot' },
    services: {
      agentManager: {
        async updateAgentCharacter(agentID, character, compressedCharacter) {
          seen = { agentID, character, compressedCharacter };
          return { id: agentID, character };
        },
      },
    },
  });

  let result = await tools['set-character']({ character: 'A careful engineer.', compressedCharacter: 'Careful engineer.' });

  assert.equal(result.action, 'set-character');
  assert.deepEqual(seen, {
    agentID: 'self-bot',
    character: 'A careful engineer.',
    compressedCharacter: 'Careful engineer.',
  });
});

test('script-set compiles and persists an authored script through the agent manager', async () => {
  // The source is validated as real AGIS before it is stored -- a script that
  // merely parses but declares no phase is refused, which is the trap the
  // handler's own comment describes. So this uses a genuinely valid script.
  let seen = null;
  let tools = createLoopTools(createLoopState(), {
    isCoordinator: false,
    agent: { id: 'self-bot' },
    services: {
      agentManager: {
        async updateAgentScript(agentID, script, options) {
          seen = { agentID, script, options };
          return { id: agentID, behaviorScript: script, behaviorScriptIR: null };
        },
      },
    },
  });

  // The SAME compilable fixture `script-set-compile-spec.mjs` uses. Hand-writing
  // AGIS here was a mistake: `goto` is not a bare statement, it lives inside a
  // `branch`, and the compiler rightly refused my first attempt.
  let source = `SCRIPT authored_by_agent

>>>Work the list; each turn reads the focus.<<<

phase 1_assign {
  >>>Create the todos this stroke needs.<<<
  branch {
    "Focus is assign" -> goto 1_assign
    "Focus is something else" -> goto 2_monitor
  }
}

phase 2_monitor {
  >>>Measure the workers.<<<
  branch {
    "Focus is monitor" -> goto 2_monitor
    "Focus is something else" -> goto 1_assign
  }
}
`;
  let result = await tools['script-set']({ behaviorScript: source });

  assert.ok(seen, 'the handler must reach agentManager.updateAgentScript');
  assert.equal(seen.agentID, 'self-bot');
  assert.equal(result.action, 'script-set');
  assert.equal(result.content.agentID, 'self-bot');
  assert.ok(result.content.behaviorScriptIR ?? result.content.irValidated,
    'a stored script must carry proof it compiled, not just the text');
});

test('the self-record handlers fail loudly on bad arguments', async () => {
  // Unhappy paths: a model can reach these, so a bad argument must throw rather
  // than persist something half-written.
  let tools = createLoopTools(createLoopState(), {
    isCoordinator: false,
    agent: { id: 'self-bot' },
    services: {
      agentManager: {
        async updateAgentCharacter() { return {}; },
        async updateAgentScript() { return {}; },
      },
    },
  });

  await assert.rejects(
    () => tools['set-character']({ character: 'ok', compressedCharacter: 'x'.repeat(10_000) }),
    /compressedCharacter must be/,
  );
  await assert.rejects(() => tools['script-set']({}), /script-set requires behaviorScript/);
  // A script that is not valid AGIS must be refused, not stored.
  await assert.rejects(() => tools['script-set']({ behaviorScript: 'not a script' }), /could not be compiled/);
  await assert.rejects(() => tools['progress']({}), /text/);
});
