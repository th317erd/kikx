'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { AgentInterface } from '../../../src/core/plugins/agent-interface.mjs';
import {
  SESSION_SYSTEM_PROMPT,
  buildModelMessages,
  frameToModelTurn,
} from '../../../src/core/plugins/agent-model-context.mjs';
import {
  BRIEF_FORBIDDEN_PHRASES,
  buildMessageBrief,
  buildStartBrief,
  findForbiddenBriefPhrase,
} from '../../../src/core/plugins/agent-script-template.mjs';
import {
  AGIS_PRECEPTS_LINES,
  START_BRIEF_BANNER_PREFIX,
  packageVersion,
} from '../../../src/core/plugins/agent-precepts.mjs';

function startBriefMessages(messages) {
  return messages.filter((message) => typeof message.content === 'string'
    && message.content.includes(START_BRIEF_BANNER_PREFIX));
}

function messageBriefMessages(messages) {
  return messages.filter((message) => typeof message.content === 'string'
    && message.content.includes('Turn context — from '));
}

test('frameToModelTurn maps a UserMessage to a user turn', () => {
  let turn = frameToModelTurn({ id: 'f1', type: 'UserMessage', content: { text: 'hello' } });
  assert.deepEqual(turn, { role: 'user', content: 'hello' });
});

test('frameToModelTurn maps an own AgentMessage to assistant and another agent to user', () => {
  let own = frameToModelTurn(
    { id: 'f1', type: 'AgentMessage', authorID: 'agent_1', content: { text: 'mine' } },
    { currentAgentID: 'agent_1' },
  );
  assert.deepEqual(own, { role: 'assistant', content: 'mine' });

  let other = frameToModelTurn(
    { id: 'f2', type: 'AgentMessage', authorID: 'agent_2', authorDisplayName: 'Mr. Bennett', content: { text: 'theirs' } },
    { currentAgentID: 'agent_1' },
  );
  assert.equal(other.role, 'user');
  assert.match(other.content, /<agent-message source="agent_2" display-name="Mr\. Bennett">theirs<\/agent-message>/);
});

test('frameToModelTurn strips legacy XML tool-call markup from own assistant turns', () => {
  let raw = '<tool_call><function=end-turn><parameter=reason>blocked</parameter><parameter=summary>Blocked.</end-turn>\n\n<details>Evidence.</details>';
  let turn = frameToModelTurn(
    { id: 'f1', type: 'AgentMessage', authorID: 'agent_1', content: { text: raw } },
    { currentAgentID: 'agent_1' },
  );
  assert.equal(turn.role, 'assistant');
  assert.match(turn.content, /Blocked\./);
  assert.match(turn.content, /Evidence\./);
  for (let tag of [ '<tool_call>', '<function=', '<parameter', '</end-turn>' ])
    assert.ok(!turn.content.includes(tag), `history must not replay ${tag}`);
});

test('frameToModelTurn maps a CommandResult to a user turn', () => {
  let turn = frameToModelTurn({ id: 'f1', type: 'CommandResult', content: { text: 'ok' } });
  assert.deepEqual(turn, { role: 'user', content: '[System command result]\nok' });
});

test('frameToModelTurn projects a hidden CompactionFrame summary into a user turn', () => {
  let turn = frameToModelTurn({
    id: 'cmp_1',
    type: 'CompactionFrame',
    hidden: true,
    content: { kind: 'compaction_frame', status: 'complete', summary: 'Earlier the user asked about deploys.' },
  });
  assert.equal(turn.role, 'user');
  assert.match(turn.content, /Compacted context memory/);
  assert.match(turn.content, /Earlier the user asked about deploys\./);
  // Re-projection guidance tells a small model how to treat priority tags.
  assert.match(turn.content, /priority-tagged/);
  assert.match(turn.content, /Never drop \[high\]/);
});

test('frameToModelTurn recognizes a compaction frame by content.kind alone', () => {
  let turn = frameToModelTurn({
    id: 'cmp_2',
    type: 'Internal',
    hidden: true,
    content: { kind: 'compaction_frame', summary: 'by kind' },
  });
  assert.match(turn?.content || '', /by kind/);
});

test('frameToModelTurn falls back to content.text for a compaction frame with no summary', () => {
  let turn = frameToModelTurn({
    id: 'cmp_3',
    type: 'CompactionFrame',
    hidden: true,
    content: { kind: 'compaction_frame', text: 'fallback text' },
  });
  assert.match(turn?.content || '', /fallback text/);
});

