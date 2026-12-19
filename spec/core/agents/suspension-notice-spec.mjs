'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';

import { appendSuspensionNotice } from '../../../src/core/agents/agent-cancellation.mjs';

// Owner report (2026-12-16, item 3): bots keep telling the owner things like
// "Leaving MoMo suspended per your order" — an order he NEVER gave. The
// halt notices read as permanent owner decrees ("Nothing resumes until you
// decide what happens next", "remain asleep until you instruct..."), so
// coordinators infer an owner directive and leave teammates down. Contract:
// every notice must say the halt is TEMPORARY and that the coordinator may
// resume ANY halted bot AT ANY TIME, with no permission step.

function fakeRuntime() {
  const frames = [];
  return {
    frames,
    requireSessionEntry() {
      return {
        frameEngine: {
          idGenerator: () => `f${frames.length + 1}`,
          merge(list) { frames.push(...list); return list; },
        },
      };
    },
  };
}

const FORBIDDEN = [
  /Nothing resumes until you decide/i,
  /until you instruct/i,
  /remain asleep until/i,
];
const REQUIRED = [
  /temporary/i,
  /at any time/i,
  /resume/i,
];

function assertNoticeContract(text, label) {
  for (const pattern of FORBIDDEN)
    assert.doesNotMatch(text, pattern, `${label}: must not read as a standing owner order (${pattern})`);
  for (const pattern of REQUIRED)
    assert.match(text, pattern, `${label}: must state the halt is temporary and resumable (${pattern})`);
}

test('cascaded coordinator halt notice: temporary + coordinator may resume at any time', async () => {
  const runtime = fakeRuntime();
  const frame = await appendSuspensionNotice({
    frameRuntime: runtime,
    sessionID: 's1',
    target: '780c4dad-agent',
    cascaded: true,
    cancelledAgentIDs: [ '780c4dad-agent' ],
    suspendedAgentIDs: [ '5c74b10b-agent' ],
  });
  assert.ok(frame?.content?.text, 'a notice frame must be produced');
  assertNoticeContract(String(frame.content.text), 'cascaded');
});

test('single-agent halt notice: temporary + resumable at any time', async () => {
  const runtime = fakeRuntime();
  const frame = await appendSuspensionNotice({
    frameRuntime: runtime,
    sessionID: 's1',
    target: '5c74b10b-agent',
    cascaded: false,
    cancelledAgentIDs: [ '5c74b10b-agent' ],
    suspendedAgentIDs: [ '5c74b10b-agent' ],
  });
  assert.ok(frame?.content?.text, 'a notice frame must be produced');
  assertNoticeContract(String(frame.content.text), 'single');
});

test('session-wide halt notice: temporary + resumable at any time', async () => {
  const runtime = fakeRuntime();
  const frame = await appendSuspensionNotice({
    frameRuntime: runtime,
    sessionID: 's1',
    target: null,
    cascaded: false,
    cancelledAgentIDs: [],
    suspendedAgentIDs: [ 'a', 'b' ],
  });
  assert.ok(frame?.content?.text, 'a notice frame must be produced');
  assertNoticeContract(String(frame.content.text), 'session');
});
