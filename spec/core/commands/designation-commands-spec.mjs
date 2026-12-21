'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import * as Commands from '../../../src/core/commands/index.mjs';
import {
  ClearCompactionBotCommand,
  SetCompactionBotCommand,
} from '../../../src/core/commands/index.mjs';

// Owner Vision 2026-12-21 (§3.1.2): the session-level coordinator designation
// commands are retired — coordinator status is the agent-level Coordinator
// checkbox. The compaction-bot designation commands stay.

test('the coordinator designation commands are retired from the command surface', () => {
  assert.equal(Commands.SetCoordinatorBotCommand, undefined);
  assert.equal(Commands.ClearCoordinatorBotCommand, undefined);
});

test('/set-compaction-bot assigns the session compaction bot', async () => {
  let session = createSession([ 'agent_1', 'agent_2' ]);
  let frameRuntime = createFrameRuntime(session);
  let services = createServices(frameRuntime, { Agent1: { id: 'agent_1', name: 'Agent One' } });
  let command = new SetCompactionBotCommand();

  let result = await command.execute({ args: 'Agent1', frame: createFrame(), session, services });

  assert.equal(result.status, 'ok');
  assert.match(result.message, /Compaction bot set to Agent One/);
  assert.equal(session.compactionAgentID, 'agent_1');
  assert.deepEqual(frameRuntime.calls, [ { sessionID: 'ses_1', input: { compactionAgentID: 'agent_1' } } ]);
});

test('/set-compaction-bot accepts quoted and spaced agent names', async () => {
  let session = createSession([ 'agent_1' ]);
  let frameRuntime = createFrameRuntime(session);
  let services = createServices(frameRuntime, { 'Mr. Bennett': { id: 'agent_1', name: 'Mr. Bennett' } });
  let command = new SetCompactionBotCommand();

  let result = await command.execute({ args: '"Mr. Bennett"', frame: createFrame(), session, services });

  assert.equal(result.status, 'ok');
  assert.equal(session.compactionAgentID, 'agent_1');
});

test('/clear-compaction-bot clears an unset field with a clear message', async () => {
  let session = createSession([ 'agent_1' ]);
  let frameRuntime = createFrameRuntime(session);
  let services = createServices(frameRuntime, {});
  let command = new ClearCompactionBotCommand();

  let result = await command.execute({ frame: createFrame(), session, services });

  assert.equal(result.status, 'ok');
  assert.match(result.message, /No compaction bot was set/);
  assert.deepEqual(frameRuntime.calls, [ { sessionID: 'ses_1', input: { compactionAgentID: null } } ]);
});

test('argless set-compaction-bot explains usage and never mutates session state', async () => {
  let session = createSession([ 'agent_1' ]);
  let frameRuntime = createFrameRuntime(session);
  let services = createServices(frameRuntime, {});
  let result = await new SetCompactionBotCommand().execute({ args: '', frame: createFrame(), session, services });

  assert.equal(result.status, 'error');
  assert.equal(result.message, 'Usage: /set-compaction-bot <agent>');
  assert.equal(session.compactionAgentID, null);
  assert.deepEqual(frameRuntime.calls, []);
});

test('/set-compaction-bot rejects a target that is not a session participant and lists the current ones', async () => {
  let session = createSession([ 'agent_1', 'agent_2' ]);
  let frameRuntime = createFrameRuntime(session);
  let services = createServices(frameRuntime, { Outsider: { id: 'agent_outsider', name: 'Outsider' } });
  let command = new SetCompactionBotCommand();

  await assert.rejects(
    () => command.execute({ args: 'Outsider', frame: createFrame(), session, services }),
    /must be a session participant: Outsider\. Current participants: agent_1, agent_2\./,
  );

  assert.equal(session.compactionAgentID, null);
  assert.deepEqual(frameRuntime.calls, []);
});

test('/set-compaction-bot rejects an unknown agent reference with a 404', async () => {
  let session = createSession([ 'agent_1' ]);
  let frameRuntime = createFrameRuntime(session);
  let services = createServices(frameRuntime, {});
  let command = new SetCompactionBotCommand();

  await assert.rejects(
    () => command.execute({ args: 'Ghost', frame: createFrame(), session, services }),
    (error) => error.status === 404 && /Agent not found/.test(error.message),
  );

  assert.deepEqual(frameRuntime.calls, []);
});

test('designation commands fall back to the runtime session when none is passed', async () => {
  let session = createSession([ 'agent_2' ]);
  let frameRuntime = createFrameRuntime(session);
  let services = createServices(frameRuntime, { Agent2: { id: 'agent_2', name: 'Agent Two' } });

  let result = await new SetCompactionBotCommand().execute({ args: 'Agent2', frame: createFrame(), services });

  assert.equal(result.status, 'ok');
  assert.equal(session.compactionAgentID, 'agent_2');
});

function createSession(participantAgentIDs) {
  return {
    id: 'ses_1',
    participantAgentIDs: participantAgentIDs.slice(),
    compactionAgentID: null,
  };
}

function createFrame() {
  return { id: 'msg_1', sessionID: 'ses_1' };
}

function createFrameRuntime(session) {
  let calls = [];
  return {
    calls,
    getSession() {
      return session;
    },
    async updateSession(sessionID, input) {
      calls.push({ sessionID, input });
      if (Object.hasOwn(input, 'compactionAgentID'))
        session.compactionAgentID = input.compactionAgentID;

      return session;
    },
  };
}

function createServices(frameRuntime, agentsByReference) {
  return {
    frameRuntime,
    agentManager: {
      async resolveAgent(reference) {
        let agent = agentsByReference[reference];
        if (!agent) {
          let error = new Error(`Agent not found: ${reference}`);
          error.status = 404;
          throw error;
        }

        return agent;
      },
    },
  };
}