test('frameToModelTurn drops other hidden, deleted, empty, and unknown frames', () => {
  assert.equal(frameToModelTurn({ id: 'f1', type: 'UserMessage', hidden: true, content: { text: 'x' } }), null);
  assert.equal(frameToModelTurn({ id: 'f2', type: 'UserMessage', deleted: true, content: { text: 'x' } }), null);
  assert.equal(frameToModelTurn({ id: 'f3', type: 'UserMessage', content: { text: '   ' } }), null);
  assert.equal(frameToModelTurn({ id: 'f4', type: 'AgentProgress', content: { text: 'x' } }), null);
  assert.equal(frameToModelTurn(null), null);
});

test('Brief A carries the version banner, precepts, tools, and behavior', () => {
  let { text } = buildStartBrief({
    agent: { id: 'agent_1', name: 'Gemma', character: 'You are terse.' },
    isCoordinator: false,
    session: {
      id: 'ses_1',
      participantAgentIDs: [ 'agent_1' ],
      participantUserIDs: [ 'usr_1' ],
      coordinatorAgentID: 'agent_1',
    },
  });

  assert.ok(text.startsWith(`${START_BRIEF_BANNER_PREFIX}${packageVersion()}`));
  assert.match(text, /Character: You are terse\./);
  assert.match(text, /Precepts — always-on dispositions, not rules or gates/);
  assert.match(text, /state why and set it aside/);
  assert.match(text, /Orient:/);
  assert.match(text, /Facts: do not make assumptions\. Facts must be provable and proven\./);
  assert.match(text, /Proof: never claim done/i);
  assert.match(text, /continue-turn/);
  assert.match(text, /Delegation: agent-list/);
  assert.match(text, /File reads: for a large file/);
  assert.match(text, /Behavior — MANDATORY:/);
  assert.match(text, /Keep working while actionable work remains\./);
  assert.match(text, /Ask only when missing\s+knowledge or authority materially changes the action/);
  assert.match(text, /Do not let a named gap substitute for the next\s+authorized action/);
  assert.match(text, /web-fetch, web-search/);
  assert.doesNotMatch(text, /exec-grep, fetch, search/);
  assert.match(text, /Scripts: use exec-script for cohesive multi-step computation/);
  assert.doesNotMatch(text, /Communication — MANDATORY when you are actively working a turn:/);
  // 2-party session (1 agent + 1 user): no coordinator preamble.
  assert.doesNotMatch(text, /COORDINATOR PREAMBLE/);
});

test('Brief A prefers the compressed character and falls back to the full character', () => {
  let session = {
    id: 'ses_1',
    participantAgentIDs: [ 'agent_1' ],
    participantUserIDs: [ 'usr_1' ],
    coordinatorAgentID: 'agent_1',
  };

  // Compressed value present: Brief A uses it, not the full character.
  let compressed = buildStartBrief({
    agent: {
      id: 'agent_1',
      name: 'Gemma',
      character: 'You are terse but verbose when explaining things at length.',
      characterCompressed: 'Terse.',
    },
    isCoordinator: false,
    session,
  }).text;
  assert.match(compressed, /Character: Terse\./);
  assert.doesNotMatch(compressed, /verbose when explaining/);

  // Historical alias still works for pre-P6 records.
  let aliased = buildStartBrief({
    agent: { id: 'agent_1', name: 'Gemma', character: 'Full.', shortCharacter: 'Short.' },
    isCoordinator: false,
    session,
  }).text;
  assert.match(aliased, /Character: Short\./);

  // No compressed value: fall back to the full character (back-compat).
  let fallback = buildStartBrief({
    agent: { id: 'agent_1', name: 'Gemma', character: 'You are terse.' },
    isCoordinator: false,
    session,
  }).text;
  assert.match(fallback, /Character: You are terse\./);
});

