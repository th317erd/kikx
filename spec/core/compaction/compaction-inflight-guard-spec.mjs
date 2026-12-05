'use strict';

// Compaction must not start a second pass while one is already in flight for the
// same session.
//
// MEASURED in the live DB, 2026-12-05 (109 CompactionFrame records):
//
//   108 consecutive same-session gap/duration pairs
//   45 of 108 (42%) OVERLAP: the next compaction STARTED while the previous was
//   still unfinished
//   median compaction duration 681 s (11.4 min); p90 4259 s; max 3,037,167 s
//   3 frames are `running` right now, median age 29 min
//
// Owner's report (screenshot `session-2026-12-05-16-43-13.231.png`) is the same
// event at human scale: two compaction frames 54 s apart in one session,
// "Compacting context (241 frames)" then "(243 frames)", with only TWO new frames
// in between and an Ollama gateway timeout in the gap.
//
// WHY THE EXISTING DEDUPE MISSES IT. `startCompaction` keys its in-flight map on
//
//   `${sessionID}:${boundaryFrameID}`          (compaction-service.mjs:192)
//
// and `boundaryFrameID` is *the last frame that fits the token budget*
// (frame-context-builder.mjs:241). It moves forward whenever frames arrive, so on
// a busy session the key changes on almost every turn and the guard never
// matches. The key is right for its original purpose -- re-entering the SAME
// boundary, which is what `retryCompaction` does -- and wrong for "a compaction is
// already running for this session".
//
// A compaction takes ~11 minutes, so a session that keeps making progress keeps
// re-keying the guard dozens of times inside one pass. Each miss starts another
// full summarisation of overlapping history, and `runCompaction` overwrites one
// compaction frame per pass, so several passes race for the same memory file.
//
// `startManualCompaction` has no dedupe at all: it never touches
// `pendingCompactions`, so a manual compaction during an automatic one always
// doubles up.
//
// These tests drive `startCompaction` directly. It records its in-flight entry
// SYNCHRONOUSLY, so the guard is observable without waiting for any provider
// tick, and the returned promise is a stable identity to compare.

import assert from 'node:assert/strict';
import test from 'node:test';

import { CompactionService } from '../../../src/core/compaction/index.mjs';
import { PluginRegistry, AgentInterface } from '../../../src/core/plugins/index.mjs';
import { FrameEngine } from '../../../src/core/frames/index.mjs';
import { createClock, createIDs, managerFor, userFrame } from './compaction-resilience-fixtures.mjs';

// Records every compactor call, then resolves. A resolved provider keeps these
// tests deterministic while still proving a second pass would issue a second
// provider call.
class CountingProvider extends AgentInterface {
  static pluginID = 'counting';

  ask(_prompt, params = {}) {
    CountingProvider.calls.push({ agentID: params.agent?.id || null });
    return Promise.resolve('compacted summary');
  }
}
CountingProvider.calls = [];

function makeEngine(count) {
  let ids = [];
  for (let i = 1; i <= count; i++)
    ids.push(`msg_${i}`);

  let frameEngine = new FrameEngine({ clock: createClock(), idGenerator: createIDs(ids) });
  let frames = [];
  for (let i = 1; i <= count; i++)
    frames.push(userFrame(`msg_${i}`, `request number ${i}`, i));

  frameEngine.merge(frames, { silent: true });
  return frameEngine;
}

function makeService() {
  CountingProvider.calls = [];
  let pluginRegistry = new PluginRegistry();
  pluginRegistry.registerAgentProvider('counting', CountingProvider);
  let agents = new Map([
    [ 'g1', { id: 'g1', name: 'Counting', pluginID: 'counting', secrets: {}, config: { contextWindowTokens: 200000 }, enabled: true } ],
  ]);
  return new CompactionService({
    pluginRegistry,
    agentManager: managerFor(agents),
    clock: createClock(),
    idGenerator: (() => { let n = 0; return () => `cmp_${++n}`; })(),
    baseReserveTokens: 8000,
    promptReserveTokens: 8000,
    compactionAgentContextTokens: 200000,
    compactionTriggerRatio: 0.3,
    estimateTokens: () => 1000,
    frameRuntime: { emitRuntimeEvent() {} },
  });
}

function session(id = 'ses_1') {
  return { id, participantAgentIDs: [ 'g1' ] };
}

// Two DIFFERENT boundaries for the same session: this is exactly what the
// keyed-on-boundary dedupe cannot see, and what a busy session produces on
// consecutive turns.
function windowA(engine) {
  return {
    frames: [ engine.get('msg_1'), engine.get('msg_2') ],
    startFrameID: 'msg_1',
    boundaryFrameID: 'msg_2',
    boundaryOrder: 2,
    tokens: 2000,
  };
}

