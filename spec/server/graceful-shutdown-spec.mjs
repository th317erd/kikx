'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { SYSTEM_INTERRUPT_TOOL_MESSAGE } from '../../src/core/tools/tool-execution-service.mjs';
import { AGENT_RUN_SHUTDOWN_GRACE_MS, shutdownRuntimeServices } from '../../src/server/runtime-shutdown.mjs';

function createHarness(overrides = {}) {
  let calls = [];
  let failCalls = [];
  let logs = [];
  let services = {
    frameRuntime: {
      stopScheduledFrameWorker() { calls.push('stopScheduledFrameWorker'); },
      async waitForAgentRuns() {
        calls.push('waitForAgentRuns');
        return overrides.agentDrain || { timedOut: false, remaining: 0, waitedMS: 0 };
      },
      disconnect() { calls.push('disconnect'); },
      frameStore: { async flush() { calls.push('frameStore.flush'); } },
    },
    toolShutdownState: {
      begin() { calls.push('begin'); },
      async waitForInflight() {
        calls.push('waitForInflight');
        return overrides.toolDrain || { timedOut: false, remaining: [], waitedMS: 0 };
      },
      abandonRemaining() {
        calls.push('abandonRemaining');
        return overrides.remainingTools || [];
      },
    },
    processManager: {
      async shutdown(options) {
        calls.push({ name: 'processManager.shutdown', options });
        return overrides.processResult || { remaining: 0 };
      },
    },
    frameRouter: { async flush() { calls.push('frameRouter.flush'); } },
    toolExecutor: {
      async failInterruptedToolCalls(remaining, options) {
        failCalls.push({ remaining, options });
        calls.push('failInterruptedToolCalls');
      },
    },
    db: { async close() { calls.push('db.close'); } },
  };
  let context = {
    has: () => false,
    require(name) { return services[name] || null; },
  };
  let logger = {
    log(...args) { logs.push(args.join(' ')); },
    warn(...args) { logs.push(args.join(' ')); },
    error(...args) { logs.push(args.join(' ')); },
  };
  return { server: { kikxContext: context }, calls, failCalls, logs, logger };
}

test('graceful shutdown drains active agent runs before blocking tools and disconnecting', async () => {
  let h = createHarness();
  await shutdownRuntimeServices(h.server, { logger: h.logger, flushTimeoutMS: 100 });

  let order = h.calls.filter((entry) => typeof entry === 'string' || entry.name);
  let names = order.map((entry) => typeof entry === 'string' ? entry : entry.name);
  assert.ok(names.indexOf('stopScheduledFrameWorker') >= 0);
  assert.ok(names.indexOf('waitForAgentRuns') > names.indexOf('stopScheduledFrameWorker'));
  assert.ok(names.indexOf('begin') > names.indexOf('waitForAgentRuns'));
  assert.ok(names.indexOf('waitForInflight') > names.indexOf('begin'));
  assert.ok(names.indexOf('processManager.shutdown') > names.indexOf('begin'));
  assert.ok(names.indexOf('disconnect') > names.indexOf('waitForAgentRuns'));
  assert.equal(names.at(-1), 'db.close');
  assert.equal(h.failCalls.length, 0);
  let processCall = h.calls.find((entry) => entry.name === 'processManager.shutdown');
  assert.equal(processCall.options.signal, 'SIGTERM');
  assert.equal(processCall.options.forceSignal, 'SIGKILL');
});

test('graceful shutdown reports active-run timeout and continues the drain', async () => {
  let h = createHarness({ agentDrain: { timedOut: true, remaining: 2, waitedMS: 30 } });
  await shutdownRuntimeServices(h.server, {
    logger: h.logger,
    agentRunGraceMS: 30,
    flushTimeoutMS: 100,
  });
  assert.ok(h.logs.some((line) => /left 2 active agent run\(s\) after 30ms/.test(line)));
  assert.ok(h.calls.includes('db.close'));
});

test('graceful shutdown fails in-flight tools after the tool deadline', async () => {
  let remaining = [ { frame: { id: 'tool_1' }, toolName: 'exec' } ];
  let h = createHarness({
    toolDrain: { timedOut: true, remaining, waitedMS: 30 },
    remainingTools: remaining,
  });
  await shutdownRuntimeServices(h.server, {
    logger: h.logger,
    toolInflightGraceMS: 30,
    flushTimeoutMS: 100,
  });
  assert.equal(h.failCalls.length, 1);
  assert.deepEqual(h.failCalls[0].remaining, remaining);
  assert.equal(h.failCalls[0].options.message, SYSTEM_INTERRUPT_TOOL_MESSAGE);
  assert.ok(h.logs.some((line) => /left 1 tool call\(s\) in flight after 30ms/.test(line)));
  assert.ok(h.calls.includes('db.close'));
});


test('the default graceful drain gives active agent runs 60 seconds', () => {
  assert.equal(AGENT_RUN_SHUTDOWN_GRACE_MS, 60_000);
});