test('Brief A includes the coordinator preamble for every coordinator (no party-count gate)', () => {
  let multiparty = {
    agent: { id: 'agent_1', name: 'Kikx' },
    isCoordinator: true,
    session: {
      id: 'ses_1',
      participantAgentIDs: [ 'agent_1', 'agent_2' ],
      participantUserIDs: [ 'usr_1' ],
      coordinatorAgentID: 'agent_1',
    },
  };

  // 3 parties counting the user (D3) and the assigned coordinator.
  let coordinatorBrief = buildStartBrief(multiparty).text;
  assert.match(coordinatorBrief, /COORDINATOR PREAMBLE/);
  assert.match(coordinatorBrief, /You remain accountable for the outcome, not just the assignment\./);
  assert.match(coordinatorBrief, /Monitor measured state with session-get,/);
  assert.match(coordinatorBrief, /Do not\s+abandon the goal, silently take over/);
  // A non-coordinator never gets it.
  assert.doesNotMatch(buildStartBrief({ ...multiparty, isCoordinator: false }).text, /COORDINATOR PREAMBLE/);
  // Two parties (1 user + 1 agent) still get it: the coordinator role is
  // agent-level and the preamble always applies (owner ruling 2026-12-21).
  assert.match(buildStartBrief({
    ...multiparty,
    session: {
      id: 'ses_2',
      participantAgentIDs: [ 'agent_1' ],
      participantUserIDs: [ 'usr_1' ],
      coordinatorAgentID: 'agent_1',
    },
  }).text, /COORDINATOR PREAMBLE/);
});

test('Brief B carries the coordinator delegation nudge only for coordinators', () => {
  let base = {
    frame: {
      id: 'msg_1',
      type: 'UserMessage',
      authorType: 'user',
      authorDisplayName: 'Wyatt',
      authorID: 'usr_1',
      timestamp: Date.UTC(2026, 9, 1),
      content: { text: 'A big new project' },
    },
    agent: { id: 'agent_1', name: 'Gemma' },
    session: {
      id: 'ses_1',
      participantAgentIDs: [ 'agent_1', 'agent_2' ],
      participantUserIDs: [ 'usr_1' ],
      coordinatorAgentID: 'agent_1',
    },
  };

  let coordinator = buildMessageBrief({ ...base, isCoordinator: true }).text;
  assert.match(coordinator, /Coordinator check: Read measured state for delegated work/);
  assert.match(coordinator, /Unblock, narrow, reassign, or escalate; keep the goal moving\./);
  assert.match(coordinator, /Is this a big new ask\s+from the user\?/);
  assert.match(coordinator, /child session/);
  assert.match(coordinator, /proper character\s+profiles/);
  assert.match(coordinator, /invite the right bots/);

  let worker = buildMessageBrief({ ...base, isCoordinator: false }).text;
  assert.doesNotMatch(worker, /Read measured state for delegated work/);
  assert.doesNotMatch(worker, /Is this a big new ask from the user\?/);
  assert.doesNotMatch(worker, /child session/);
});

test('Brief B renders microsecond frame timestamps as a sane ISO date', () => {
  // Frame timestamps are Unix microseconds; a bug treated them as milliseconds
  // and produced a year ~58600. The header must show the real 2026 date.
  let micros = 1_790_918_811_000_000;
  let { text } = buildMessageBrief({
    frame: {
      id: 'msg_1', type: 'UserMessage', authorType: 'user',
      authorDisplayName: 'Save Test 544', authorID: 'usr_1',
      timestamp: micros, content: { text: 'Hello!' },
    },
    agent: { id: 'agent_1', name: 'Gemma' },
    session: { id: 'ses_1', participantAgentIDs: [ 'agent_1' ], coordinatorAgentID: 'agent_1' },
  });
  let header = text.split('\n').find((line) => line.startsWith('Turn context — from '));
  assert.match(header, /^Turn context — from Save Test 544 2026-/);
  assert.doesNotMatch(header, /058\d\d/);
});

test('Brief B carries sender, message, and compact dynamic state', () => {
  let { text } = buildMessageBrief({
    frame: {
      id: 'msg_1',
      type: 'UserMessage',
      authorType: 'user',
      authorDisplayName: 'Wyatt Greenway',
      authorID: 'usr_1',
      timestamp: Date.UTC(2026, 9, 1),
      content: { text: 'How are you Gemma?' },
    },
    agent: { id: 'agent_1', name: 'Gemma', isCoordinator: true },
    isCoordinator: true,
    coordinatorAgentID: 'agent_1',
    cwdState: { cwd: '/tmp/kikx-work' },
    todoState: { focus: { name: 'Review parser' }, items: [ { id: 't1', title: 'Review parser', status: 'pending' }, { id: 't2', title: 'Ship notes', status: 'complete' } ] },
    session: {
      id: 'ses_1',
      participantAgentIDs: [ 'agent_1' ],
      participantUserIDs: [ 'usr_1', 'usr_2' ],
    },
  });

  assert.ok(text.startsWith('How are you Gemma?'));
  assert.match(text, /Turn context — from Wyatt Greenway 2026-/);
  assert.match(text, /todo:    2 item\(s\); focus: Review parser; items: Review parser \| \[done\] Ship notes/);
  assert.match(text, /cwd:     \/tmp\/kikx-work/);
  assert.match(text, /coord:   true/);
  assert.match(text, /parties: .*agent_1.* - Coordinator/);
  assert.match(text, /usr_1/);
  assert.match(text, /End every turn one of two ways:/);
  assert.match(text, /- end-turn — with a REQUIRED short summary of goals completed \(one or two sentences\) followed by a short bulleted list of steps taken, plus optional details/);
  assert.match(text, /- continue-turn — with a visible progress update, .*next concrete step — only when you have actionable work you can do right now\./);
});

