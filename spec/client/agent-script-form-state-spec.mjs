'use strict';

// Owner Vision 2026-12-21 (§3.1.1): Agentic Script Select Box + Textarea on the
// Agent Create/Edit form. Select Box ONLY copies template source into the
// Textarea; the Textarea is the source of truth. Built-ins from code always
// exist; Copy-from-Agent entries are snapshots and exclude the agent being
// edited. The Coordinator checkbox swaps an untouched role default only.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { installDom } = await import('./support/mini-dom.mjs');
const { document } = installDom();

const stateMod = await import('../../src/client/state/kikx-state.mjs');
const { buildAgentScriptSection } = await import('../../src/client/components/agent-script-form.mjs');

const COORDINATOR_SOURCE = 'SCRIPT coordinator_default\n\nphase 1_set_vision {\n  >>>c<<<\n  branch { "go" -> goto 2_plan_mission }\n}\nphase 2_plan_mission {\n  >>>p<<<\n  branch { "go" -> goto 1_set_vision }\n}\nEND\n';
const WORKER_SOURCE = 'SCRIPT worker_default\n\nphase 1_plan {\n  >>>w<<<\n  branch { "go" -> goto 2_work }\n}\nphase 2_work {\n  >>>x<<<\n  branch { "go" -> goto 1_plan }\n}\nEND\n';
const COPY_SOURCE = 'SCRIPT copied\n\nphase 1_copy {\n  >>>copy<<<\n  branch { "go" -> goto 1_copy }\n}\nEND\n';

function createState(overrides = {}) {
  let state = {
    agentProviders: [],
    agentTagDefinitions: [],
    agentFormMode: 'create',
    editingAgentID: '',
    agentFormName: '',
    agentFormPluginID: '',
    agentFormIsCoordinator: false,
    agentFormBehaviorScript: '',
    agentFormScriptOrigin: '',
    agentFormConfig: {},
    agentFormSecrets: {},
    agentFormTags: {},
    agentFormErrors: {},
    agentScriptBuiltIns: [
      { id: 'builtin:coordinator', role: 'coordinator', templateID: 'coordinator-default', label: 'Kikx Built-in: Coordinator', source: COORDINATOR_SOURCE },
      { id: 'builtin:worker', role: 'worker', templateID: 'worker-default', label: 'Kikx Built-in: Worker', source: WORKER_SOURCE },
    ],
    agentScriptFromAgents: [
      { agentID: 'agent_a', name: 'Alpha', label: 'Copy from Agent: Alpha', source: COPY_SOURCE },
      { agentID: 'agent_b', name: 'Beta', label: 'Copy from Agent: Beta', source: 'SCRIPT beta\n\nphase 1_b {\n  >>>b<<<\n  branch { "go" -> goto 1_b }\n}\nEND\n' },
    ],
    agentScriptOptionsLoaded: true,
    ...overrides,
  };
  return state;
}

test('Select options are the two built-ins from code plus copy-from-agent entries', () => {
  let state = createState();
  let options = stateMod.agentFormScriptOptions(state);
  assert.deepEqual(options.map((entry) => entry.label), [
    'Kikx Built-in: Coordinator',
    'Kikx Built-in: Worker',
    'Copy from Agent: Alpha',
    'Copy from Agent: Beta',
  ]);
  assert.deepEqual(options.map((entry) => entry.id), [
    'builtin:coordinator',
    'builtin:worker',
    'agent:agent_a',
    'agent:agent_b',
  ]);
});

test('editing an agent excludes that agent from the copy-from list but keeps built-ins', () => {
  let state = createState({ agentFormMode: 'edit', editingAgentID: 'agent_a' });
  let options = stateMod.agentFormScriptOptions(state);
  assert.deepEqual(options.map((entry) => entry.label), [
    'Kikx Built-in: Coordinator',
    'Kikx Built-in: Worker',
    'Copy from Agent: Beta',
  ]);
});

test('resetAgentForm prefills the Worker built-in by default', () => {
  let state = createState();
  stateMod.resetAgentForm(state);
  assert.equal(state.agentFormIsCoordinator, false);
  assert.equal(state.agentFormBehaviorScript, WORKER_SOURCE);
  assert.equal(state.agentFormScriptOrigin, 'default-worker');
  assert.equal(stateMod.agentFormScriptSelection(state), 'builtin:worker');
});

