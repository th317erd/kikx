'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ClearCompactionBotCommand,
  ClearCoordinatorBotCommand,
  SetCompactionBotCommand,
  SetCoordinatorBotCommand,
} from '../../../src/core/commands/index.mjs';

test('/set-coordinator-bot assigns and reassigns the session coordinator', async () => {
  let session = createSession([ 'agent_1', 'agent_2' ]);
  let frameRuntime = createFrameRuntime(session);
  let services = createServices(frameRuntime, { Agent2: { id: 'agent_2', name: 'Agent Two' } });
  let command = new SetCoordinatorBotCommand();

  let first = await command.execute({ args: 'Agent2', frame: createFrame(), session, services });
  assert.equal(first.status, 'ok');
  assert.equal(session.coordinatorAgentID, 'agent_2');
  assert.deepEqual(frameRuntime.calls, [ { sessionID: 'ses_1', input: { coordinatorAgentID: 'agent_2' } } ]);

  let second = await command.execute({ args: 'Agent2', frame: createFrame(), session, services });
  assert.equal(second.status, 'ok');
  assert.equal(session.coordinatorAgentID, 'agent_2');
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

test('/clear-coordinator-bot clears the assignment and is idempotent', async () => {
  let session = createSession([ 'agent_1' ]);
  session.coordinatorAgentID = 'agent_1';
  let frameRuntime = createFrameRuntime(session);
  let services = createServices(frameRuntime, {});
  let command = new ClearCoordinatorBotCommand();

  let cleared = await command.execute({ frame: createFrame(), session, services });
  assert.equal(cleared.status, 'ok');
  assert.equal(session.coordinatorAgentID, null);
  assert.match(cleared.message, /Coordinator bot cleared/);

  let again = await command.execute({ frame: createFrame(), session, services });
  assert.equal(again.status, 'ok');
  assert.match(again.message, /No coordinator bot was set/);
  assert.equal(session.coordinatorAgentID, null);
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

test('argless set-* commands explain usage and never mutate session state', async () => {
  let cases = [
    [ new SetCoordinatorBotCommand(), 'coordinatorAgentID', '/set-coordinator-bot <agent>' ],
    [ new SetCompactionBotCommand(), 'compactionAgentID', '/set-compaction-bot <agent>' ],
  ];

  for (let [ command, field, usage ] of cases) {
    let session = createSession([ 'agent_1' ]);
    let frameRuntime = createFrameRuntime(session);
    let services = createServices(frameRuntime, {});
    let result = await command.execute({ args: '', frame: createFrame(), session, services });

    assert.equal(result.status, 'error');
    assert.equal(result.message, `Usage: ${usage}`);
    assert.equal(session[field], null);
    assert.deepEqual(frameRuntime.calls, []);
  }
});

test('/set-*-bot rejects a target that is not a session participant and lists the current ones', async () => {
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

test('/set-*-bot rejects an unknown agent reference with a 404', async () => {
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

  let result = await new SetCoordinatorBotCommand().execute({ args: 'Agent2', frame: createFrame(), services });

  assert.equal(result.status, 'ok');
  assert.equal(session.coordinatorAgentID, 'agent_2');
});

function createSession(participantAgentIDs) {
  return {
    id: 'ses_1',
    participantAgentIDs: participantAgentIDs.slice(),
    coordinatorAgentID: null,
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
      if (Object.hasOwn(input, 'coordinatorAgentID'))
        session.coordinatorAgentID = input.coordinatorAgentID;

      if (Object.hasOwn(input, 'compactionAgentID'))
        session.compactionAgentID = input.compactionAgentID;

      return session;
    },
  };
}

function createServices(frameRuntime, agentsByReference, agentManagerExtras = {}) {
  return {
    frameRuntime,
    agentManager: {
      ...agentManagerExtras,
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

// Owner ruling (2026-12-01): "New coordinators should start with it by
// default" — coordinator-default is the designated default template, but
// naming it the default is not the same as a new coordinator *getting* it: the
// session field only records who the coordinator is. These pin the missing half.
//
// The rule is deliberately a DEFAULT, not an override: an agent that already
// carries its own script keeps it (the same derive/override rule the Vision
// uses). Designation must also never fail because of this: the coordinator was
// already assigned, so a script promotion problem may not undo the role.
test('designating a scriptless agent as coordinator gives it the default template', async () => {
  let session = createSession([ 'agent_1', 'agent_2' ]);
  let frameRuntime = createFrameRuntime(session);
  let promoted = [];
  let services = createServices(frameRuntime, {
    Agent2: { id: 'agent_2', name: 'Agent Two', behaviorScript: '' },
  }, {
    async updateAgentScript(agentID, script, options) {
      promoted.push({ agentID, scriptID: null, hasIR: Boolean(options?.ir) });
      return { id: agentID, behaviorScript: 'materialized' };
    },
  });

  let result = await new SetCoordinatorBotCommand().execute({ args: 'Agent2', frame: createFrame(), session, services });

  assert.equal(result.status, 'ok');
  assert.equal(session.coordinatorAgentID, 'agent_2');
  assert.equal(promoted.length, 1);
  assert.equal(promoted[0].agentID, 'agent_2');
  assert.equal(promoted[0].hasIR, true, 'the default must be written compiled, or next-step cannot step it');
});

test('designation leaves an agent that already has its own script alone', async () => {
  let session = createSession([ 'agent_1', 'agent_2' ]);
  let frameRuntime = createFrameRuntime(session);
  let promoted = [];
  let services = createServices(frameRuntime, {
    Agent2: { id: 'agent_2', name: 'Agent Two', behaviorScript: 'SCRIPT mine\n\nphase 1_own {\n  >>>mine<<<\n  END\n}\n' },
  }, {
    async updateAgentScript(agentID) {
      promoted.push(agentID);
      return { id: agentID };
    },
  });

  let result = await new SetCoordinatorBotCommand().execute({ args: 'Agent2', frame: createFrame(), session, services });

  assert.equal(result.status, 'ok');
  assert.equal(session.coordinatorAgentID, 'agent_2');
  assert.deepEqual(promoted, [], 'an authored script is the override — never replace it');
});

test('a script promotion failure still assigns the coordinator', async () => {
  let session = createSession([ 'agent_1', 'agent_2' ]);
  let frameRuntime = createFrameRuntime(session);
  let services = createServices(frameRuntime, {
    Agent2: { id: 'agent_2', name: 'Agent Two', behaviorScript: '' },
  }, {
    async updateAgentScript() {
      throw new Error('store offline');
    },
  });

  let result = await new SetCoordinatorBotCommand().execute({ args: 'Agent2', frame: createFrame(), session, services });

  assert.equal(result.status, 'ok');
  assert.equal(session.coordinatorAgentID, 'agent_2');
});