test('the system prompt carries the communication contract', () => {
  assert.match(SESSION_SYSTEM_PROMPT, /Communication — MANDATORY when you are actively working a turn:/);
  assert.match(SESSION_SYSTEM_PROMPT, /Invariant authority and execution contract:/);
  assert.match(SESSION_SYSTEM_PROMPT, /Delegation transfers work, not accountability\./);
  assert.match(SESSION_SYSTEM_PROMPT, /after two failed attempts/);
  assert.match(SESSION_SYSTEM_PROMPT, /Ask yourself:\n- Have I considered all concerns\?\n- Is there anything I've forgotten\?/);
  assert.match(SESSION_SYSTEM_PROMPT, /Communicate decisions, evidence, limits, and next actions/);
  assert.match(SESSION_SYSTEM_PROMPT, /Do not narrate a\s+private reasoning transcript/);
  assert.match(SESSION_SYSTEM_PROMPT, /A passing test is evidence for what it exercised/);
  assert.match(SESSION_SYSTEM_PROMPT, /Follow-through:/);
  assert.match(SESSION_SYSTEM_PROMPT, /Stop when the requested outcome has sufficient evidence/);
  assert.match(SESSION_SYSTEM_PROMPT, /Questions: ask only when missing knowledge or authority materially changes/);
  assert.match(SESSION_SYSTEM_PROMPT, /do not ask again for routine steps already authorized/);
  assert.match(SESSION_SYSTEM_PROMPT, /Progress cadence:/);
  assert.match(SESSION_SYSTEM_PROMPT, /short summary of the goals completed/);
  assert.match(SESSION_SYSTEM_PROMPT, /short bulleted list of steps taken: 2-5 bullets/);
  assert.match(SESSION_SYSTEM_PROMPT, /A one-line status\s+is not enough in details\./);
  assert.match(SESSION_SYSTEM_PROMPT, /If you are not the active responder in a multi-party session, stay silent/);
  assert.match(SESSION_SYSTEM_PROMPT, /When history has been compacted/);
  assert.match(SESSION_SYSTEM_PROMPT, /do not restart from scratch/);
  assert.match(SESSION_SYSTEM_PROMPT, /recover the current objective, latest accepted correction, owed work, and next step/);
  assert.match(SESSION_SYSTEM_PROMPT, /newest request wins/);
});

test('buildModelMessages keeps history first and moves Brief A and dynamic context to the tail', () => {
  let messages = buildModelMessages({
    prompt: 'newest question',
    frame: { id: 'trigger', type: 'UserMessage', authorType: 'user', authorID: 'usr_1', content: { text: 'newest question' } },
    agent: { id: 'agent_1' },
    session: { id: 'ses_1', participantAgentIDs: [ 'agent_1' ], coordinatorAgentID: 'agent_1' },
    frames: [
      { id: 'cmp_1', type: 'CompactionFrame', hidden: true, content: { kind: 'compaction_frame', summary: 'old memory' } },
      { id: 'old_user', type: 'UserMessage', content: { text: 'older turn' } },
      { id: 'trigger', type: 'UserMessage', content: { text: 'newest question' } },
    ],
  });

  assert.equal(messages[0].role, 'system');
  assert.equal(messages[0].content, SESSION_SYSTEM_PROMPT);
  // Brief A appears exactly once, in the final turn after the reusable history prefix.
  assert.equal(startBriefMessages(messages).length, 1);
  let briefAIndex = messages.findIndex((message) => message.role === 'user'
    && typeof message.content === 'string' && message.content.includes(START_BRIEF_BANNER_PREFIX));
  let historyIndex = messages.findIndex((message) => message.content === 'older turn');
  assert.ok(briefAIndex > historyIndex, 'Brief A follows history');
  assert.equal(briefAIndex, messages.length - 1, 'Brief A lives in the final user turn');
  // Brief B is the final user turn and the message starts it exactly once.
  assert.equal(messageBriefMessages(messages).length, 1);
  assert.match(messages.at(-1).content, /Turn context — from /);
  assert.ok(messages.at(-1).content.startsWith('newest question'));
  assert.equal(messages.filter((m) => typeof m.content === 'string' && m.content === 'newest question').length, 0);
  assert.equal(messages.filter((m) => typeof m.content === 'string' && m.content.includes('newest question')).length, 1);
});

test('buildModelMessages filters compaction levels by the available context window', () => {
  let compactionFrame = {
    id: 'cmp_1',
    type: 'CompactionFrame',
    hidden: true,
    content: {
      kind: 'compaction_frame',
      status: 'complete',
      summary: '[high]\nkeep /tmp/project\n[medium]\nrationale\n[low]\nchatter',
      summaryJSON: {
        high: [ 'keep /tmp/project' ],
        medium: [ 'rationale' ],
        low: [ 'chatter' ],
        unstructured: false,
      },
    },
  };
  let base = {
    agent: { id: 'agent_1' },
    session: { id: 'ses_1', participantAgentIDs: [ 'agent_1' ], coordinatorAgentID: 'agent_1' },
    frame: { id: 'trigger', type: 'UserMessage', authorType: 'user', content: { text: 'next' } },
    frames: [ compactionFrame, { id: 'trigger', type: 'UserMessage', content: { text: 'next' } } ],
  };

  // Small window (explicit params.contextWindow): [low] and [medium] dropped.
  let small = buildModelMessages({ ...base, contextWindow: 8192 });
  let smallMemory = small.find((message) => typeof message.content === 'string' && message.content.includes('Compacted context memory'));
  assert.match(smallMemory.content, /keep \/tmp\/project/);
  assert.doesNotMatch(smallMemory.content, /rationale/);
  assert.doesNotMatch(smallMemory.content, /chatter/);

  // Window via config.contextWindowTokens works too.
  let fromConfig = buildModelMessages({ ...base, config: { contextWindowTokens: 8192 } });
  let configMemory = fromConfig.find((message) => typeof message.content === 'string' && message.content.includes('Compacted context memory'));
  assert.doesNotMatch(configMemory.content, /chatter/);

  // Large window: unchanged in meaning (all levels present).
  let large = buildModelMessages({ ...base, contextWindow: 200000 });
  let largeMemory = large.find((message) => typeof message.content === 'string' && message.content.includes('Compacted context memory'));
  assert.match(largeMemory.content, /keep \/tmp\/project/);
  assert.match(largeMemory.content, /rationale/);
  assert.match(largeMemory.content, /chatter/);
});

test('buildModelMessages projects an unknown-window compaction summary unfiltered', () => {
  let messages = buildModelMessages({
    agent: { id: 'agent_1' },
    session: { id: 'ses_1', participantAgentIDs: [ 'agent_1' ], coordinatorAgentID: 'agent_1' },
    frame: { id: 'trigger', type: 'UserMessage', authorType: 'user', content: { text: 'next' } },
    frames: [{
      id: 'cmp_1',
      type: 'CompactionFrame',
      hidden: true,
      content: {
        kind: 'compaction_frame',
        summaryJSON: { high: [ 'keep' ], medium: [ 'maybe' ], low: [ 'drop' ], unstructured: false },
      },
    }, { id: 'trigger', type: 'UserMessage', content: { text: 'next' } }],
  });
  let memory = messages.find((message) => typeof message.content === 'string' && message.content.includes('Compacted context memory'));
  assert.match(memory.content, /drop/);
});

test('buildModelMessages uses the triggering frame text when no prompt is supplied', () => {
  let messages = buildModelMessages({
    frame: { id: 'trigger', type: 'UserMessage', authorType: 'user', content: { text: 'from frame' } },
    frames: [],
  });
  assert.match(messages.at(-1).content, /Turn context — from /);
  assert.ok(messages.at(-1).content.startsWith('from frame'));
});

test('buildModelMessages sends Brief A only once across a multi-turn restart boundary', () => {
  let session = {
    id: 'ses_multi',
    participantAgentIDs: [ 'agent_1' ],
    participantUserIDs: [ 'usr_1' ],
    coordinatorAgentID: 'agent_1',
  };
  let base = {
    agent: { id: 'agent_1' },
    session,
  };
  let priorAgentMessage = {
    id: 'agent_msg_1',
    type: 'AgentMessage',
    authorID: 'agent_1',
    order: 3,
    content: { text: 'prior answer' },
  };

  // Turn 1: no prior agent message -> Brief A.
  let first = buildModelMessages({
    ...base,
    frame: { id: 'msg_1', type: 'UserMessage', authorType: 'user', authorID: 'usr_1', content: { text: 'first' } },
    frames: [],
  });
  assert.equal(startBriefMessages(first).length, 1);

  // Turn 2: a prior agent message and no new boundary -> no Brief A.
  let second = buildModelMessages({
    ...base,
    frame: { id: 'msg_2', type: 'UserMessage', authorType: 'user', authorID: 'usr_1', content: { text: 'second' } },
    frames: [ priorAgentMessage ],
  });
  assert.equal(startBriefMessages(second).length, 0);
  assert.equal(messageBriefMessages(second).length, 1);

  // Post-compaction: a boundary newer than the newest agent message -> Brief A.
  let third = buildModelMessages({
    ...base,
    frame: { id: 'msg_3', type: 'UserMessage', authorType: 'user', authorID: 'usr_1', content: { text: 'third' } },
    frames: [
      { id: 'cmp_1', type: 'CompactionFrame', hidden: true, order: 4, content: { kind: 'compaction_frame', boundaryOrder: 4, summary: 'memory' } },
      priorAgentMessage,
    ],
  });
  assert.equal(startBriefMessages(third).length, 1);
});

test('buildModelMessages accepts a one-shot system prompt for nested workers', () => {
  let messages = buildModelMessages({
    frame: { id: 'ocr', type: 'UserMessage', content: { text: 'ocr' } },
    agent: { id: 'agent_1' },
    frames: [],
    systemPrompt: 'You are an OCR worker.',
    rawPrompt: true,
    prompt: 'Read the image.',
  });
  assert.equal(messages[0].role, 'system');
  assert.equal(messages[0].content, 'You are an OCR worker.');
  assert.equal(messages.at(-1).content, 'Read the image.');
});

test('buildModelMessages keeps raw one-shot/compaction prompts verbatim', () => {
  let messages = buildModelMessages({
    prompt: 'compaction instructions',
    rawPrompt: true,
    compaction: true,
    agent: { id: 'agent_1' },
    session: { id: 'ses_cmp', participantAgentIDs: [ 'agent_1' ], coordinatorAgentID: 'agent_1' },
    frames: [],
  });

  assert.equal(startBriefMessages(messages).length, 0);
  assert.equal(messages.length, 2);
  assert.equal(messages.at(-1).content, 'compaction instructions');
});

test('AgentInterface exposes the shared projection', () => {
  assert.equal(typeof AgentInterface.buildModelMessages, 'function');
  assert.equal(typeof AgentInterface.frameToModelTurn, 'function');
  assert.equal(AgentInterface.SESSION_SYSTEM_PROMPT, SESSION_SYSTEM_PROMPT);

  // Deterministic context: an explicit frame timestamp keeps Brief B stable. Each
  // call gets a fresh session object so the per-agent "Brief A sent" marker from
  // the first call does not suppress Brief A in the second.
  let makeParams = () => ({
    agent: { id: 'agent_1' },
    session: { id: 'ses_1', participantAgentIDs: [ 'agent_1' ], coordinatorAgentID: 'agent_1' },
    frame: { id: 'msg_1', type: 'UserMessage', authorType: 'user', authorID: 'usr_1', timestamp: 1000, content: { text: 'p' } },
    frames: [],
  });
  assert.deepEqual(
    AgentInterface.buildModelMessages(makeParams()),
    buildModelMessages(makeParams()),
  );
});

test('the assembled two-tier brief never feeds token usage to the model (P8.1)', () => {
  // A distinctive sentinel avoids colliding with the wall-clock timestamp that
  // Brief B embeds (a plain `42` can appear in the seconds/minutes); pinning the
  // frame timestamp keeps the assembly deterministic regardless of run time.
  let sentinel = 987654321;
  let messages = buildModelMessages({
    prompt: 'How are you?',
    agent: { id: 'agent_1' },
    session: { id: 'ses_1', participantAgentIDs: [ 'agent_1' ], coordinatorAgentID: 'agent_1' },
    frame: {
      id: 'msg_1', type: 'UserMessage', authorType: 'user', authorID: 'usr_1',
      timestamp: 1_790_918_811_000_000, content: { text: 'How are you?' },
    },
    frames: [],
    tokenUsage: { 'openai/chatgpt/codex-agent': { tokensUsed: sentinel } },
    totalTokensUsed: sentinel,
  });

  let assembled = messages.map((message) => message.content).join('\n');
  assert.doesNotMatch(assembled, /token\s*usage/i);
  assert.doesNotMatch(assembled, /tokenUsage/i);
  assert.doesNotMatch(assembled, /totalTokensUsed/i);
  assert.equal(assembled.includes(String(sentinel)), false);
});

test('the built briefs reject stop-inducing and FOMO language (P8.3)', () => {
  // The `stop` keyword was removed from the denylist: it now collides with the
  // `stop` control tool, so `end your turn`/`stop` wording is legitimate.
  assert.ok(BRIEF_FORBIDDEN_PHRASES.includes('fear of missing out'));

  let session = {
    id: 'ses_1',
    participantAgentIDs: [ 'agent_1', 'agent_2' ],
    participantUserIDs: [ 'usr_1' ],
    coordinatorAgentID: 'agent_1',
  };
  let startBrief = buildStartBrief({
    agent: { id: 'agent_1', name: 'Kikx' },
    isCoordinator: true,
    session,
  }).text;
  let messageBrief = buildMessageBrief({
    frame: { id: 'msg_1', type: 'UserMessage', authorType: 'user', authorID: 'usr_1', content: { text: 'go' } },
    agent: { id: 'agent_1' },
    isCoordinator: true,
    session,
  }).text;

  for (let brief of [ startBrief, messageBrief ])
    assert.equal(findForbiddenBriefPhrase(brief), null, `no forbidden phrase in brief: ${findForbiddenBriefPhrase(brief)}`);

  // The detector itself is meaningful: it flags a planted phrase.
  assert.equal(findForbiddenBriefPhrase('We must avoid fear of missing out.'), 'fear of missing out');
});

test('Brief B carries the dual-verb turn-ending phrase', () => {
  let brief = buildMessageBrief({
    frame: { id: 'msg_1', type: 'UserMessage', authorType: 'user', authorID: 'usr_1', content: { text: 'go' } },
    agent: { id: 'agent_1' },
  }).text;

  assert.match(brief, /When the user provides a new message, please immediately respond to acknowledge the user's message, and then continue with your work\./);
  assert.match(brief, /End every turn one of two ways:/);
  assert.match(brief, /end-turn — with a REQUIRED short summary of goals completed \(one or two sentences\) followed by a short bulleted list of steps taken, plus optional details/);
  assert.match(brief, /continue-turn — with a visible progress update, .*next concrete step — only when you have actionable work you can do right now\./);
  assert.match(brief, /Waiting is not working: never poll or loop to await a process, the user, or another agent — a completion or a reply will wake you\./);
  assert.match(brief, /A passing test, commit, push, restart, or accepted send proves only its own milestone/);
  assert.doesNotMatch(brief, /Communication — MANDATORY when you are actively working a turn:/);
  assert.doesNotMatch(brief, /Prefer scripts:/);
});

test('the invariant authority contract reaches the model system prompt', () => {
  let messages = buildModelMessages({
    frame: { id: 'msg_1', type: 'UserMessage', authorType: 'user', authorID: 'usr_1', content: { text: 'go' } },
    agent: { id: 'agent_1' },
    frames: [],
  });
  let system = messages[0];
  let brief = messages.at(-1);

  assert.equal(system.role, 'system');
  assert.match(system.content, /Follow the newest explicit user request within system safety and project constraints\./);
  assert.match(system.content, /Delegation transfers work, not accountability\./);
  assert.match(system.content, /Anti-churn: after two failed attempts/);
  assert.match(system.content, /Reachability: a checkpoint that claims behavioural change/);
  assert.equal(brief.role, 'user');
  assert.doesNotMatch(brief.content, /Prefer scripts:/);
});

test('Brief B shows an autonomous-run clue only on self-triggered turns', () => {
  let userTurn = buildMessageBrief({
    frame: { id: 'msg_1', type: 'UserMessage', authorType: 'user', authorID: 'usr_1', content: { text: 'go' } },
    agent: { id: 'agent_1' },
  }).text;
  assert.doesNotMatch(userTurn, /Autonomous run/);

  let sendTurn = buildMessageBrief({
    frame: {
      id: 'cont_1',
      type: 'UserMessage',
      authorType: 'system',
      authorID: 'internal:agent-continuation',
      continuationDepth: 3,
      continuation: { kind: 'send' },
      content: { text: 'keep going' },
    },
    agent: { id: 'agent_1' },
  }).text;
  assert.match(sendTurn, /\(Autonomous run — step 3\. No new input since your last step\.\)/);

  let wakeTurn = buildMessageBrief({
    frame: {
      id: 'wake_1',
      type: 'UserMessage',
      authorType: 'system',
      authorID: 'internal:process',
      continuationDepth: 5,
      continuation: { kind: 'exec-wake-on-completion' },
      content: { text: 'process done' },
    },
    agent: { id: 'agent_1' },
  }).text;
  assert.match(wakeTurn, /\(Autonomous run — step 5\. A process you started has completed\.\)/);
});

test('Brief B warns when context is compacting or was trimmed', () => {
  let base = {
    frame: { id: 'msg_1', type: 'UserMessage', authorType: 'user', authorID: 'usr_1', content: { text: 'go' } },
    agent: { id: 'agent_1' },
  };

  let normal = buildMessageBrief(base).text;
  assert.doesNotMatch(normal, /KNOWN TO BE MISSING/);

  let compacting = buildMessageBrief({
    ...base,
    contextMemory: { compactionPending: true },
  }).text;
  assert.match(compacting, /!!!WARNING!!! Context compaction is underway/);
  assert.match(compacting, /KNOWN TO BE MISSING FROM YOUR MEMORY/);
  assert.match(compacting, /runtime will resume you when it completes/);
  assert.doesNotMatch(compacting, /schedule a short timer/);

  let trimmed = buildMessageBrief({
    ...base,
    contextMemory: { contextTrimmed: true },
  }).text;
  assert.match(trimmed, /!!!WARNING!!! Context was trimmed to fit the model window/);
  assert.match(trimmed, /KNOWN TO BE MISSING FROM YOUR MEMORY/);
});


test('consecutive turns keep the user prefix ahead of Brief A and dynamic context', () => {
  let session = {
    id: 'ses_cache',
    participantAgentIDs: [ 'agent_1' ],
    participantUserIDs: [ 'usr_1' ],
    coordinatorAgentID: 'agent_1',
  };
  let firstFrame = {
    id: 'msg_cache_1',
    type: 'UserMessage',
    order: 1,
    authorType: 'user',
    authorID: 'usr_1',
    content: { text: 'stable user request' },
  };
  let base = {
    agent: { id: 'agent_1' },
    session,
    frames: [],
  };

  let first = buildModelMessages({
    ...base,
    frame: firstFrame,
    frames: [ firstFrame ],
  });
  assert.ok(first.at(-1).content.startsWith('stable user request\n\n' + START_BRIEF_BANNER_PREFIX));

  // The captured message text is what history replays on the next turn.
  firstFrame.content.modelPrompt = { messageText: 'stable user request' };
  let second = buildModelMessages({
    ...base,
    frame: { id: 'msg_cache_2', type: 'UserMessage', order: 3, authorType: 'user', authorID: 'usr_1', content: { text: 'next request' } },
    frames: [
      firstFrame,
      { id: 'agent_cache_1', type: 'AgentMessage', order: 2, authorID: 'agent_1', content: { text: 'prior answer' } },
    ],
  });

  let firstText = promptText(first);
  let secondText = promptText(second);
  let commonLength = commonPrefixLength(firstText, secondText);
  let common = firstText.slice(0, commonLength);
  assert.ok(common.trimEnd().endsWith('stable user request'), 'cache reuse reaches the end of the prior user text');
  assert.ok(common.length > SESSION_SYSTEM_PROMPT.length + 'stable user request'.length,
    'the cached prefix is larger than the system message alone');
});

function promptText(messages) {
  return messages.map((message) => `[${message.role}]\n${message.content}`).join('\n');
}

function commonPrefixLength(left, right) {
  let length = Math.min(left.length, right.length);
  let index = 0;
  while (index < length && left[index] === right[index])
    index++;
  return index;
}

test('a historical compaction prompt captured on a user message is never replayed as the user turn', async () => {
  let { frameToModelTurn } = await import('../../../src/core/plugins/agent-model-context.mjs');
  let turn = frameToModelTurn({
    id: 'msg_1',
    type: 'UserMessage',
    authorType: 'user',
    content: {
      text: 'Please commit and sync.',
      modelPrompt: {
        messageText: 'This is the context memory of another Kikx agent.\n' + 'x'.repeat(100000),
      },
    },
  });
  assert.deepEqual(turn, { role: 'user', content: 'Please commit and sync.' });
});
