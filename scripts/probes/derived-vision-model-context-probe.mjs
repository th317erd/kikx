'use strict';

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Reachability proof #2 for the derived project Vision (b65812b1).
//
// WHY THIS PROBE EXISTS ON TOP OF derived-vision-reachability-probe.mjs
//   That probe calls `buildStartBrief` directly. Production does not: every
//   provider calls `buildModelMessages` (agent-model-context.mjs), which decides
//   whether Brief A is sent at all (`shouldSendStartBrief`) and where it lands in
//   the message list. A Vision line that `buildStartBrief` can produce but that
//   the model-context path never emits would pass the first probe and reach no
//   model. This probe measures the ARRAY A PROVIDER RECEIVES.
//
// THE ENTRY NAMED
//   src/core/plugins/agent-model-context.mjs -> buildModelMessages(params)
//   src/core/plugins/agent-interface.mjs:424 buildStartBrief() -> the same
//   function, so the brief a provider sees is this brief.
//
// THE NEGATIVE CONTROL, AND WHY IT IS 3bd24304 AND NOT 6b1a4a28
//   Measured, not assumed:
//     git merge-base --is-ancestor b65812b1 6b1a4a28  -> YES
//     git cat-file -e 6b1a4a28:.../project-vision.mjs   -> PRESENT
//   6b1a4a28 is a DESCENDANT of the commit that added the derivation, so it
//   already carries it. A control there would show the derived line in both
//   trees and prove nothing about which tree introduced it. 3bd24304 is the
//   true parent of b65812b1 and carries no project-vision.mjs at all.
//
// Run from the repo root:
//   node scripts/probes/derived-vision-model-context-probe.mjs
// Exit 0 = derived Vision reaches the model messages at HEAD AND is absent at
// the parent, so the probe measures the fix and not the harness.

const REPO = resolve(fileURLToPath(new URL('../../', import.meta.url)));
// Overridable ONLY so the probe can be self-tested: pointing it at a tree that
// already carries the feature must make the control assertions FAIL. If the
// detector fired on everything, a PASS would mean nothing.
const PARENT_SHA = process.env.VISION_PROBE_CONTROL_SHA || '3bd24304';
const AIM_FRAGMENT = 'mimics real human thought';
const DERIVED_PREFIX = 'Vision (derived project vision from docs/vision.md)';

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
  const { buildModelMessages } = await import(`${root}/src/core/plugins/agent-model-context.mjs`);

  class ProbeProvider extends AgentInterface {
    static pluginID = 'probe-provider';
    static displayName = 'Probe Provider';
    static description = 'Provider for the derived-vision model-context probe';
    static configFields = [];
  }

  const pluginRegistry = new PluginRegistry({ logger: { warn() {} } });
  pluginRegistry.registerAgentProvider('probe-provider', ProbeProvider);
  const manager = new AgentManager({ pluginRegistry, agentStore: memoryStore() });

  // A real agent through the real manager, declaring NO Vision.
  const agent = await manager.createAgent({ name: 'NoVision', pluginID: 'probe-provider' });

  // A fresh session object. buildModelMessages keys its "brief already sent"
  // markers off the session object identity (WeakMap), so a new literal is a
  // genuinely first turn for this agent -> shouldSendStartBrief must be true.
  const session = { id: 'probe_session_1', title: 'probe', coordinatorAgentID: agent.id };
  const trigger = { id: 'frame_1', type: 'UserMessage', content: { text: 'What is the Vision?' } };

  const messages = buildModelMessages({
    agent,
    session,
    frames: [ trigger ],
    frame: trigger,
    prompt: 'What is the Vision?',
    services: { pluginRegistry },
  });

  const allText = messages
    .map((message) => (typeof message?.content === 'string' ? message.content : ''))
    .join('\n');

  // The Vision line as it actually appears inside whichever message carries the
  // brief. Brief A is embedded in the final user turn, so scan every message.
  let visionLine = null;
  for (const message of messages) {
    if (typeof message?.content !== 'string')
      continue;
    const hit = message.content.split('\n').find((line) => line.startsWith('Vision (')) ?? null;
    if (hit) { visionLine = hit; break; }
  }

  // Where did it land: system message, history, or the final user turn?
  let landedOn = null;
  for (let i = 0; i < messages.length; i++) {
    const content = typeof messages[i]?.content === 'string' ? messages[i].content : '';
    if (content.includes(DERIVED_PREFIX)) {
      landedOn = i === messages.length - 1 ? `final ${messages[i].role} turn` : `${messages[i].role} #${i}`;
      break;
    }
  }

  return {
    messageCount: messages.length,
    roles: messages.map((message) => message?.role ?? null),
    visionLine,
    landedOn,
    hasDerivedLabel: visionLine !== null && visionLine.startsWith(DERIVED_PREFIX),
    aimPresent: allText.includes(AIM_FRAGMENT),
  };
}

const current = await measure(REPO);

const tmp = mkdtempSync(join(tmpdir(), 'vision-mc-probe-'));
let parent;
try {
  execFileSync('bash', [ '-c', `git -C '${REPO}' archive ${PARENT_SHA} | tar -x -C '${tmp}'` ], { stdio: 'pipe' });
  parent = await measure(tmp);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

function report(label, m) {
  console.log(`\n${label}`);
  console.log('  model messages             :', m.messageCount, JSON.stringify(m.roles));
  console.log('  Vision line in messages    :', JSON.stringify(m.visionLine));
  console.log('  landed on                  :', m.landedOn ?? 'NOT PRESENT');
  console.log('  derived label present      :', m.hasDerivedLabel);
  console.log('  aim sentence present       :', m.aimPresent);
}

const head = execFileSync('git', [ '-C', REPO, 'rev-parse', '--short', 'HEAD' ], { encoding: 'utf8' }).trim();
report(`CURRENT (${head}) — buildModelMessages`, current);
report(`PARENT  (${PARENT_SHA}) — buildModelMessages`, parent);

const failures = [];

if (!current.hasDerivedLabel)
  failures.push('HEAD: the model messages carry no derived project Vision line');
if (!current.aimPresent)
  failures.push('HEAD: the model messages never contain the aim sentence');
if (current.landedOn === null)
  failures.push('HEAD: the derived line exists nowhere in the provider message array');
if (current.landedOn !== null && !current.landedOn.startsWith('final'))
  failures.push(`HEAD: the brief landed as ${current.landedOn}, not the final user turn`);

// Negative control: the parent must NOT already emit this.
if (parent.visionLine !== null)
  failures.push('CONTROL: the parent already carried a Vision line in model messages — probe proves nothing');
if (parent.aimPresent)
  failures.push('CONTROL: the parent already carried the aim sentence — probe proves nothing');

console.log('\n--- verdict ---');
if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL: ${failure}`);
  process.exit(1);
}
console.log('PASS: an agent with no declared Vision receives the derived project Vision');
console.log(`inside the message array a provider is handed, on ${current.landedOn},`);
console.log('and the parent tree emits no such line — so this measures the fix.');
console.log('LIMIT: in-process reachability. It says nothing about a running server;');
console.log('the process serving the owner must be restarted from this checkout.');
