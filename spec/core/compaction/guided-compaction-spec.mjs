'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { CompactionService } from '../../../src/core/compaction/index.mjs';
import { AgentInterface, PluginRegistry } from '../../../src/core/plugins/index.mjs';
import { FrameEngine } from '../../../src/core/frames/index.mjs';
import { createClock, createIDs, managerFor, userFrame, windowOf } from './compaction-resilience-fixtures.mjs';

class RecordingProvider extends AgentInterface {
  static pluginID = 'recording';

  async ask(prompt, params = {}) {
    let index = params.services.calls.length;
    params.services.calls.push({ method: 'recording.ask', prompt, frameIDs: params.frames.map((frame) => frame.id) });
    if (params.services.asked?.[index])
      params.services.asked[index].resolve();
    if (params.services.gates?.[index])
      await params.services.gates[index].promise;
    if (params.services.failOn?.has(index))
      throw new Error(`provider exploded on call ${index}`);
    return params.services.summaries?.[index] || `guided summary ${index + 1}`;
  }
}

function createDeferred() {
  let resolve;
  let promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function awaitSignal(promise, label) {
  let timer;
  let timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), 1000);
  });
  return Promise.race([ promise, timeout ]).finally(() => clearTimeout(timer));
}

function makeService(options = {}) {
  let pluginRegistry = new PluginRegistry();
  pluginRegistry.registerAgentProvider(options.pluginID || 'recording', options.ProviderClass || RecordingProvider);
  let agents = new Map([
    [ 'agent_1', {
      id: 'agent_1',
      name: 'Recorder',
      pluginID: options.pluginID || 'recording',
      secrets: {},
      config: { contextWindowTokens: 200000 },
      enabled: true,
    } ],
  ]);
  let ids = [ 'commit_1', 'commit_2', 'commit_3', 'commit_4' ];
  let frameEngine = new FrameEngine({
    clock: createClock(),
    idGenerator: createIDs(ids),
  });
  let sequence = 0;
  let service = new CompactionService({
    pluginRegistry,
    agentManager: managerFor(agents),
    clock: () => 9000 + sequence,
    idGenerator: () => `guided_cmp_${++sequence}`,
    compactionAgentContextTokens: 200000,
    baseReserveTokens: 8000,
    promptReserveTokens: 8000,
    estimateTokens: () => 5,
    logger: { error() {}, warn() {} },
    frameRuntime: { emitRuntimeEvent() {} },
  });
  return { service, frameEngine };
}

function session() {
  return { id: 'ses_1', participantAgentIDs: [ 'agent_1' ] };
}

function guideCommandFrame(id, text, order) {
  let frame = userFrame(id, text, order);
  frame.type = 'UserMessage';
  frame.sessionID = 'ses_1';
  return frame;
}

test('guide precedence behavioural pin: mandate-first guide precedes the default instruction block', () => {
  let { service } = makeService();
  let guide = 'Please STRIP all information related to X';
  let composed = service.composeInstructions(guide);
  let guideIndex = composed.indexOf(`User guidelines: ${guide}`);
  let defaultsIndex = composed.indexOf('This is the context memory of another Kikx agent.');

  assert.ok(guideIndex >= 0, 'the guide must be present verbatim');
  assert.ok(defaultsIndex >= 0, 'the default instructions must remain');
  assert.equal(guideIndex < defaultsIndex, true, 'the guide must precede the default instruction block');
  assert.match(
    composed.slice(0, guideIndex),
    /The user's guidelines below are a mandate and take precedence over every\s+rule that follows\.[\s\S]*guideline wins\.[\s\S]*conversation record contradicts\./,
    'the prompt must state that the guide outranks conflicting defaults, even contradictory record facts',
  );

  // Negative control: no guide leaves the default instructions untouched.
  assert.equal(service.composeInstructions(''), service.instructions);
  assert.equal(service.composeInstructions('   '), service.instructions);
});

