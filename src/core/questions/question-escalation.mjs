'use strict';

// Escalation of a coordinator-routed question to the user's Inbox (Owner Vision
// 2026-12-21 R4). Extracted from questions-store.mjs to stay under the 800-line
// hard cap; the store method delegates here.

import { normalizeOptionalString } from './question-fields.mjs';
import {
  assertOpen,
  cloneJSON,
  normalizeRequiredString,
} from './question-doc.mjs';

export async function escalateQuestion(store, questionID, input = {}) {
  let id = normalizeRequiredString(questionID, 'questionID');

  return await store.withLock(id, async () => {
    let question = await store.getQuestion(id);
    assertOpen(question, 'escalated');
    if (question.coordinatorTriage === 'escalated')
      return cloneJSON(question);

    let now = store.clock();
    let updated = {
      ...question,
      coordinatorTriage: 'escalated',
      escalatedAt: question.escalatedAt ?? now,
      escalatedByAgentID: normalizeOptionalString(input.escalatedByAgentID || input.escalated_by_agent_id) || null,
      updatedAt: now,
    };

    await store.aeordb.putFile(store.questionPath(id), updated);
    await store.writeIndexes([ id ], [ question.agentID ]);

    return cloneJSON(updated);
  });
}
