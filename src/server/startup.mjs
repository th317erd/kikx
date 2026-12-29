'use strict';

// Startup failure reporting for the server entry point. A boot failure is a
// startup error, not a programming-error uncaughtException: tag the failing
// stage, log it with that stage named, attempt graceful shutdown, and exit
// non-zero. Kept separate from index.mjs so the path is testable without
// spawning a real process.

export async function startupStage(stage, task) {
  try {
    return await task();
  } catch (error) {
    if (error && typeof error === 'object' && !error.startupStage) {
      try {
        error.startupStage = stage;
      } catch (_error) {
        // Frozen/non-object errors still propagate; the stage falls back below.
      }
    }
    throw error;
  }
}

export async function runStartupMain({
  main,
  logger = console,
  shutdown = async () => {},
  exit = (code) => process.exit(code),
} = {}) {
  try {
    return await main();
  } catch (error) {
    let stage = typeof error?.startupStage === 'string' && error.startupStage.trim() !== ''
      ? error.startupStage
      : 'unknown';
    logger?.error?.(`Kikx failed to start at stage "${stage}":`, error);
    try {
      await shutdown('startup', 1);
    } catch (shutdownError) {
      logger?.error?.('Kikx shutdown failed after startup failure:', shutdownError);
    }
    exit(1);
    return null;
  }
}
