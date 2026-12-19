'use strict';

export class CompactCommand {
  static description = 'Manually compact the current session context.';

  constructor(context = {}) {
    this.context = context;
  }

  async execute({ command, args, frame, session, services } = {}) {
    let compactionService = services?.compactionService || services?.context?.require?.('compactionService');
    if (!compactionService)
      throw new Error('/compact requires a compaction service');

    let frameRuntime = services?.frameRuntime || services?.context?.require?.('frameRuntime');
    let entry = frameRuntime?.requireSessionEntry
      ? frameRuntime.requireSessionEntry(frame.sessionID)
      : null;
    let frameEngine = this.context.engine || entry?.frameEngine;
    if (!frameEngine)
      throw new Error('/compact requires an active frame engine');

    // Owner ask (2026-12-19): `/compact <instructions>` — the trailing text is
    // forwarded to the compaction bot, which quotes it verbatim after its
    // standard instructions ("During compaction, please strictly follow these
    // guidelines from the user: ...").
    let instructions = typeof args === 'string' && args.trim() !== '' ? args.trim() : undefined;

    compactionService.startManualCompaction({
      session: session || entry?.session,
      frameEngine,
      triggerFrame: frame,
      services,
      ...(instructions ? { instructions } : {}),
    });

    return {
      status: 'ok',
      message: 'Compaction started.',
      suppressCommandResult: true,
    };
  }
}

