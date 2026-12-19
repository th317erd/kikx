'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';

import { createRecoveredAgentResponseFrame } from '../../../src/core/runtime/frame-runtime-recovery.mjs';

// Owner directive (2026-12-16, verbatim intent): REMOVE the "Kikx server
// restarted" recovery message ENTIRELY — it has already been alarming bots
// (Miri spiraled on atlas, which has RestartCount=0 and a node process up
// 4d23h; the template also OVERWROTE her partial response with the alarm).
// Contract after removal:
//   * neither content.text nor error.message ever claims a server restart;
//   * the agent's PARTIAL response text is preserved (the bot must be able to
//     see where it stopped and continue — matching the directive's philosophy
//     that a restart should impact nothing);
//   * status stays 'error' so the frame is not left 'streaming' forever;
//   * a caller-supplied message still passes through (test seam / special
//     contexts), but the DEFAULT carries no alarming narrative.

const base = {
  id: 'f1',
  type: 'AgentMessage',
  sessionID: 's1',
  content: { text: 'partial: I was mid-sentence when the stream broke', status: 'streaming' },
};

test('the default recovery no longer mentions a server restart anywhere', () => {
  const frame = createRecoveredAgentResponseFrame({ ...base }, {});
  const text = String(frame.content?.text ?? '');
  const errMsg = String(frame.content?.error?.message ?? '');
  assert.doesNotMatch(text, /server restart/i, 'content.text must not carry the alarming claim');
  assert.doesNotMatch(errMsg, /server restart/i, 'error.message must not carry the alarming claim');
  assert.doesNotMatch(errMsg, /recovered this agent response/i, 'the recovery narrative is removed entirely');
});

test('the PARTIAL response text is preserved so the bot can continue where it stopped', () => {
  const frame = createRecoveredAgentResponseFrame({ ...base }, {});
  assert.equal(frame.content?.text, base.content.text, 'the partial response must not be overwritten by a template');
  assert.equal(frame.content?.status, 'error', 'the frame must leave streaming status');
  assert.equal(frame.content?.error?.recovered, true, 'the recovery flag stays for provenance');
  assert.ok(String(frame.content?.error?.message ?? '').trim() !== '', 'error.message stays non-empty for surfaces that show it');
});

test('caller-supplied messages still pass through untouched', () => {
  const frame = createRecoveredAgentResponseFrame({ ...base }, {
    message: 'Interrupted by system — please inspect and continue.',
  });
  assert.equal(frame.content?.error?.message, 'Interrupted by system — please inspect and continue.');
});