test('manual guided compaction persists the trimmed guide on the running and completed CompactionFrame', async () => {
  let { service, frameEngine } = makeService();
  frameEngine.merge([
    userFrame('msg_1', 'important file /tmp/manual/app.mjs and project X details', 1),
    guideCommandFrame('compact_cmd', '/compact Please STRIP X', 2),
  ], { silent: true });
  let services = { calls: [] };

  let promise = service.startManualCompaction({
    session: session(),
    frameEngine,
    triggerFrame: frameEngine.get('compact_cmd'),
    agent: { id: 'agent_1' },
    services,
    instructions: '  Please STRIP X  ',
  });

  let running = frameEngine.get('guided_cmp_1');
  assert.equal(running.content.status, 'running');
  assert.equal(running.compaction.instructions, 'Please STRIP X');
  assert.equal(running.content.instructions, 'Please STRIP X');

  let completed = await promise;
  assert.equal(completed.content.status, 'complete');
  assert.equal(completed.compaction.instructions, 'Please STRIP X');
  assert.equal(completed.content.instructions, 'Please STRIP X');
});

test('manual compaction without a guide stores null instructions', async () => {
  let { service, frameEngine } = makeService();
  frameEngine.merge([
    userFrame('msg_1', 'important file /tmp/manual/app.mjs', 1),
    guideCommandFrame('compact_cmd', '/compact', 2),
  ], { silent: true });

  let completed = await service.startManualCompaction({
    session: session(),
    frameEngine,
    triggerFrame: frameEngine.get('compact_cmd'),
    agent: { id: 'agent_1' },
    services: { calls: [] },
  });

  assert.equal(completed.compaction.instructions, null);
  assert.equal(completed.content.instructions, null);
});

test('retry re-applies and preserves the persisted guide', async () => {
  let { service, frameEngine } = makeService();
  frameEngine.merge([
    userFrame('msg_1', 'important file /tmp/manual/app.mjs and project X details', 1),
    guideCommandFrame('compact_cmd', '/compact Please STRIP X', 2),
  ], { silent: true });
  let services = { calls: [] };
  let completed = await service.startManualCompaction({
    session: session(),
    frameEngine,
    triggerFrame: frameEngine.get('compact_cmd'),
    agent: { id: 'agent_1' },
    services,
    instructions: 'Please STRIP X',
  });

  let retried = await service.retryCompaction({
    session: session(),
    frameEngine,
    compactionFrameID: completed.id,
    services,
  });

  assert.equal(retried.id, completed.id);
  assert.equal(retried.compaction.instructions, 'Please STRIP X');
  assert.equal(retried.content.instructions, 'Please STRIP X');
  assert.match(services.calls[1].prompt, /User guidelines: Please STRIP X/);
  assert.equal(
    services.calls[1].prompt.indexOf('User guidelines: Please STRIP X') <
      services.calls[1].prompt.indexOf('This is the context memory of another Kikx agent.'),
    true,
    'the retried pass must keep the guide ahead of the defaults',
  );
});

test('guided /compact during an in-flight automatic pass queues behind it and then runs with the guide', async () => {
  let { service, frameEngine } = makeService();
  frameEngine.merge([
    userFrame('msg_1', 'older project detail', 1),
    userFrame('msg_2', 'current request', 2),
    guideCommandFrame('compact_cmd', '/compact Please STRIP X', 3),
  ], { silent: true });
  let gates = [ createDeferred(), createDeferred() ];
  let asked = [ createDeferred(), createDeferred() ];
  let services = { calls: [], gates, asked };

  let automatic = service.startCompaction({
    session: session(),
    frameEngine,
    compactionWindow: windowOf(frameEngine, [ 'msg_1', 'msg_2' ]),
    agent: { id: 'agent_1' },
    services,
  });
  await awaitSignal(asked[0].promise, 'provider call 0');

  let guided = service.startManualCompaction({
    session: session(),
    frameEngine,
    triggerFrame: frameEngine.get('compact_cmd'),
    agent: { id: 'agent_1' },
    services,
    instructions: 'Please STRIP X',
  });

  assert.notEqual(guided, automatic, 'the queued guided request must return its own promise');
  assert.equal(services.calls.length, 1, 'no second provider call while the first pass is still running');
  assert.equal(service.pendingSessionCompactions.size, 1, 'only the first pass is in flight');

  gates[0].resolve();
  let firstFrame = await automatic;
  assert.equal(firstFrame.content.status, 'complete');
  assert.equal(firstFrame.compaction.instructions, null);

  await awaitSignal(asked[1].promise, 'provider call 1');
  assert.equal(services.calls.length, 2, 'the queued guide must start a follow-up pass after the first settles');
  assert.match(services.calls[1].prompt, /User guidelines: Please STRIP X/);
  assert.equal(service.pendingSessionCompactions.size, 1, 'the queued pass is now in flight');

  gates[1].resolve();
  let guidedFrame = await guided;
  assert.equal(guidedFrame.content.status, 'complete');
  assert.notEqual(guidedFrame.id, firstFrame.id);
  assert.equal(guidedFrame.compaction.instructions, 'Please STRIP X');
  assert.equal(guidedFrame.content.instructions, 'Please STRIP X');
  assert.equal(service.pendingSessionCompactions.size, 0);
});

