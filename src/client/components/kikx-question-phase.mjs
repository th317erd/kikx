/**
 * The answer PHASE of a question row and what an answer looks like once it is
 * sent.
 *
 * Extracted from `kikx-question-frame.mjs` (AGENTS.md: 800 lines is a hard
 * limit; that file was at 818 after the render-mutate merge). These four
 * concerns are cohesive on their own terms: they are about the row's state
 * machine and its receipt painting, not about building the row. The frame
 * keeps one delegating method per export so its own surface is unchanged —
 * `_setPhase`, `_showSent`, `_removeAnswerForm`, `_answeredBlockNode` and
 * `_defaultReceiptNode` are still the names the frame and its specs use.
 *
 * Nothing here reaches into the frame's private state beyond the documented
 * fields (`_vocab`, `_submitNode`, `_inputNode`, `_submitLabel`), and nothing
 * here builds the row.
 */

import {
  buildAnswerBlock,
  REVISED_BY_USER_NOTE,
  USER_ANSWER_LABEL,
} from './kikx-answer-receipt.mjs';
import { USER_ANSWER_SOURCE } from '../state/questions-state.mjs';

/**
 * Whether this frame is already showing an answer block. Scoped to its own
 * subtree: one frame is one question, and a neighbouring card must never make
 * this one believe it is already answered.
 */
export function answeredBlockNode(frame) {
  return frame.querySelector?.( `.${frame._vocab.answerText}` ) || null;
}

/**
 * Whether this frame is showing a receipt for a default answer. Scoped the
 * same way, and distinct from `answeredBlockNode` so `paintSent` can keep the
 * default visible while still replacing the form.
 */
export function defaultReceiptNode(frame) {
  return frame.querySelector?.( '[data-answer-source="default"]' ) || null;
}

/**
 * Drop the answer box and its control row from a card. Used once a send
 * succeeds: the row is a record from then on, and leaving a live textarea
 * beside it invites a second submission into a 409.
 */
export function removeAnswerForm(frame, card) {
  let vocab = frame._vocab;
  for ( let selector of [ `.${vocab.input}`, `.${vocab.actions}` ] ) {
    for ( let stale of [ ...( card.querySelectorAll?.( selector ) || [] ) ] ) {
      if ( stale?.parentNode )
        stale.parentNode.removeChild( stale );
    }
  }
}

/**
 * What a sent answer looks like: the question stays in the thread, the box and
 * its control are gone, and the text the user wrote is shown in its place.
 * Leaving an enabled "Answer sent" button next to a live textarea invited the
 * user to answer a question twice.
 */
export function paintSent(frame, answerText) {
  let vocab = frame._vocab;
  let card = frame.querySelector?.( `.${vocab.form}` );
  if ( !card )
    return;

  // A revision of a delivered default: the green receipt already on screen
  // must STAY. The user is entitled to see what was delivered on their behalf
  // as well as what they replaced it with, so the new answer is appended under
  // the default rather than painted over it.
  if ( defaultReceiptNode( frame ) ) {
    removeAnswerForm( frame, card );
    card.appendChild( buildAnswerBlock( document, answerText, {
      label: USER_ANSWER_LABEL,
      source: USER_ANSWER_SOURCE,
      note: REVISED_BY_USER_NOTE,
    }, vocab.receipts ) );
    return;
  }

  // A full re-render already paints the answer block as soon as the question
  // reaches a terminal status, and the socket can deliver that status before
  // this promise settles. When it does, appending here put a SECOND, identical
  // "Your answer" block under the first one — the screenshot that prompted this
  // fix. The render path always shows the answer the question document holds,
  // so when a block is already on screen there is nothing left to add.
  if ( answeredBlockNode( frame ) )
    return;

  removeAnswerForm( frame, card );
  card.appendChild( buildAnswerBlock( document, answerText, {}, vocab.receipts ) );
}

/**
 * One phase setter for three states: idle, busy, error/sent. The attribute is
 * what the stylesheet and the specs hook into; the label is the part a user
 * reads.
 */
export function setPhase(frame, phase, message = '', answerText = '', options = {}) {
  let submitNode = frame._submitNode;
  let inputNode = frame._inputNode;

  // A sent row has no control left to describe: the form is replaced by the
  // answer. Only the busy and error phases still have a button to relabel.
  if ( submitNode && phase !== 'sent' ) {
    submitNode.textContent = phase === 'busy' ? 'Sending\u2026' : ( frame._submitLabel || 'Answer' );
    if ( phase === 'busy' )
      submitNode.setAttribute?.( 'disabled', '' );
    else
      submitNode.removeAttribute?.( 'disabled' );
  }

  if ( inputNode && inputNode.setAttribute ) {
    if ( phase === 'busy' )
      inputNode.setAttribute( 'readonly', '' );
    else
      inputNode.removeAttribute?.( 'readonly' );
  }

  if ( phase === 'sent' && options.paintAnswer !== false )
    paintSent( frame, answerText );

  frame.setAttribute( 'data-answer-state', phase );
  frame.setAttribute( 'aria-busy', phase === 'busy' ? 'true' : 'false' );

  let hint = frame.querySelector?.( `.${frame._vocab.hint}` );
  if ( hint ) {
    if ( message ) {
      hint.textContent = message;
      hint.removeAttribute( 'hidden' );
    } else {
      hint.textContent = '';
      hint.setAttribute( 'hidden', '' );
    }
  }
}