function windowB(engine) {
  return {
    frames: [ engine.get('msg_1'), engine.get('msg_2'), engine.get('msg_3') ],
    startFrameID: 'msg_1',
    boundaryFrameID: 'msg_3',
    boundaryOrder: 3,
    tokens: 3000,
  };
}

function startInput(engine, window, sessionID = 'ses_1') {
  return {
    session: session(sessionID),
    frameEngine: engine,
    compactionWindow: window,
    agent: { id: 'g1' },
    services: { calls: [] },
  };
}

test('a second startCompaction for the same session returns the in-flight pass instead of starting a new one', async () => {
  let service = makeService();
  let engine = makeEngine(5);

  // Two different boundaries, same session -- the key differs, the session does
  // not. This is the production shape.
  let first = service.startCompaction(startInput(engine, windowA(engine)));
  let second = service.startCompaction(startInput(engine, windowB(engine)));

  assert.ok(first, 'the first compaction must start');
  assert.equal(
    second,
    first,
    'a session that already has a compaction in flight must be handed THAT pass, not a new one',
  );
  assert.equal(
    service.pendingCompactions.size,
    1,
    `expected 1 in-flight compaction for the session, got ${service.pendingCompactions.size} (${Array.from(service.pendingCompactions.keys()).join(', ')})`,
  );

  await first;
  assert.equal(
    CountingProvider.calls.length,
    1,
    `the summariser must be called once for one in-flight pass, got ${CountingProvider.calls.length}`,
  );
  assert.equal(service.pendingCompactions.size, 0, 'a settled compaction must leave nothing pending');
});

test('the guard is per-session: a different session compacts while the first is in flight', async () => {
  let service = makeService();
  let engineA = makeEngine(5);
  let engineB = makeEngine(5);

  let a = service.startCompaction(startInput(engineA, windowA(engineA), 'ses_a'));
  let b = service.startCompaction(startInput(engineB, windowA(engineB), 'ses_b'));

  assert.ok(a, 'session A must compact');
  assert.ok(b, 'session B must compact');
  assert.notEqual(b, a, 'a guard keyed on session must not serialise across sessions');
  assert.equal(service.pendingCompactions.size, 2, 'both sessions must be in flight');

  await Promise.all([ a, b ]);
  assert.equal(service.pendingCompactions.size, 0);
});

test('the guard clears after a pass settles, so a later turn still compacts', async () => {
  let service = makeService();
  let engine = makeEngine(5);

  let first = service.startCompaction(startInput(engine, windowA(engine)));
  await first;
  assert.equal(service.pendingCompactions.size, 0, 'the guard must not wedge');

  let later = service.startCompaction(startInput(engine, windowB(engine)));
  assert.ok(later, 'a later turn past the trigger must still be able to compact');
  assert.notEqual(later, first, 'a settled pass must not be reused');

  await later;
  assert.equal(
    CountingProvider.calls.length,
    2,
    `expected a fresh summariser call after the first settled, got ${CountingProvider.calls.length}`,
  );
});

test('retryCompaction of the SAME boundary still dedupes onto the in-flight pass', async () => {
  let service = makeService();
  let engine = makeEngine(5);

  let first = service.startCompaction(startInput(engine, windowA(engine)));
  // Same boundary as the in-flight pass: the original keyed behaviour must be
  // preserved, not replaced by the session-wide guard.
  let again = service.startCompaction(startInput(engine, windowA(engine)));

  assert.equal(again, first, 're-entering the same boundary must reuse the in-flight pass');
  assert.equal(service.pendingCompactions.size, 1);

  await first;
});

test('a manual compaction must not double up on an in-flight automatic one', async () => {
  let service = makeService();
  let engine = makeEngine(5);

  let automatic = service.startCompaction(startInput(engine, windowA(engine)));
  assert.ok(automatic, 'automatic compaction must be running');

  let manual = service.startManualCompaction({
    session: session(),
    frameEngine: engine,
    agent: { id: 'g1' },
    services: { calls: [] },
  });

  // A manual pass must not issue a second summariser call over the same history.
  // Without the guard it returns its OWN fresh pass (a different promise) and
  // calls the summariser again; with the guard it hands back the running pass.
  assert.equal(
    manual,
    automatic,
    'a manual compaction must hand back the pass already in flight, not start a second one',
  );
  await Promise.all([ automatic, manual ]);

  // Now that both have settled: one pass was in flight, so exactly one
  // summariser call. Without the guard the manual path issues its own call and
  // this reads 2.
  assert.equal(
    CountingProvider.calls.length,
    1,
    `manual compaction must not issue a second summariser call while one is in flight (got ${CountingProvider.calls.length})`,
  );
  assert.equal(service.pendingSessionCompactions.size, 0, "both passes settled; nothing may stay pending");
});