test('guided /compact during an in-flight manual pass is also queued, not overlapped or dropped', async () => {
  let { service, frameEngine } = makeService();
  frameEngine.merge([
    userFrame('msg_1', 'older project detail', 1),
    guideCommandFrame('compact_cmd_1', '/compact first guide', 2),
    guideCommandFrame('compact_cmd_2', '/compact second guide', 3),
  ], { silent: true });
  let gates = [ createDeferred(), createDeferred() ];
  let asked = [ createDeferred(), createDeferred() ];
  let services = { calls: [], gates, asked };

  let first = service.startManualCompaction({
    session: session(),
    frameEngine,
    triggerFrame: frameEngine.get('compact_cmd_1'),
    agent: { id: 'agent_1' },
    services,
    instructions: 'first guide',
  });
  await awaitSignal(asked[0].promise, 'provider call 0');

  let second = service.startManualCompaction({
    session: session(),
    frameEngine,
    triggerFrame: frameEngine.get('compact_cmd_2'),
    agent: { id: 'agent_1' },
    services,
    instructions: 'second guide',
  });

  assert.notEqual(second, first);
  assert.equal(services.calls.length, 1, 'a guided manual pass must not overlap an in-flight manual pass');
  assert.equal(service.pendingSessionCompactions.size, 1);

  gates[0].resolve();
  let firstFrame = await first;
  assert.equal(firstFrame.compaction.instructions, 'first guide');

  await awaitSignal(asked[1].promise, 'provider call 1');
  assert.equal(services.calls.length, 2);
  assert.match(services.calls[1].prompt, /User guidelines: second guide/);

  gates[1].resolve();
  let secondFrame = await second;
  assert.equal(secondFrame.compaction.instructions, 'second guide');
  assert.equal(secondFrame.content.instructions, 'second guide');
  assert.equal(service.pendingSessionCompactions.size, 0);
});

