'use strict';

// Boot-time orchestration extracted from create-server.mjs (800-line hard
// cap, spec/architecture/source-file-size-spec.mjs): the question-index
// repair schedule is one cohesive seam — construct it, key it on context so
// readiness can await it, and never let a repair failure stop the boot.

import { repairQuestionIndex } from '../core/questions/question-index-repair.mjs';

// The open index and per-agent mirrors are derived caches, and nothing else
// in production rebuilt them: a lost entry was invisible forever because
// `listOpen()` reads the index only. Repair at startup, before the readiness
// gate is allowed to flip, so a probe never observes a half-repaired index.
// Best-effort: a repair failure must not stop the server booting.
export function scheduleQuestionIndexRepair(context, logger) {
  if (context.has('questionIndexRepairPromise'))
    return;

  let questionsStore = context.require('questionsStore');
  context.set('questionIndexRepairPromise', Promise.resolve(
    typeof questionsStore?.readOpenIndex === 'function' && typeof questionsStore?.writeIndexes === 'function'
      ? repairQuestionIndex(questionsStore, { logger })
      : { skipped: true },
  ).then((result) => {
    if (result?.skippedReason === 'scan-returned-nothing')
      logger.warn?.('Kikx skipped ask-user index repair: the scan found no question docs', result);
    else if (result?.repaired > 0)
      logger.warn?.('Kikx repaired the ask-user question index', result);

    return result;
  }).catch((error) => {
    logger.error?.('Kikx ask-user index repair failed', error);
    return { repaired: 0, error };
  }));
}
