'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { CompactCommand } from '../../../src/core/commands/index.mjs';
import { parseSlashCommand } from '../../../src/core/commands/slash-command-frame-plugin.mjs';

// Owner ask (2026-12-19): `/compact <instructions>` — the compaction bot must
// receive the user's guidance (e.g. `/compact Please STRIP all information
// related to X`) alongside its normal compaction job.

function createHarness() {
  let calls = [];
  let compactionService = {
    startManualCompaction(input) {
      calls.push(input);
      return Promise.resolve(null);
    },
  };
  let engine = { toArray: () => [], get: () => null };
  let command = new CompactCommand({ engine });
  return { command, calls, compactionService, engine };
}

test('/compact forwards its trailing text to startManualCompaction as user instructions', async () => {
  let { command, calls, compactionService } = createHarness();
  let frame = {
    id: 'frame_1',
    sessionID: 'ses_1',
    type: 'UserMessage',
    content: { text: '/compact Please STRIP all information related to X' },
  };

  let result = await command.execute({
    command: 'compact',
    args: 'Please STRIP all information related to X',
    frame,
    session: { id: 'ses_1' },
    services: { compactionService },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].instructions, 'Please STRIP all information related to X');
  assert.equal(calls[0].triggerFrame, frame);
  assert.equal(calls[0].session.id, 'ses_1');
  assert.equal(result.status, 'ok');
});

test('/compact with no trailing text passes no user instructions', async () => {
  let { command, calls, compactionService } = createHarness();
  let frame = { id: 'frame_2', sessionID: 'ses_1', type: 'UserMessage', content: { text: '/compact' } };

  await command.execute({
    command: 'compact',
    args: '',
    frame,
    session: { id: 'ses_1' },
    services: { compactionService },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].instructions, undefined, 'empty args must not forward an empty instruction string');
});

test('parseSlashCommand exposes the /compact instruction text as args (whitespace-trimmed)', () => {
  let parsed = parseSlashCommand('/compact Please STRIP all information related to X');
  assert.equal(parsed.name, 'compact');
  assert.equal(parsed.args, 'Please STRIP all information related to X');

  assert.equal(parseSlashCommand('/compact').args, '');
  assert.equal(parseSlashCommand('/compact   ').args, '');
});