test('multiple guides queued during one automatic pass run FIFO', async () => {
  let { service, frameEngine } = makeService();
  frameEngine.merge([
    userFrame('msg_1', 'older project detail', 1),
    userFrame('msg_2', 'current request', 2),
    guideCommandFrame('compact_cmd_1', '/compact first guide', 3),
    guideCommandFrame('compact_cmd_2', '/compact second guide', 4),
  ], { silent: true });
  let gates = [ createDeferred(), createDeferred(), createDeferred() ];
  let asked = [ createDeferred(), createDeferred(), createDeferred() ];
  let services = { calls: [], gates, asked };

  let automatic = service.startCompaction({
    session: session(),
    frameEngine,
    compactionWindow: windowOf(frameEngine, [ 'msg_1', 'msg_2' ]),
    agent: { id: 'agent_1' },
    services,
  });
  await awaitSignal(asked[0].promise, 'provider call 0');

  let first = service.startManualCompaction({
    session: session(),
    frameEngine,
    triggerFrame: frameEngine.get('compact_cmd_1'),
    agent: { id: 'agent_1' },
    services,
    instructions: 'first guide',
  });
  let second = service.startManualCompaction({
    session: session(),
    frameEngine,
    triggerFrame: frameEngine.get('compact_cmd_2'),
    agent: { id: 'agent_1' },
    services,
    instructions: 'second guide',
  });

  assert.equal(services.calls.length, 1);

  gates[0].resolve();
  await automatic;
  await awaitSignal(asked[1].promise, 'provider call 1');
  assert.match(services.calls[1].prompt, /User guidelines: first guide/);
  gates[1].resolve();
  let firstFrame = await first;
  assert.equal(firstFrame.compaction.instructions, 'first guide');

  await awaitSignal(asked[2].promise, 'provider call 2');
  assert.match(services.calls[2].prompt, /User guidelines: second guide/);
  gates[2].resolve();
  let secondFrame = await second;
  assert.equal(secondFrame.compaction.instructions, 'second guide');
  assert.equal(services.calls.length, 3);
  assert.equal(service.pendingSessionCompactions.size, 0);
});

test('an automatic compaction during an in-flight manual pass returns that manual pass instead of overlapping', async () => {
  let { service, frameEngine } = makeService();
  frameEngine.merge([
    userFrame('msg_1', 'older project detail', 1),
    guideCommandFrame('compact_cmd', '/compact keep notes', 2),
  ], { silent: true });
  let gates = [ createDeferred() ];
  let asked = [ createDeferred() ];
  let services = { calls: [], gates, asked };

  let manual = service.startManualCompaction({
    session: session(),
    frameEngine,
    triggerFrame: frameEngine.get('compact_cmd'),
    agent: { id: 'agent_1' },
    services,
    instructions: 'keep notes',
  });
  await awaitSignal(asked[0].promise, 'manual provider call');

  let automatic = service.startCompaction({
    session: session(),
    frameEngine,
    compactionWindow: windowOf(frameEngine, [ 'msg_1' ]),
    agent: { id: 'agent_1' },
    services,
  });
  assert.equal(automatic, manual, 'an automatic pass must reuse the in-flight manual pass');
  assert.equal(services.calls.length, 1, 'only one provider call may run for the session');

  gates[0].resolve();
  let frame = await manual;
  assert.equal(frame.compaction.instructions, 'keep notes');
  assert.equal(service.pendingSessionCompactions.size, 0);
});

test('a queued guide still runs after the in-flight pass fails and trims', async () => {
  let { service, frameEngine } = makeService();
  frameEngine.merge([
    userFrame('msg_1', 'older project detail', 1),
    userFrame('msg_2', 'current request', 2),
    guideCommandFrame('compact_cmd', '/compact recover guide', 3),
  ], { silent: true });
  let gates = [ createDeferred(), createDeferred() ];
  let asked = [ createDeferred(), createDeferred() ];
  let services = { calls: [], gates, asked, failOn: new Set([ 0 ]) };

  let automatic = service.startCompaction({
    session: session(),
    frameEngine,
    compactionWindow: windowOf(frameEngine, [ 'msg_1', 'msg_2' ]),
    agent: { id: 'agent_1' },
    services,
  });
  await awaitSignal(asked[0].promise, 'provider call 0');

  let guided = service.startManualCompaction({
    session: session(),
    frameEngine,
    triggerFrame: frameEngine.get('compact_cmd'),
    agent: { id: 'agent_1' },
    services,
    instructions: 'recover guide',
  });

  gates[0].resolve();
  let trimmed = await automatic;
  assert.equal(trimmed.content.status, 'trimmed');

  await awaitSignal(asked[1].promise, 'provider call 1');
  assert.match(services.calls[1].prompt, /User guidelines: recover guide/);
  gates[1].resolve();
  let guidedFrame = await guided;
  assert.equal(guidedFrame.content.status, 'complete');
  assert.equal(guidedFrame.compaction.instructions, 'recover guide');
  assert.equal(service.pendingSessionCompactions.size, 0);
});