test('the Coordinator checkbox swaps an untouched default between Coordinator and Worker', () => {
  let state = createState();
  stateMod.resetAgentForm(state);

  assert.equal(stateMod.toggleAgentFormCoordinator(true, state), true);
  assert.equal(state.agentFormIsCoordinator, true);
  assert.equal(state.agentFormBehaviorScript, COORDINATOR_SOURCE);
  assert.equal(state.agentFormScriptOrigin, 'default-coordinator');
  assert.equal(stateMod.agentFormScriptSelection(state), 'builtin:coordinator');

  assert.equal(stateMod.toggleAgentFormCoordinator(false, state), true);
  assert.equal(state.agentFormBehaviorScript, WORKER_SOURCE);
  assert.equal(state.agentFormScriptOrigin, 'default-worker');
  assert.equal(stateMod.agentFormScriptSelection(state), 'builtin:worker');
});

test('the Coordinator checkbox never overwrites a custom or cleared script', () => {
  let custom = createState({
    agentFormBehaviorScript: 'SCRIPT mine\n\nphase 1_own {\n  >>>mine<<<\n  branch { "go" -> goto 1_own }\n}\nEND\n',
    agentFormScriptOrigin: 'custom',
  });
  assert.equal(stateMod.toggleAgentFormCoordinator(true, custom), false);
  assert.equal(custom.agentFormIsCoordinator, true);
  assert.match(custom.agentFormBehaviorScript, /SCRIPT mine/);
  assert.equal(custom.agentFormScriptOrigin, 'custom');

  let cleared = createState({ agentFormBehaviorScript: '', agentFormScriptOrigin: 'none' });
  assert.equal(stateMod.toggleAgentFormCoordinator(true, cleared), false);
  assert.equal(cleared.agentFormBehaviorScript, '');
  assert.equal(cleared.agentFormScriptOrigin, 'none');
});

test('selecting a built-in copies its source into the textarea (textarea is the truth)', () => {
  let state = createState();
  stateMod.resetAgentForm(state);

  assert.equal(stateMod.selectAgentFormScriptTemplate('builtin:coordinator', state), true);
  assert.equal(state.agentFormBehaviorScript, COORDINATOR_SOURCE);
  assert.equal(state.agentFormScriptOrigin, 'default-coordinator');

  assert.equal(stateMod.selectAgentFormScriptTemplate('agent:agent_a', state), true);
  assert.equal(state.agentFormBehaviorScript, COPY_SOURCE);
  assert.equal(state.agentFormScriptOrigin, 'custom');
  assert.equal(stateMod.agentFormScriptSelection(state), 'agent:agent_a');

  // Editing the textarea invalidates the template match -> Custom.
  stateMod.setAgentFormBehaviorScript(`${COPY_SOURCE}// edited\n`, state);
  assert.equal(stateMod.agentFormScriptSelection(state), 'custom');
  assert.equal(state.agentFormScriptOrigin, 'custom');

  // Custom selection value is a no-op.
  assert.equal(stateMod.selectAgentFormScriptTemplate('custom', state), false);
});

test('setAgentFormFromAgent loads the stored script and origin into the form', () => {
  let state = createState();
  stateMod.setAgentFormFromAgent({
    id: 'agent_x',
    name: 'X',
    pluginID: 'test',
    behaviorScript: COPY_SOURCE,
    behaviorScriptOrigin: 'custom',
    isCoordinator: true,
    config: {},
  }, state);
  assert.equal(state.agentFormMode, 'edit');
  assert.equal(state.agentFormIsCoordinator, true);
  assert.equal(state.agentFormBehaviorScript, COPY_SOURCE);
  assert.equal(state.agentFormScriptOrigin, 'custom');
  assert.equal(stateMod.agentFormScriptSelection(state), 'agent:agent_a');
});

test('buildAgentScriptSection renders a Select Box above a Textarea with the current source', () => {
  let state = createState({
    agentFormBehaviorScript: WORKER_SOURCE,
    agentFormScriptOrigin: 'default-worker',
  });
  let app = { _state: state };
  let nodes = buildAgentScriptSection(app).map((node) => node.build(document));
  assert.equal(nodes.length, 3);
  assert.equal(nodes[0].tagName, 'LABEL');
  assert.equal(String(nodes[0].textContent).trim(), 'Agentic Script');
  let select = nodes[1];
  assert.equal(select.tagName.toLowerCase(), 'aeor-select');
  assert.equal(select.getAttribute('name'), 'agentScriptTemplate');
  assert.ok(select.querySelectorAll('option').some((option) => String(option.textContent).includes('Kikx Built-in: Coordinator')));
  assert.ok(select.querySelectorAll('option').some((option) => String(option.textContent).includes('Copy from Agent: Alpha')));
  let area = nodes[2];
  assert.equal(area.tagName.toLowerCase(), 'textarea');
  assert.equal(area.getAttribute('name'), 'behaviorScript');
  assert.equal(area.textContent, WORKER_SOURCE);
});
