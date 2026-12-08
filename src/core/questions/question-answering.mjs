'use strict';

// Answer recording, extracted from questions-store.mjs when the file crossed
// the 800-line hard cap (spec 21 added the acknowledged_at write). The store
// method delegates here; behaviour is byte-identical to the in-class original.

import {
  AGENT_ANSWER_SOURCE,
  USER_ANSWER_SOURCE,
  normalizeAnswerText,
  normalizeOptionalString,
  normalizeWakeSuppressed,
} from './question-fields.mjs';
import {
  assertOpen,
  cloneJSON,
  normalizeRequiredString,
} from './question-doc.mjs';

export async function answerQuestion(store, questionID, input = {}) {
  let id = normalizeRequiredString(questionID, 'questionID');
  let answer = normalizeAnswerText(input.answer);

  return await store.withLock(id, async () => {
    let question = await store.getQuestion(id);
    // Owner rule 4 (rework #4, 2026-12-08): posting an answer is ALWAYS
    // allowed — even when one has already been posted (default, agent, or
    // user). The terminal 409 (`assertOpen`) is retired for answers; only a
    // DELETED question still refuses.
    if (question.deleted)
      assertOpen(question, 'answered');

    let now = store.clock();
    let answerSource = normalizeOptionalString(input.answerSource || input.answer_source) === AGENT_ANSWER_SOURCE
      ? AGENT_ANSWER_SOURCE
      : USER_ANSWER_SOURCE;
    let updated = {
      ...question,
      status: 'answered',
      answer,
      // Provenance, written at last. Without it a stored human answer and an
      // unanswered question look identical, so nothing downstream can tell
      // "a person replied" from "nobody ever did", which is the whole basis
      // of the revision path (only a 'default' answer may be overridden).
      answerSource,
      answeredAt: now,
      // Spec 21 (filter-system §3): answering is a qualifying action
      // (Respond) — the acknowledgment timestamp appears at the answer
      // moment; rendering/reading never sets it.
      acknowledgedAt: now,
      answeredByUserID: answerSource === USER_ANSWER_SOURCE
        ? (normalizeOptionalString(input.userID || input.user_id) || null)
        : null,
      answeredByAgentID: answerSource === AGENT_ANSWER_SOURCE
        ? (normalizeOptionalString(input.answeredByAgentID || input.answered_by_agent_id) || null)
        : null,
      answerFrameID: normalizeOptionalString(input.answerFrameID || input.answer_frame_id) || null,
      // Owner rule 4: how many times an answer has been POSTED (never an
      // edit — each post replaces the stored text and re-wakes the agent).
      // 2+ marks a re-post, which prefixes the agent prompt with the fixed
      // "updated their response" wrapper (buildAnswerPromptText).
      answerPostCount: (question.status === 'answered' || (question.answer != null && question.answer !== ''))
        ? (Number.isInteger(question.answerPostCount) ? question.answerPostCount + 1 : 2)
        : 1,
      // Sticky once set. The only write that can follow an answer is
      // `reviseAnswer`, and that one happens exclusively when a DEFAULT
      // answered and a person has since contradicted it. A dismissal can
      // never be revised: `isRevisableDefaultAnswer` requires
      // `answerSource === 'default'`. So a re-read of the doc still always
      // agrees with the fact that no wake was ever sent for the dismissal.
      wakeSuppressed: normalizeWakeSuppressed(input.wakeSuppressed) || question.wakeSuppressed === true,
      updatedAt: now,
    };

    await store.aeordb.putFile(store.questionPath(id), updated);
    await store.writeIndexes([ id ], [ question.agentID ]);

    return cloneJSON(updated);
  });
}
