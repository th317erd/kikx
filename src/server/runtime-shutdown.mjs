'use strict';

import { shutdownPlugins } from '../core/plugins/plugin-loader.mjs';
import { SYSTEM_INTERRUPT_TOOL_MESSAGE } from '../core/tools/tool-execution-service.mjs';

export const AGENT_RUN_SHUTDOWN_GRACE_MS = 60_000;
export const TOOL_INFLIGHT_SHUTDOWN_GRACE_MS = 30_000;
export const CHILD_PROCESS_SHUTDOWN_GRACE_MS = 30_000;
export const CHILD_PROCESS_SHUTDOWN_TIMEOUT_MS = 35_000;
// A 1s flush was too short for a busy frame store and dropped composer drafts
// that were already queued when SIGTERM arrived. Flush once before the long
// drains and again after them; the second pass catches writes made during them.
export const RUNTIME_FLUSH_SHUTDOWN_TIMEOUT_MS = 10_000;

export async function shutdownRuntimeServices(server, options = {}) {
  let context = server?.kikxContext;
  if (!context)
    return;

  let logger = options.logger || console;
  let agentRunGraceMS = normalizeTimeout(options.agentRunGraceMS, AGENT_RUN_SHUTDOWN_GRACE_MS);
  let toolInflightGraceMS = normalizeTimeout(options.toolInflightGraceMS, TOOL_INFLIGHT_SHUTDOWN_GRACE_MS);
  let childProcessGraceMS = normalizeTimeout(options.childProcessGraceMS, CHILD_PROCESS_SHUTDOWN_GRACE_MS);
  let childProcessTimeoutMS = normalizeTimeout(options.childProcessTimeoutMS, CHILD_PROCESS_SHUTDOWN_TIMEOUT_MS);
  let flushTimeoutMS = normalizeTimeout(options.flushTimeoutMS, RUNTIME_FLUSH_SHUTDOWN_TIMEOUT_MS);

  let frameRuntime = context.require?.('frameRuntime') || null;
  let shutdownState = context.require?.('toolShutdownState') || null;

  // Stop dispatching new scheduled wakes first: nothing new should start while
  // we drain the turns already in flight.
  try {
    frameRuntime?.stopScheduledFrameWorker?.();
  } catch (error) {
    logger.error?.('Kikx scheduled-frame worker shutdown failed:', error);
  }

  // Wait for active agent turns to finish BEFORE closing tool execution or
  // shutting down managed processes. Active turns must be allowed to finish
  // their current tool and response; interrupting them is what left
  // "Interrupted by system" responses and dead bots after a restart.
  try {
    if (typeof frameRuntime?.waitForAgentRuns === 'function') {
      let result = await frameRuntime.waitForAgentRuns({ timeoutMS: agentRunGraceMS });
      if (result?.timedOut) {
        logger.error?.(`Kikx shutdown left ${result.remaining} active agent run(s) after ${agentRunGraceMS}ms`);
      }
    }
  } catch (error) {
    logger.error?.('Kikx agent-run drain failed:', error);
  }

  // Plugins close their own sockets and timers after active turns have drained,
  // before process exit; a Discord gateway left open holds the process alive
  // past the shutdown deadline.
  try {
    let registry = context.has?.('pluginRegistry')
      ? context.require('pluginRegistry')
      : null;
    if (registry)
      await shutdownPlugins(registry);
  } catch (error) {
    logger.warn?.('Plugin shutdown failed:', error.message);
  }

  // Set the global signal now. Any tool request that has not durably marked
  // itself as started will stay pending for boot recovery instead of starting
  // during shutdown.
  try {
    shutdownState?.begin?.();
  } catch (error) {
    logger.error?.('Kikx tool shutdown signal failed:', error);
  }

  // Capture queued client/draft writes before waiting on long tool and process
  // drains. The final pass below still captures writes made during those drains.
  await flushRuntimeServices(context, 'pre-drain', { timeoutMS: flushTimeoutMS, logger });

  // Start asking managed command children to terminate while we await the
  // in-process tool executions. Both drains share the same wall-clock window.
  let processShutdown = Promise.resolve().then(async () => {
    if (typeof context.require?.('processManager')?.shutdown !== 'function')
      return null;
    return await context.require('processManager').shutdown({
      signal: 'SIGTERM',
      forceSignal: 'SIGKILL',
      forceAfterMS: childProcessGraceMS,
      timeoutMS: childProcessTimeoutMS,
    });
  }).catch((error) => {
    logger.error?.('Kikx process manager shutdown failed:', error);
    return null;
  });

  try {
    let result = shutdownState
      ? await shutdownState.waitForInflight({ timeoutMS: toolInflightGraceMS })
      : { timedOut: false, remaining: [], waitedMS: 0 };
    if (result.timedOut || result.remaining.length > 0) {
      logger.error?.(`Kikx shutdown left ${result.remaining.length} tool call(s) in flight after ${toolInflightGraceMS}ms`);
      let remaining = shutdownState.abandonRemaining?.() || result.remaining;
      await context.require?.('toolExecutor')?.failInterruptedToolCalls?.(remaining, {
        message: SYSTEM_INTERRUPT_TOOL_MESSAGE,
      });
    }
  } catch (error) {
    logger.error?.('Kikx tool-call drain failed:', error);
  }

  try {
    let result = await processShutdown;
    if (result?.remaining > 0)
      logger.error?.(`Kikx shutdown left ${result.remaining} child process(es) running after ${childProcessTimeoutMS}ms`);
  } catch (error) {
    logger.error?.('Kikx child-process drain failed:', error);
  }

  await flushRuntimeServices(context, 'final', { timeoutMS: flushTimeoutMS, logger });

  try {
    context.require?.('frameRuntime')?.disconnect?.();
  } catch (error) {
    logger.error?.('Kikx frame runtime shutdown failed:', error);
  }

  try {
    await context.require?.('db')?.close?.();
  } catch (error) {
    logger.error?.('Kikx database shutdown failed:', error);
  }
}

async function flushRuntimeServices(context, phase, options = {}) {
  let logger = options.logger || console;
  let timeoutMS = normalizeTimeout(options.timeoutMS, RUNTIME_FLUSH_SHUTDOWN_TIMEOUT_MS);
  try {
    await withTimeout(
      context.require?.('frameRouter')?.flush?.({ background: true }),
      timeoutMS,
    );
    await withTimeout(
      context.require?.('frameRuntime')?.frameStore?.flush?.(),
      timeoutMS,
    );
  } catch (error) {
    logger.error?.(`Kikx runtime ${phase} flush failed:`, error);
  }
}

async function withTimeout(promise, timeoutMS) {
  if (!promise)
    return null;

  let timeout;
  return await Promise.race([
    promise,
    new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error(`Timed out after ${timeoutMS}ms`)), timeoutMS);
      timeout.unref?.();
    }),
  ]).finally(() => clearTimeout(timeout));
}

function normalizeTimeout(value, fallback) {
  let number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}
