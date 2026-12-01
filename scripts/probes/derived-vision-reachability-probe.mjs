'use strict';

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Reachability proof for the derived project Vision (b65812b1).
//
// WHAT THE COMMIT CLAIMS
//   "An empty `vision` field derives docs/vision.md: the start brief carries the
//    project Vision labelled as derived, so a scripted agent whose phase asks
//    'is the Vision fully met?' always has something to answer against."
//   "...and coordinator-default is the designated default template."
//
// WHAT WOULD NOT BE EVIDENCE
//   A spec that imports buildStartBrief directly and hands it a hand-built
//   `{ agent: {...} }` literal. That proves the function's branch, not that a
//   real agent created through AgentManager reaches it. So this probe creates
//   agents through the real manager with the real store contract, and reads the
//   brief the brief template composes for them.
//
// THE NEGATIVE CONTROL (the part that makes the rest count)
//   The same questions are asked of the parent tree (3bd24304) extracted via
//   `git archive`. If the parent also carried the Vision line, or already
//   registered a default template, this probe would be measuring the harness.
//   It does not: the parent produces no Vision line at all.
//
// Run from the repo root:  node scripts/probes/derived-vision-reachability-probe.mjs
// Exit 0 = fix present AND parent absent.

const REPO = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const PARENT_SHA = '3bd24304';

function memoryStore() {
  let agents = new Map();
  return {
    async createAgent(input) {
      let id = `agent_${agents.size + 1}`;
      let agent = { id, enabled: true, createdAt: 1, updatedAt: 1, ...input };
      agents.set(id, agent);
      return agent;
    },
    async getAgent(id) { return agents.get(id); },
    async updateAgent(id, patch) {
      let agent = agents.get(id);
      Object.assign(agent, patch, { updatedAt: 2 });
      return agent;
    },
    async listAgents() { return [ ...agents.values() ]; },
  };
}

async function measure(root) {
  const { AgentManager } = await import(`${root}/src/core/agents/agent-manager.mjs`);
  const { AgentInterface, PluginRegistry } = await import(`${root}/src/core/plugins/index.mjs`);
  const briefTemplate = await import(`${root}/src/core/plugins/agent-brief-template.mjs`);
  const registry = await import(`${root}/src/core/scripts/script-registry.mjs`);

  class ProbeProvider extends AgentInterface {
    static pluginID = 'probe-provider';
    static displayName = 'Probe Provider';
    static description = 'Provider for the derived-vision reachability probe';
    static configFields = [];
  }

  const pluginRegistry = new PluginRegistry({ logger: { warn() {} } });
  pluginRegistry.registerAgentProvider('probe-provider', ProbeProvider);
  const manager = new AgentManager({ pluginRegistry, agentStore: memoryStore() });

  // (1) A real agent that declares NO Vision.
  const bare = await manager.createAgent({ name: 'NoVision', pluginID: 'probe-provider' });
  const bareBrief = briefTemplate.buildStartBrief({
    agent: bare,
    pluginRegistry: { listPromptSections: () => [] },
  }).text;
  const bareVisionLine = bareBrief.split('\n').find((line) => line.startsWith('Vision (')) ?? null;

  // (2) A real agent that declares one — the override must still win.
  const declared = await manager.createAgent({
    name: 'DeclaredVision',
    pluginID: 'probe-provider',
    vision: 'Ship the shop installer.',
  });
  const declaredBrief = briefTemplate.buildStartBrief({
    agent: declared,
    pluginRegistry: { listPromptSections: () => [] },
  }).text;
  const declaredVisionLine = declaredBrief.split('\n').find((line) => line.startsWith('Vision (')) ?? null;

  // (3) The default coordinator designation, if this tree has one at all.
  const ids = registry.listBehaviorScripts().map((entry) => entry.id);
  const constant = 'DEFAULT_BEHAVIOR_SCRIPT_ID' in registry ? registry.DEFAULT_BEHAVIOR_SCRIPT_ID : null;

  return {
    bareVisionLine,
    declaredVisionLine,
    declaredLeaksDerivedAim: declaredBrief.includes('mimics real human thought'),
    hasDerivedLabel: bareVisionLine !== null && bareVisionLine.startsWith('Vision (derived project vision from docs/vision.md)'),
    aimPresent: bareBrief.includes('mimics real human thought'),
    constant,
    hasDefaultTemplate: ids.includes('coordinator-default'),
    ids,
  };
}

const current = await measure(REPO);

const tmp = mkdtempSync(join(tmpdir(), 'vision-probe-'));
let parent;
try {
  execFileSync('bash', [ '-c', `git -C '${REPO}' archive ${PARENT_SHA} | tar -x -C '${tmp}'` ], { stdio: 'pipe' });
  parent = await measure(tmp);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

function report(label, m) {
  console.log(`\n${label}`);
  console.log('  no declared Vision -> line :', JSON.stringify(m.bareVisionLine));
  console.log('  declared Vision    -> line :', JSON.stringify(m.declaredVisionLine));
  console.log('  derived label present      :', m.hasDerivedLabel);
  console.log('  aim sentence present       :', m.aimPresent);
  console.log('  DEFAULT_BEHAVIOR_SCRIPT_ID :', m.constant ?? 'ABSENT');
  console.log('  coordinator-default shipped:', m.hasDefaultTemplate);
}

report(`CURRENT (${execFileSync('git', [ '-C', REPO, 'rev-parse', '--short', 'HEAD' ], { encoding: 'utf8' }).trim()})`, current);
report(`PARENT  (${PARENT_SHA})`, parent);

const failures = [];

// Fix present at HEAD.
if (!current.hasDerivedLabel) failures.push('HEAD: an agent with no Vision did not get the derived project Vision line');
if (!current.aimPresent) failures.push('HEAD: the derived line does not carry the aim sentence');
if (current.declaredVisionLine !== 'Vision (the whole project): Ship the shop installer.')
  failures.push(`HEAD: a declared Vision did not win cleanly (got ${JSON.stringify(current.declaredVisionLine)})`);
if (current.declaredLeaksDerivedAim) failures.push('HEAD: the derived aim leaked over a declared Vision');
if (current.constant !== 'coordinator-default') failures.push(`HEAD: default template constant is ${JSON.stringify(current.constant)}`);
if (!current.hasDefaultTemplate) failures.push('HEAD: coordinator-default is not registered');

// Negative control: the parent must NOT already show any of this.
if (parent.bareVisionLine !== null) failures.push('CONTROL: the parent already carried a Vision line for an undeclared agent — probe proves nothing');
if (parent.constant !== null) failures.push('CONTROL: the parent already had DEFAULT_BEHAVIOR_SCRIPT_ID — probe proves nothing');
if (parent.hasDefaultTemplate) failures.push('CONTROL: the parent already registered coordinator-default — probe proves nothing');

console.log('\n--- verdict ---');
if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL: ${failure}`);
  process.exit(1);
}
console.log('PASS: the derived Vision and the default coordinator exist at HEAD and are');
console.log('absent at the parent, so this probe measures the fix and not the harness.');
console.log('LIMIT: unit-level reachability only. It says nothing about a live server;');
console.log('the running process must be restarted from this checkout to serve it.');
