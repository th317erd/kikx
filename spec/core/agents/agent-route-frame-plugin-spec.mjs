'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { AgentRouteFramePlugin } from '../../../src/core/agents/agent-route-frame-plugin.mjs';
import { postAgentSessionMessage } from '../../../src/core/tools/session-tool-helpers.mjs';
import { CommandRegistry } from '../../../src/core/commands/index.mjs';
import { AgentInterface, PluginRegistry } from '../../../src/core/plugins/index.mjs';
import { FrameRouter } from '../../../src/core/routing/index.mjs';
import { FrameRuntime } from '../../../src/core/runtime/frame-runtime.mjs';
import { createSocialRoleService } from '../../../plugins/social-roles/index.mjs';
import {
  MAX_AUTONOMOUS_CHAIN_STEPS,
  AUTONOMOUS_PAUSE_NOTICE_TEXT,
} from '../../../src/core/runtime/autonomous-chain.mjs';

class StreamingAgentProvider extends AgentInterface {
  static pluginID = 'streaming-agent';

  async *run(params = {}) {
    params.services.calls.push({
      method: 'response-frame-before-run',
      responseFrame: params.responseFrame,
    });
    params.services.calls.push({
      method: 'run',
      agentID: params.agent.id,
      apiKey: params.secrets.apiKey,
      frameType: params.frame.type,
      frameAuthorID: params.frame.authorID || null,
      agentRoute: params.frame.agentRoute || null,
      responseFrameAgentRoute: params.responseFrame?.agentRoute || null,
      text: params.frame.content.text,
      responseFrameID: params.responseFrameID,
      responseFrameIDMatchesFrame: params.responseFrameID === params.responseFrame?.id,
      frameTypes: params.frames.map((frame) => frame.type),
      isCoordinator: params.isCoordinator,
      coordinatorAgentID: params.coordinatorAgentID,
      coordinated: params.frame.coordinated === true,
      mentions: params.frame.mentions || {},
      participantAgents: params.participantAgents,
      todoState: params.todoState,
      cwdState: params.cwdState,
    });

    if (params.frame.type === 'AgentMessage') {
      yield {
        type: 'Done',
        content: {
          status: 'null-response',
          usage: { inputTokens: 1, outputTokens: 0 },
        },
      };
      return;
    }

    yield {
      id: 'think_1',
      type: 'AgentThinking',
      phantom: true,
      content: {
        text: 'thinking...',
        thinking: { text: 'thinking...' },
      },
    };
    yield {
      type: 'AgentMessage',
      content: {
        text: `Echo: ${params.frame.content.text}`,
        thinking: { text: 'thinking...' },
      },
    };
    yield {
      type: 'Done',
      content: { usage: { inputTokens: 1, outputTokens: 2 } },
    };
  }
}

class BaseLoopSilentAgentProvider extends AgentInterface {
  static pluginID = 'base-loop-silent-agent';

  async ask(_prompt, params = {}) {
    params.services.calls.push({
      method: 'base-loop-silent',
      agentID: params.agent.id,
    });
    return {
      type: 'AgentMessage',
      content: { text: 'All done without calling end-turn.' },
    };
  }
}

class SuspensionProbeAgentProvider extends AgentInterface {
  static pluginID = 'suspension-probe-agent';

  async *run(params = {}) {
    params.services.calls.push({
      method: 'suspension-probe',
      agentID: params.agent.id,
      suspensionWarning: params.suspensionWarning || null,
    });
    yield {
      type: 'Done',
      content: { status: 'null-response' },
    };
  }
}

class RetryingAgentProvider extends AgentInterface {
  static pluginID = 'retrying-agent';
  static attempts = 0;

  async *run(params = {}) {
    RetryingAgentProvider.attempts += 1;
    params.services.calls.push({ method: 'retrying-run', attempt: RetryingAgentProvider.attempts });
    if (RetryingAgentProvider.attempts === 1) {
      // Mid-stream failure AFTER phantom previews — the 2026-11-05 incident
      // shape (session aaa31337: 45s of phantom thinking/text deltas, then a
      // gateway timeout). Phantom previews are never committed and the retry
      // overwrites them by id, so the ladder must still engage and the turn
      // must recover instead of the error closing it.
      yield { type: 'AgentThinking', phantom: true, content: { text: 'thinking…' } };
      yield { type: 'AgentMessageDelta', phantom: true, content: { delta: 'partial answer', text: 'partial answer' } };
      throw new Error('Ollama stream error: Internal Server Error (ref: test-ref)');
    }

    yield {
      type: 'AgentMessage',
      content: { text: 'Recovered after provider retry' },
    };
    yield {
      type: 'Done',
      content: { status: 'finalized' },
    };
  }
}

class SteeringAgentProvider extends AgentInterface {
  static pluginID = 'steering-agent';

  async *run(params = {}) {
    params.services.calls.push({
      method: 'steering-run',
      agentID: params.agent.id,
      text: params.frame.content.text,
    });

    yield {
      type: 'AgentThinking',
      phantom: true,
      content: { text: 'thinking before steer' },
    };

    await params.services.steeringGate;

    yield {
      type: 'AgentMessage',
      content: { text: `Echo: ${params.frame.content.text}` },
    };
    yield {
      type: 'Done',
      content: { status: 'finalized' },
    };
  }
}

class ForwardingAgentProvider extends AgentInterface {
  static pluginID = 'forwarding-agent';

  async ask(_prompt, params = {}) {
    params.services.calls.push({
      method: 'ask',
      agentID: params.agent.id,
      frameType: params.frame.type,
      frameAuthorID: params.frame.authorID || null,
      isCoordinator: params.isCoordinator,
      coordinated: params.frame.coordinated === true,
    });

    return params.tools['route']({ recipients: [ 'agent_2', 'agent_3' ], note: 'routed by coordinator' });
  }
}

class RemovingForwardingAgentProvider extends AgentInterface {
  static pluginID = 'removing-forwarding-agent';

  async ask(_prompt, params = {}) {
    params.services.calls.push({
      method: 'ask',
      agentID: params.agent.id,
      frameType: params.frame.type,
      isCoordinator: params.isCoordinator,
    });

    return params.tools['route']({ recipients: [ 'agent_2' ], remove: [ 'agent_3' ] });
  }
}

class ServiceForwardingAgentProvider extends AgentInterface {
  static pluginID = 'service-forwarding-agent';
  async *run(params = {}) {
    let priorCalls = params.services.calls.filter((call) => call.method === 'service-forward').length;
    params.services.calls.push({
      method: 'service-forward',
      agentID: params.agent.id,
      isCoordinator: params.isCoordinator,
      coordinated: params.frame.coordinated === true,
    });

    if (priorCalls > 0)
      throw new Error('forward loop detected');

    await params.services.forwardFrame({
      frame: params.frame,
      targets: [ params.agent.id ],
      message: 'target agent attempted to re-forward',
    });

    yield {
      type: 'Done',
      content: {
        status: 'forwarded',
      },
    };
  }
}

class NullResponseAgentProvider extends AgentInterface {
  static pluginID = 'null-response-agent';

  async *run(params = {}) {
    params.services.calls.push({
      method: 'null-response',
      agentID: params.agent.id,
      isCoordinator: params.isCoordinator,
      coordinated: params.frame.coordinated === true,
    });

    yield {
      type: 'Done',
      content: {
        status: 'null-response',
      },
    };
  }
}

class SilentEndTurnAgentProvider extends AgentInterface {
  static pluginID = 'silent-end-turn-agent';

  async ask(_prompt, params = {}) {
    params.services.calls.push({
      method: 'silent-end-turn',
      agentID: params.agent.id,
    });

    return params.tools['end-turn']({ reason: 'nothing to add' });
  }
}

class BlankMessageAgentProvider extends AgentInterface {
  static pluginID = 'blank-message-agent';

  async *run(params = {}) {
    params.services.calls.push({
      method: 'blank-message',
      agentID: params.agent.id,
    });

    yield {
      type: 'AgentMessage',
      content: {
        text: '   ',
      },
    };
    yield {
      type: 'Done',
      content: {
        status: 'complete',
      },
    };
  }
}

class LatePhantomAfterDoneAgentProvider extends AgentInterface {
  static pluginID = 'late-phantom-agent';

  async *run() {
    yield {
      type: 'AgentMessage',
      content: {
        text: 'Final before bad stream.',
      },
    };
    yield {
      type: 'Done',
      content: {
        status: 'finalized',
      },
    };
    yield {
      type: 'AgentThinking',
      phantom: true,
      content: {
        text: 'this should never arrive',
      },
    };
  }
}

class FailingAgentProvider extends AgentInterface {
  static pluginID = 'failing-agent';

  async *run() {
    throw new Error('provider exploded');
  }
}

class StreamingThenFailingAgentProvider extends AgentInterface {
  static pluginID = 'streaming-failing-agent';

  async *run(params = {}) {
    params.services.calls.push({
      method: 'streaming-failing-run',
      agentID: params.agent.id,
    });

    // Emit a streaming phantom exactly as a real provider does via BeginTyping,
    // then fail the turn the way an HTTP 400 mid-stream would after the
    // pre-created placeholder already exists.
    yield {
      id: `${params.responseFrameID}:typing`,
      type: 'BeginTyping',
      phantom: true,
      responseFrameID: params.responseFrameID,
      content: {
        agentID: params.agent.id,
      },
    };
    throw new Error('OpenAI HTTP 400: request (66704 tokens) exceeds the available context size (32768 tokens)');
  }
}

class SilentTerminalAgentProvider extends AgentInterface {
  static pluginID = 'silent-terminal-agent';

  async *run() {
    // A turn that ends without emitting any visible AgentMessage and without a
    // status that triggers placeholder cleanup leaves the pre-created hidden
    // `streaming` placeholder dangling.
    yield {
      type: 'Done',
      content: { status: 'complete' },
    };
  }
}

class SlowAgentProvider extends AgentInterface {
  static pluginID = 'slow-agent';

  async *run(params = {}) {
    params.services.calls.push({
      method: 'slow-run-start',
      agentID: params.agent.id,
      frameType: params.frame.type,
    });

    await params.services.slowAgentGate.promise;

    params.services.calls.push({
      method: 'slow-run-release',
      agentID: params.agent.id,
      frameType: params.frame.type,
    });

    yield {
      type: 'AgentMessage',
      content: {
        text: `Slow echo: ${params.frame.content.text}`,
      },
    };
  }
}

class DeferringAgentProvider extends AgentInterface {
  static pluginID = 'deferring-agent';

  async ask(_prompt, options = {}) {
    options.services.calls.push({
      method: 'deferring-run',
      agentID: options.agent.id,
      frameAuthorID: options.frame.authorID || null,
    });

    if (options.frame.authorID === 'internal:agent-continuation')
      return { type: 'AgentMessage', content: { text: 'Real answer after continuation.' } };

    return {
      type: 'AgentMessage',
      content: { text: 'Should I continue with the next step, or would you like to choose?' },
    };
  }
}

class ContinuingAgentProvider extends AgentInterface {
  static pluginID = 'continuing-agent';

  async *run(params = {}) {
    params.services.calls.push({
      method: 'continuing-run',
      agentID: params.agent.id,
      frameType: params.frame.type,
      parentID: params.frame.parentID || null,
      targetAgentID: params.frame.targetAgentID || null,
      text: params.frame.content?.text || '',
    });

    if (params.frame.authorID === 'internal:agent-continuation') {
      yield {
        type: 'AgentMessage',
        content: {
          text: 'Continued after timer.',
        },
      };
      yield {
        type: 'Done',
        content: {
          status: 'finalized',
        },
      };
      return;
    }

    yield {
      type: 'AgentMessage',
      content: {
        text: 'Initial response before the boomerang.',
      },
    };
    yield {
      type: 'Done',
      content: {
        status: 'respond-and-continue',
        continuation: {
          delayMs: 0,
          continuationPrompt: 'Please run the next step now.',
        },
      },
    };
  }
}

test('production passes the request overhead into prepareAgentContext (the 30% trigger must count the whole request)', async () => {
  // The trigger compares (history + usageOverheadTokens) against a ratio of the
  // window. The builder always accepted the overhead, but nothing in production
  // supplied it, so it was 0 and the trigger measured history alone -- which made
  // it fire at 23.6% of the hard limit on 32k, 128k and 200k alike: EARLY, not
  // late. With the overhead counted it fires at 27.2% / 24.4% / 24.1%.
  // (An earlier draft of this comment claimed 31.3% at 128k and 35.2% at 32k.
  //  That was wrong -- wrong denominator -- and is retired; do not reintroduce it.)
  //
  // This test drives the REAL plugin and records what the compaction service is
  // handed. Removing the pass-through in agent-route-frame-plugin.mjs must turn
  // this red; asserting on the estimator alone would not (that spec is a pure
  // unit of the estimator and stays green without the wiring).
  let seen = [];
  let compactionService = {
    async prepareAgentContext(input) {
      seen.push(input);
      return null;
    },
  };

  let runtime = createRuntime({
    session: { participantAgentIDs: [ 'agent_1' ] },
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Coder',
        pluginID: 'streaming-agent',
        config: { model: 'test-model' },
        secrets: { apiKey: 'sk-test' },
        enabled: true,
      } ],
    ]),
    services: { compactionService },
  });

  await runtime.createSession({ title: 'Scratch', participantAgentIDs: [ 'agent_1' ] });
  await runtime.appendUserMessage('ses_1', { text: 'hello', userID: 'usr_1' });

  assert.equal(seen.length, 1, 'the compaction service must be consulted exactly once');
  let overhead = seen[0].usageOverheadTokens;

  // 0 is precisely the bug: it makes the trigger blind to the prompt.
  assert.ok(
    Number.isInteger(overhead) && overhead > 0,
    `usageOverheadTokens must be a positive integer, got ${overhead}`,
  );

  // It must be big enough to be the system prompt, not a token gesture.
  assert.ok(
    overhead > 500,
    `the system prompt alone is far larger than ${overhead} tokens`,
  );
});

test('AgentRouteFramePlugin dispatches normal user messages to invited provider plugins', async () => {
  let runtime = createRuntime({
    session: {
      participantAgentIDs: [ 'agent_1' ],
    },
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Coder',
        pluginID: 'streaming-agent',
        config: { model: 'test-model' },
        secrets: { apiKey: 'sk-test' },
        enabled: true,
        isCoordinator: true,
      } ],
    ]),
  });

  await runtime.createSession({ title: 'Scratch', participantAgentIDs: [ 'agent_1' ] });
  let phantoms = [];
  runtime.requireSessionEntry('ses_1').frameEngine.on('frame:phantom', ({ frame }) => phantoms.push(frame));

  await runtime.appendUserMessage('ses_1', { text: 'hello', userID: 'usr_1' });

  let frames = await runtime.listFrames('ses_1');
  let rawFrames = runtime.requireSessionEntry('ses_1').frameEngine.toArray();
  assert.equal(runtime.services.calls[0].method, 'response-frame-before-run');
  assert.equal(runtime.services.calls[0].responseFrame.id, 'agent_frame_1');
  assert.equal(runtime.services.calls[0].responseFrame.type, 'AgentMessage');
  assert.equal(runtime.services.calls[0].responseFrame.hidden, true);
  assert.equal(runtime.services.calls[0].responseFrame.authorDisplayName, 'Coder');
  assert.deepEqual(runtime.services.calls[0].responseFrame.content, {
    text: '',
    thinking: {
      text: '',
      status: 'pending',
    },
    status: 'streaming',
  });
  assert.deepEqual(runtime.services.calls[1], {
    method: 'run',
    agentID: 'agent_1',
    apiKey: 'sk-test',
    frameType: 'UserMessage',
    frameAuthorID: 'usr_1',
    agentRoute: null,
    responseFrameAgentRoute: {
      rootFrameID: 'msg_1',
      sourceFrameID: 'msg_1',
      path: [ 'agent_1' ],
    },
    text: 'hello',
    responseFrameID: 'agent_frame_1',
    responseFrameIDMatchesFrame: true,
    frameTypes: [ 'UserMessage' ],
    isCoordinator: true,
    coordinatorAgentID: 'agent_1',
    coordinated: false,
    mentions: {},
    participantAgents: [
      {
        id: 'agent_1',
        name: 'Coder',
        pluginID: 'streaming-agent',
      },
    ],
    todoState: null,
    cwdState: null,
  });
  assert.deepEqual(phantoms.map((frame) => frame.type), [ 'AgentThinking' ]);
  assert.deepEqual(frames.map((frame) => frame.type), [ 'UserMessage', 'AgentMessage' ]);
  assert.deepEqual(rawFrames.map((frame) => frame.type), [ 'UserMessage', 'AgentMessage', 'MessageDone' ]);
  assert.equal(frames[1].id, 'agent_frame_1');
  assert.equal(frames[1].parentID, 'msg_1');
  assert.equal(frames[1].interactionID, 'int_1');
  assert.equal(frames[1].authorType, 'agent');
  assert.equal(frames[1].authorID, 'agent_1');
  assert.equal(frames[1].authorDisplayName, 'Coder');
  assert.equal(frames[1].hidden, false);
  assert.equal(frames[1].content.text, 'Echo: hello');
  assert.deepEqual(frames[1].content.thinking, {
    text: 'thinking...',
    status: 'complete',
  });
  assert.equal(frames[1].content.status, 'complete');
  assert.equal(frames[1].state.lifecycle.status, 'closed');
  assert.equal(frames[1].state.lifecycle.reason, 'complete');
  assert.equal(frames[1].state.lifecycle.closedAt, 1000);
  assert.equal(typeof frames[1].state.lifecycle.closedClock, 'string');
  assert.equal(rawFrames[2].id, 'agent_frame_1:done');
  assert.equal(rawFrames[2].parentID, 'agent_frame_1');
  assert.equal(rawFrames[2].hidden, true);
  assert.equal(rawFrames[2].content.frameID, 'agent_frame_1');
  assert.equal(rawFrames[2].state.lifecycle.status, 'closed');
  assert.deepEqual(frames[0].tokenUsage, {
    'streaming-agent': {
      createdAt: 1000,
      inputTokens: 1,
      readTokens: 1,
      tokensUsed: 1,
      updatedAt: 1000,
    },
  });
  assert.deepEqual(frames[1].tokenUsage, {
    'streaming-agent': {
      createdAt: 1000,
      inputTokens: 1,
      outputTokens: 2,
      readTokens: 1,
      tokensUsed: 3,
      updatedAt: 1000,
      writeTokens: 2,
    },
  });
  assert.deepEqual(runtime.services.tokenUsage.calls, [{
    serviceKey: 'streaming-agent',
    usage: {
      inputTokens: 1,
      outputTokens: 2,
      readTokens: 1,
      serviceKey: '',
      tokensUsed: 3,
      tracked: false,
      writeTokens: 2,
    },
    options: { sessionId: 'ses_1', updatedAt: 1000 },
  }]);
  assert.equal(phantoms[0].id, 'think_1');
  assert.equal(phantoms[0].responseFrameID, 'agent_frame_1');
  assert.equal(phantoms[0].parentID, 'msg_1');
  assert.equal(phantoms[0].authorDisplayName, 'Coder');
});

test('AgentRouteFramePlugin routes normal user messages to the coordinator only', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Coder',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-one' },
        enabled: true,
      } ],
      [ 'agent_2', {
        id: 'agent_2',
        name: 'Reviewer',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-two' },
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_1', 'agent_2' ],
    coordinatorAgentID: 'agent_2',
  });
  await runtime.appendUserMessage('ses_1', { text: 'hello', userID: 'usr_1' });

  let calls = runtime.services.calls
    .filter((call) => call.method === 'run' && call.frameType === 'UserMessage');
  // Only the coordinator is triggered for an unaddressed user message; every
  // other agent still receives it as passive context (params.frames), but does
  // not run.
  assert.deepEqual(calls.map((call) => call.agentID), [ 'agent_2' ]);
  assert.equal(calls[0].apiKey, 'sk-two');
  assert.equal(calls[0].isCoordinator, true);
  assert.equal(calls[0].coordinatorAgentID, 'agent_2');
  assert.deepEqual(calls[0].responseFrameAgentRoute.path, [ 'agent_2' ]);
});

test('AgentRouteFramePlugin routes user messages to explicit recipients plus the coordinator', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Coder',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-one' },
        enabled: true,
      } ],
      [ 'agent_2', {
        id: 'agent_2',
        name: 'Reviewer',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-two' },
        enabled: true,
      } ],
      [ 'agent_3', {
        id: 'agent_3',
        name: 'Observer',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-three' },
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_1', 'agent_2', 'agent_3' ],
    coordinatorAgentID: 'agent_1',
  });
  await runtime.appendUserMessage('ses_1', {
    text: 'Reviewer, take a look.',
    userID: 'usr_1',
    recipients: [ 'agent_2' ],
  });

  let calls = runtime.services.calls
    .filter((call) => call.method === 'run' && call.frameType === 'UserMessage');
  // Coordinator is always triggered (it is the router); the explicit recipient
  // is triggered too. Non-recipients stay as passive context only.
  assert.deepEqual(calls.map((call) => call.agentID).sort(), [ 'agent_1', 'agent_2' ]);
});

test('AgentRouteFramePlugin routes visible agent messages back to the coordinator only', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Speaker',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-one' },
        enabled: true,
      } ],
      [ 'agent_2', {
        id: 'agent_2',
        name: 'Listener A',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-two' },
        enabled: true,
      } ],
      [ 'agent_3', {
        id: 'agent_3',
        name: 'Listener B',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-three' },
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_1', 'agent_2', 'agent_3' ],
    coordinatorAgentID: 'agent_1',
  });
  let entry = runtime.requireSessionEntry('ses_1');
  entry.frameEngine.merge([{
    id: 'agent_msg_1',
    type: 'AgentMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    parentID: 'user_msg_1',
    authorType: 'agent',
    authorID: 'agent_2',
    authorDisplayName: 'Listener A',
    hidden: false,
    content: {
      text: 'Agent two has a point.',
      status: 'complete',
    },
    agentRoute: {
      rootFrameID: 'user_msg_1',
      sourceFrameID: 'user_msg_1',
      path: [ 'agent_2' ],
    },
  }]);
  await runtime.flush();

  let calls = runtime.services.calls
    .filter((call) => call.method === 'run' && call.frameType === 'AgentMessage');
  // An agent reply re-wakes only the coordinator (the router); peers stay as
  // passive context and do not run.
  assert.deepEqual(calls.map((call) => call.agentID), [ 'agent_1' ]);
  assert.deepEqual(calls.map((call) => call.frameAuthorID), [ 'agent_2' ]);
  assert.deepEqual(calls.map((call) => call.text), [ 'Agent two has a point.' ]);
  assert.deepEqual(calls.map((call) => call.responseFrameAgentRoute.path), [ [ 'agent_2', 'agent_1' ] ]);
});

test('AgentRouteFramePlugin ignores hidden and streaming agent message placeholders', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Speaker',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-one' },
        enabled: true,
      } ],
      [ 'agent_2', {
        id: 'agent_2',
        name: 'Listener',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-two' },
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_1', 'agent_2' ],
    coordinatorAgentID: 'agent_1',
  });
  let entry = runtime.requireSessionEntry('ses_1');
  entry.frameEngine.merge([{
    id: 'hidden_agent_msg',
    type: 'AgentMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    parentID: 'user_msg_1',
    authorType: 'agent',
    authorID: 'agent_1',
    hidden: true,
    content: {
      text: '',
      status: 'streaming',
    },
    agentRoute: {
      rootFrameID: 'user_msg_1',
      sourceFrameID: 'user_msg_1',
      path: [ 'agent_1' ],
    },
  }, {
    id: 'visible_streaming_agent_msg',
    type: 'AgentMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    parentID: 'user_msg_1',
    authorType: 'agent',
    authorID: 'agent_1',
    hidden: false,
    content: {
      text: 'partial',
      status: 'streaming',
    },
    agentRoute: {
      rootFrameID: 'user_msg_1',
      sourceFrameID: 'user_msg_1',
      path: [ 'agent_1' ],
    },
  }]);
  await runtime.flush();

  assert.deepEqual(runtime.services.calls.filter((call) => call.method === 'run'), []);
});

test('AgentRouteFramePlugin routes second-hop agent responses to the coordinator only', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Speaker',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-one' },
        enabled: true,
      } ],
      [ 'agent_2', {
        id: 'agent_2',
        name: 'Listener A',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-two' },
        enabled: true,
      } ],
      [ 'agent_3', {
        id: 'agent_3',
        name: 'Listener B',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-three' },
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_1', 'agent_2', 'agent_3' ],
    coordinatorAgentID: 'agent_1',
  });
  let entry = runtime.requireSessionEntry('ses_1');
  entry.frameEngine.merge([{
    id: 'agent_reply_1',
    type: 'AgentMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    parentID: 'agent_msg_1',
    authorType: 'agent',
    authorID: 'agent_2',
    authorDisplayName: 'Listener A',
    hidden: false,
    content: {
      text: 'Replying to the first agent.',
      status: 'complete',
    },
    agentRoute: {
      rootFrameID: 'user_msg_1',
      sourceFrameID: 'agent_msg_1',
      path: [ 'agent_1', 'agent_2' ],
    },
  }]);
  await runtime.flush();

  let calls = runtime.services.calls
    .filter((call) => call.method === 'run' && call.frameType === 'AgentMessage');
  // Only the coordinator is re-woken; the other peer (agent_3) is context only.
  assert.deepEqual(calls.map((call) => call.agentID), [ 'agent_1' ]);
  assert.deepEqual(calls.map((call) => call.frameAuthorID), [ 'agent_2' ]);
});

test('AgentRouteFramePlugin does not rebroadcast agent messages to agents that already answered the same root turn', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Coordinator',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-one' },
        enabled: true,
      } ],
      [ 'agent_2', {
        id: 'agent_2',
        name: 'Worker',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-two' },
        enabled: true,
      } ],
      [ 'agent_3', {
        id: 'agent_3',
        name: 'Observer',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-three' },
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_1', 'agent_2', 'agent_3' ],
    coordinatorAgentID: 'agent_1',
  });
  let entry = runtime.requireSessionEntry('ses_1');
  entry.frameEngine.merge([{
    id: 'user_msg_1',
    type: 'UserMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    authorType: 'user',
    hidden: false,
    content: { text: 'please do a task' },
  }, {
    id: 'agent_1_root_reply',
    type: 'AgentMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    parentID: 'user_msg_1',
    authorType: 'agent',
    authorID: 'agent_1',
    hidden: false,
    content: { text: 'I can help.', status: 'complete' },
    agentRoute: {
      rootFrameID: 'user_msg_1',
      sourceFrameID: 'user_msg_1',
      path: [ 'agent_1' ],
    },
  }, {
    id: 'agent_2_root_reply',
    type: 'AgentMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    parentID: 'user_msg_1',
    authorType: 'agent',
    authorID: 'agent_2',
    hidden: false,
    content: { text: 'I already handled it.', status: 'complete' },
    agentRoute: {
      rootFrameID: 'user_msg_1',
      sourceFrameID: 'user_msg_1',
      path: [ 'agent_2' ],
    },
  }], { silent: true });

  entry.frameEngine.merge([{
    id: 'agent_1_followup',
    type: 'AgentMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    parentID: 'agent_2_root_reply',
    authorType: 'agent',
    authorID: 'agent_1',
    hidden: false,
    content: {
      text: 'I see agent two handled it.',
      status: 'complete',
    },
    agentRoute: {
      rootFrameID: 'user_msg_1',
      sourceFrameID: 'agent_2_root_reply',
      path: [ 'agent_2', 'agent_1' ],
    },
  }]);
  await runtime.flush();

  let calls = runtime.services.calls
    .filter((call) => call.method === 'run' && call.frameType === 'AgentMessage');
  // The coordinator already answered the root; the follow-up from agent_1 must
  // not re-wake it, and no peer is triggered (context only).
  assert.deepEqual(calls, []);
});

test('AgentRouteFramePlugin does not route coordinated replays to agents already handling the source frame', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Coordinator',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-one' },
        enabled: true,
      } ],
      [ 'agent_2', {
        id: 'agent_2',
        name: 'Worker A',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-two' },
        enabled: true,
      } ],
      [ 'agent_3', {
        id: 'agent_3',
        name: 'Worker B',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-three' },
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_1', 'agent_2', 'agent_3' ],
    coordinatorAgentID: 'agent_1',
  });
  let entry = runtime.requireSessionEntry('ses_1');
  entry.frameEngine.merge([{
    id: 'user_msg_1',
    type: 'UserMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    authorType: 'user',
    content: { text: 'Worker A, please handle this.' },
    mentions: {
      agent_2: { id: 'agent_2', type: 'agent', name: 'Worker A' },
      agent_3: { id: 'agent_3', type: 'agent', name: 'Worker B' },
    },
    coordinated: true,
    hidden: false,
  }, {
    id: 'agent_2_placeholder',
    type: 'AgentMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    parentID: 'user_msg_1',
    authorType: 'agent',
    authorID: 'agent_2',
    hidden: true,
    deleted: false,
    content: {
      text: '',
      status: 'streaming',
    },
    agentRoute: {
      rootFrameID: 'user_msg_1',
      sourceFrameID: 'user_msg_1',
      path: [ 'agent_2' ],
    },
  }]);
  await runtime.flush();

  let calls = runtime.services.calls
    .filter((call) => call.method === 'run' && call.frameType === 'UserMessage');
  assert.deepEqual(calls.map((call) => call.agentID), [ 'agent_3' ]);
  assert.equal(calls[0].coordinated, true);
});

test('AgentRouteFramePlugin passes all session agent names without secrets to providers', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Iron-Hand McGuffin',
        pluginID: 'streaming-agent',
        config: { model: 'coordinator-model' },
        secrets: { apiKey: 'sk-one' },
        enabled: true,
      } ],
      [ 'agent_2', {
        id: 'agent_2',
        name: 'Mr. Bennett',
        pluginID: 'streaming-agent',
        config: { model: 'target-model' },
        secrets: { apiKey: 'sk-two' },
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_1', 'agent_2' ],
    coordinatorAgentID: 'agent_1',
  });
  await runtime.appendUserMessage('ses_1', { text: 'what is your favorite color?', userID: 'usr_1' });

  let call = runtime.services.calls.find((entry) => entry.method === 'run');
  assert.ok(call);
  assert.deepEqual(call.participantAgents, [
    {
      id: 'agent_1',
      name: 'Iron-Hand McGuffin',
      pluginID: 'streaming-agent',
    },
    {
      id: 'agent_2',
      name: 'Mr. Bennett',
      pluginID: 'streaming-agent',
    },
  ]);
});

test('AgentRouteFramePlugin passes per-agent todo state to providers', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Planner',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-test' },
        enabled: true,
      } ],
    ]),
    services: {
      agentTodoStore: {
        async getTodoState(agentID, sessionID) {
          assert.equal(sessionID, 'ses_1');
          return {
            agentID,
            sessionID,
            items: [ {
              id: 'todo_1',
              title: 'Verify todo primer',
              status: 'pending',
              children: [],
            } ],
            focus: {
              itemID: 'todo_1',
              childID: null,
              name: 'Verify todo primer',
              setAt: 123,
            },
            updatedAt: 123,
          };
        },
      },
    },
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_1' ],
    coordinatorAgentID: 'agent_1',
  });
  await runtime.appendUserMessage('ses_1', { text: 'hello', userID: 'usr_1' });

  let call = runtime.services.calls.find((entry) => entry.method === 'run');
  assert.equal(call.todoState.agentID, 'agent_1');
  assert.equal(call.todoState.items[0].title, 'Verify todo primer');
  assert.equal(call.todoState.focus.name, 'Verify todo primer');
});

test('AgentRouteFramePlugin passes per-agent session cwd state to providers', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Shell Planner',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-test' },
        enabled: true,
      } ],
    ]),
    services: {
      agentCwdStore: {
        async getCWD(agentID, sessionID) {
          return {
            agentID,
            sessionID,
            cwd: '/tmp/kikx-shell-planner',
            configured: true,
            updatedAt: 123,
          };
        },
      },
    },
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_1' ],
    coordinatorAgentID: 'agent_1',
  });
  await runtime.appendUserMessage('ses_1', { text: 'hello', userID: 'usr_1' });

  let call = runtime.services.calls.find((entry) => entry.method === 'run');
  assert.equal(call.cwdState.agentID, 'agent_1');
  assert.equal(call.cwdState.sessionID, 'ses_1');
  assert.equal(call.cwdState.cwd, '/tmp/kikx-shell-planner');
  assert.equal(call.cwdState.configured, true);
});

test('AgentRouteFramePlugin forwards coordinated frames to all mentioned session agents', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Coordinator',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-one' },
        enabled: true,
      } ],
      [ 'agent_2', {
        id: 'agent_2',
        name: 'Worker A',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-two' },
        enabled: true,
      } ],
      [ 'agent_3', {
        id: 'agent_3',
        name: 'Worker B',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-three' },
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_1', 'agent_2', 'agent_3' ],
    coordinatorAgentID: 'agent_1',
  });
  let entry = runtime.requireSessionEntry('ses_1');
  entry.frameEngine.merge([{
    id: 'user_msg_1',
    type: 'UserMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    authorType: 'user',
    content: { text: 'hello mentioned agents' },
    mentions: {
      agent_2: { id: 'agent_2', type: 'agent', name: 'Worker A' },
      agent_3: { id: 'agent_3', type: 'agent', name: 'Worker B' },
    },
    coordinated: true,
    hidden: false,
  }]);
  await runtime.flush();

  let calls = runtime.services.calls
    .filter((call) => call.method === 'run' && call.frameType === 'UserMessage');
  assert.deepEqual(calls.map((call) => call.agentID), [ 'agent_2', 'agent_3' ]);
  assert.deepEqual(calls.map((call) => call.coordinated), [ true, true ]);
  assert.deepEqual(calls.map((call) => Object.keys(call.mentions)), [
    [ 'agent_2', 'agent_3' ],
    [ 'agent_2', 'agent_3' ],
  ]);
  assert.deepEqual(calls.map((call) => call.isCoordinator), [ false, false ]);
});

test('AgentRouteFramePlugin coordinator forward mutates the original frame without blocking active agents', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Coordinator',
        pluginID: 'forwarding-agent',
        config: {},
        secrets: {},
        enabled: true,
      } ],
      [ 'agent_2', {
        id: 'agent_2',
        name: 'Worker A',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-two' },
        enabled: true,
      } ],
      [ 'agent_3', {
        id: 'agent_3',
        name: 'Worker B',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-three' },
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_1', 'agent_2', 'agent_3' ],
    coordinatorAgentID: 'agent_1',
  });
  await runtime.appendUserMessage('ses_1', { text: 'please coordinate this', userID: 'usr_1' });

  let calls = runtime.services.calls
    .filter((call) => (call.method === 'ask' || call.method === 'run') && call.frameType === 'UserMessage');
  assert.deepEqual(calls.map((call) => `${call.method}:${call.agentID}`), [
    'ask:agent_1',
    'run:agent_2',
    'run:agent_3',
  ]);
  assert.equal(calls[0].isCoordinator, true);
  assert.deepEqual(calls.slice(1).map((call) => call.coordinated), [ true, true ]);

  let userFrame = (await runtime.listFrames('ses_1')).find((frame) => frame.type === 'UserMessage');
  assert.equal(userFrame.coordinated, true);
  assert.deepEqual(Object.keys(userFrame.mentions), [ 'agent_2', 'agent_3' ]);
  assert.equal(userFrame.mentions.agent_2.name, 'Worker A');
  assert.equal(userFrame.mentions.agent_3.name, 'Worker B');
  // recipients is the trigger truth, set from the routed targets.
  assert.deepEqual(userFrame.recipients.sort(), [ 'agent_2', 'agent_3' ]);

  // Route wins over speak: the coordinator produces no visible message.
  let coordinatorFrame = (await runtime.listFrames('ses_1')).find((frame) => frame.authorID === 'agent_1');
  assert.equal(coordinatorFrame.deleted, true);
  assert.equal(coordinatorFrame.hidden, true);
});

test('AgentRouteFramePlugin route removes a recipient from the trigger set', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Coordinator',
        pluginID: 'removing-forwarding-agent',
        config: {},
        secrets: {},
        enabled: true,
      } ],
      [ 'agent_2', {
        id: 'agent_2',
        name: 'Worker A',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-two' },
        enabled: true,
      } ],
      [ 'agent_3', {
        id: 'agent_3',
        name: 'Worker B',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-three' },
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_1', 'agent_2', 'agent_3' ],
    coordinatorAgentID: 'agent_1',
  });
  // The user tagged agent_2 and agent_3; the coordinator keeps agent_2 and
  // removes agent_3.
  await runtime.appendUserMessage('ses_1', {
    text: 'Workers, please handle this',
    userID: 'usr_1',
    recipients: [ 'agent_2', 'agent_3' ],
  });

  let userCalls = runtime.services.calls
    .filter((call) => call.method === 'run' && call.frameType === 'UserMessage');
  // Serial dispatch makes the coordinator's remove authoritative: agent_3 was
  // tagged by the user but removed before recipients dispatched, so it never
  // runs. Only the retained recipient (agent_2) runs.
  assert.deepEqual(userCalls.map((call) => call.agentID), [ 'agent_2' ]);

  let userFrame = (await runtime.listFrames('ses_1')).find((frame) => frame.type === 'UserMessage');
  assert.deepEqual(userFrame.recipients, [ 'agent_2' ]);
});

test('AgentRouteFramePlugin rejects forwarded-frame requeue from non-coordinator targets', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Coordinator',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-one' },
        enabled: true,
      } ],
      [ 'agent_2', {
        id: 'agent_2',
        name: 'Mr. Bennett',
        pluginID: 'service-forwarding-agent',
        config: {},
        secrets: {},
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_1', 'agent_2' ],
    coordinatorAgentID: 'agent_1',
  });
  let entry = runtime.requireSessionEntry('ses_1');
  entry.frameEngine.merge([{
    id: 'user_msg_1',
    type: 'UserMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    authorType: 'user',
    content: { text: 'Mr. Bennett, are you there?' },
    mentions: {
      agent_2: { id: 'agent_2', type: 'agent', name: 'Mr. Bennett' },
    },
    coordinated: true,
    hidden: false,
  }]);
  await runtime.flush();

  let calls = runtime.services.calls.filter((call) => call.method === 'service-forward');
  assert.deepEqual(calls, [{
    method: 'service-forward',
    agentID: 'agent_2',
    isCoordinator: false,
    coordinated: true,
  }]);

  let frames = await runtime.listFrames('ses_1');
  let userFrame = frames.find((frame) => frame.id === 'user_msg_1');
  assert.equal(userFrame.coordinated, true);
  assert.deepEqual(Object.keys(userFrame.mentions), [ 'agent_2' ]);

  let agentFrames = frames.filter((frame) => frame.authorID === 'agent_2');
  let errorFrames = agentFrames.filter((frame) => frame.content?.status === 'error');
  assert.equal(errorFrames.length, 1);
  assert.equal(errorFrames[0].hidden, false);
  assert.equal(errorFrames[0].deleted, false);
  assert.match(errorFrames[0].content.text, /Only a coordinator agent can route frames/);

  // The failing bot also notifies and wakes the session coordinator with the
  // error so it can correct the cause and carry on.
  let notice = agentFrames.find((frame) => frame !== errorFrames[0]);
  assert.ok(notice, 'the coordinator receives an error notice');
  assert.equal(notice.targetAgentID, 'agent_1');
  assert.match(notice.content.text, /Bot Mr\. Bennett \(agent_2\) in session ses_1 FAILED/);
  assert.match(notice.content.text, /Only a coordinator agent can route frames/);
});

test('AgentRouteFramePlugin cleans up silent response placeholders', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Coordinator',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-one' },
        enabled: true,
      } ],
      [ 'agent_2', {
        id: 'agent_2',
        name: 'Mr. Bennett',
        pluginID: 'null-response-agent',
        config: {},
        secrets: {},
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_1', 'agent_2' ],
    coordinatorAgentID: 'agent_1',
  });
  let entry = runtime.requireSessionEntry('ses_1');
  entry.frameEngine.merge([{
    id: 'user_msg_1',
    type: 'UserMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    authorType: 'user',
    content: { text: 'This is already handled elsewhere.' },
    mentions: {
      agent_2: { id: 'agent_2', type: 'agent', name: 'Mr. Bennett' },
    },
    coordinated: true,
    hidden: false,
  }]);
  await runtime.flush();

  let calls = runtime.services.calls.filter((call) => call.method === 'null-response');
  assert.deepEqual(calls, [{
    method: 'null-response',
    agentID: 'agent_2',
    isCoordinator: false,
    coordinated: true,
  }]);

  let agentFrames = (await runtime.listFrames('ses_1')).filter((frame) => frame.authorID === 'agent_2');
  assert.equal(agentFrames.length, 1);
  assert.equal(agentFrames[0].hidden, true);
  assert.equal(agentFrames[0].deleted, true);
  assert.equal(agentFrames[0].content.status, 'null-response');
});

test('AgentRouteFramePlugin cleans up blank visible agent messages', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Quiet Worker',
        pluginID: 'blank-message-agent',
        config: {},
        secrets: {},
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_1' ],
    coordinatorAgentID: 'agent_1',
  });
  await runtime.appendUserMessage('ses_1', { text: 'hello', userID: 'usr_1' });

  let calls = runtime.services.calls.filter((call) => call.method === 'blank-message');
  assert.deepEqual(calls, [{
    method: 'blank-message',
    agentID: 'agent_1',
  }]);

  let agentFrames = (await runtime.listFrames('ses_1')).filter((frame) => frame.authorID === 'agent_1');
  assert.equal(agentFrames.length, 1);
  assert.equal(agentFrames[0].hidden, true);
  assert.equal(agentFrames[0].deleted, true);
  assert.equal(agentFrames[0].content.status, 'empty');
  assert.equal(agentFrames[0].content.text, '');
});

test('AgentRouteFramePlugin ends the turn silently for end-turn with no text', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Quiet Worker',
        pluginID: 'silent-end-turn-agent',
        config: {},
        secrets: {},
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_1' ],
    coordinatorAgentID: 'agent_1',
  });
  await runtime.appendUserMessage('ses_1', { text: 'hello', userID: 'usr_1' });

  let calls = runtime.services.calls.filter((call) => call.method === 'silent-end-turn');
  assert.deepEqual(calls, [{
    method: 'silent-end-turn',
    agentID: 'agent_1',
  }]);

  // No visible AgentMessage frame is produced: the pre-created placeholder is
  // cleaned up hidden+deleted, so the silent end never renders.
  let agentFrames = (await runtime.listFrames('ses_1')).filter((frame) => frame.authorID === 'agent_1');
  assert.equal(agentFrames.filter((frame) => frame.hidden === false).length, 0);
  assert.equal(agentFrames.length, 1);
  assert.equal(agentFrames[0].type, 'AgentMessage');
  assert.equal(agentFrames[0].hidden, true);
  assert.equal(agentFrames[0].deleted, true);
  assert.equal(agentFrames[0].content.status, 'empty');
  assert.equal(agentFrames[0].content.text, '');
});

test('AgentRouteFramePlugin treats Done as a hard provider stream boundary', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Closer',
        pluginID: 'late-phantom-agent',
        config: {},
        secrets: {},
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_1' ],
    coordinatorAgentID: 'agent_1',
  });
  let phantoms = [];
  runtime.requireSessionEntry('ses_1').frameEngine.on('frame:phantom', ({ frame }) => phantoms.push(frame));

  await runtime.appendUserMessage('ses_1', { text: 'hello', userID: 'usr_1' });

  let frames = await runtime.listFrames('ses_1');
  let rawFrames = runtime.requireSessionEntry('ses_1').frameEngine.toArray();
  assert.deepEqual(phantoms, []);
  assert.deepEqual(frames.map((frame) => frame.type), [ 'UserMessage', 'AgentMessage' ]);
  assert.deepEqual(rawFrames.map((frame) => frame.type), [ 'UserMessage', 'AgentMessage', 'MessageDone' ]);
  assert.equal(frames[1].content.text, 'Final before bad stream.');
  assert.equal(frames[1].state.lifecycle.status, 'closed');
});

test('a user message steers an in-flight agent turn instead of waiting for the old plan', async () => {
  let gate = deferred();
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Steerable',
        pluginID: 'steering-agent',
        config: {},
        secrets: {},
        enabled: true,
      } ],
    ]),
    services: { steeringGate: gate.promise },
  });

  await runtime.createSession({
    title: 'Steering',
    participantAgentIDs: [ 'agent_1' ],
    coordinatorAgentID: 'agent_1',
  });

  let first = runtime.appendUserMessage('ses_1', { text: 'start the old plan' });
  await waitForCondition(() => runtime.services.calls.some((call) => call.method === 'steering-run'));

  let second = runtime.appendUserMessage('ses_1', { text: 'change course' });
  gate.resolve();
  await Promise.all([ first, second ]);
  await runtime.flush();
  await runtime.frameStore.flush();

  let frames = runtime.requireSessionEntry('ses_1').frameEngine.toArray();
  let visibleMessages = frames
    .filter((frame) => frame.type === 'AgentMessage' && frame.hidden !== true && frame.deleted !== true)
    .map((frame) => frame.content?.text);

  assert.deepEqual(visibleMessages, [ 'Echo: change course' ], 'the old response is superseded by the steering turn');
  assert.deepEqual(runtime.services.calls
    .filter((call) => call.method === 'steering-run')
    .map((call) => call.text), [ 'start the old plan', 'change course' ]);
});

test('AgentRouteFramePlugin schedules the continuation after an avoidable-deferral placeholder is suppressed', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Worker',
        pluginID: 'deferring-agent',
        config: {},
        secrets: {},
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_1' ],
    coordinatorAgentID: 'agent_1',
  });
  await runtime.appendUserMessage('ses_1', { text: 'do the work' });
  await runtime.processScheduledFrames();
  await runtime.flush();
  await runtime.frameStore.flush();

  let frames = await runtime.listFrames('ses_1');
  let continuationFrame = frames.find((frame) => frame.authorID === 'internal:agent-continuation');
  assert.ok(continuationFrame, 'a suppressed deferral must still leave a durable continuation');
  assert.equal(continuationFrame.scheduledStatus, 'fired');
  assert.equal(continuationFrame.deleted, false);

  let calls = runtime.services.calls.filter((call) => call.method === 'deferring-run');
  assert.deepEqual(calls.map((call) => call.frameAuthorID), [ null, 'internal:agent-continuation' ]);

  let visible = frames.filter((frame) => frame.type === 'AgentMessage'
    && frame.hidden !== true
    && frame.deleted !== true
    && frame.content?.text);
  assert.deepEqual(visible.map((frame) => frame.content.text), [ 'Real answer after continuation.' ]);
  let suppressed = frames.find((frame) => frame.id === continuationFrame.parentID);
  assert.equal(suppressed.hidden, true);
  assert.equal(suppressed.deleted, true);
});

test('AgentRouteFramePlugin schedules respond-and-continue as a generic scheduled target frame', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Worker',
        pluginID: 'continuing-agent',
        config: {},
        secrets: {},
        enabled: true,
      } ],
      [ 'agent_2', {
        id: 'agent_2',
        name: 'Observer',
        pluginID: 'null-response-agent',
        config: {},
        secrets: {},
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_1', 'agent_2' ],
    coordinatorAgentID: 'agent_1',
  });
  await runtime.appendUserMessage('ses_1', { text: 'start and keep working' });

  await runtime.processScheduledFrames();
  await runtime.flush();
  await runtime.frameStore.flush();

  let frames = await runtime.listFrames('ses_1');
  let continuationFrame = frames.find((frame) => frame.authorID === 'internal:agent-continuation');
  assert.equal(continuationFrame.type, 'UserMessage');
  assert.equal(continuationFrame.hidden, true);
  assert.equal(continuationFrame.targetAgentID, 'agent_1');
  assert.equal(continuationFrame.parentID, 'agent_frame_1');
  assert.equal(continuationFrame.scheduledStatus, 'fired');
  assert.equal(continuationFrame.scheduledAt, 1000);
  assert.equal(continuationFrame.continuation.kind, 'send');
  assert.equal(continuationFrame.content.continuationPrompt, 'Please run the next step now.');
  assert.match(continuationFrame.content.text, /scheduled respond-and-continue prompt has fired/);

  let calls = runtime.services.calls.filter((call) => call.method === 'continuing-run');
  assert.deepEqual(calls.map((call) => `${call.agentID}:${call.frameType}`), [
    'agent_1:UserMessage',
    'agent_1:UserMessage',
  ]);
  assert.equal(calls[1].targetAgentID, 'agent_1');

  let continuedFrame = frames.find((frame) => frame.parentID === continuationFrame.id && frame.type === 'AgentMessage');
  assert.equal(continuedFrame.authorID, 'agent_1');
  assert.equal(continuedFrame.content.text, 'Continued after timer.');
});

test('AgentRouteFramePlugin carries continuationDepth on a scheduled continuation frame', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Worker',
        pluginID: 'continuing-agent',
        config: {},
        secrets: {},
        enabled: true,
      } ],
      [ 'agent_2', {
        id: 'agent_2',
        name: 'Observer',
        pluginID: 'null-response-agent',
        config: {},
        secrets: {},
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_1', 'agent_2' ],
    coordinatorAgentID: 'agent_1',
  });
  let entry = runtime.requireSessionEntry('ses_1');
  // A user-triggered turn has depth 0, so the first scheduled continuation is 1.
  await runtime.appendUserMessage('ses_1', { text: 'start', parentID: null });

  let rawFrames = entry.frameEngine.toArray();
  let continuationFrame = rawFrames.find((frame) => frame.authorID === 'internal:agent-continuation');
  assert.ok(continuationFrame);
  assert.equal(continuationFrame.continuationDepth, 1);
  assert.equal(continuationFrame.continuation.continuationDepth, 1);
});

test('AgentRouteFramePlugin pauses an over-limit continuation chain with one notice instead of scheduling', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Worker',
        pluginID: 'continuing-agent',
        config: {},
        secrets: {},
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_1' ],
    coordinatorAgentID: 'agent_1',
  });
  let entry = runtime.requireSessionEntry('ses_1');
  // Simulate a chain already at the limit: the provider turn returns a
  // respond-and-continue from a frame whose depth is exactly the max.
  entry.frameEngine.merge([{
    id: 'deep_user_msg',
    type: 'UserMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    authorType: 'user',
    authorID: 'usr_1',
    continuationDepth: MAX_AUTONOMOUS_CHAIN_STEPS,
    hidden: false,
    content: { text: 'keep going' },
  }]);

  runtime.frameRouter.enqueue(entry.frameEngine, {
    id: 'deep_commit',
    order: entry.frameEngine.getLatestCommit()?.order || 1,
    authorType: 'user',
    authorID: 'usr_1',
    changes: [ { frameID: 'deep_user_msg', operation: 'create' } ],
  }, entry.session, { services: runtime.services });
  await runtime.flush();
  await runtime.frameStore.flush();

  let rawFrames = entry.frameEngine.toArray();
  let continuationFrame = rawFrames.find((frame) => frame.authorID === 'internal:agent-continuation');
  assert.equal(continuationFrame, undefined);
  let notices = rawFrames.filter((frame) => frame.type === 'SystemNotice');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].content.text, AUTONOMOUS_PAUSE_NOTICE_TEXT);
});

test('AgentRouteFramePlugin does nothing when a session has no invited agents', async () => {
  let runtime = createRuntime();

  await runtime.createSession({ title: 'Scratch' });
  await runtime.appendUserMessage('ses_1', { text: 'hello' });

  assert.deepEqual(runtime.services.calls, []);
  assert.deepEqual((await runtime.listFrames('ses_1')).map((frame) => frame.type), [ 'UserMessage' ]);
});

test('AgentRouteFramePlugin routes individual agent failures without stopping other participants', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_failing', {
        id: 'agent_failing',
        name: 'Failing',
        pluginID: 'failing-agent',
        config: {},
        secrets: {},
        enabled: true,
      } ],
      [ 'agent_worker', {
        id: 'agent_worker',
        name: 'Worker',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-worker' },
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_failing', 'agent_worker' ],
    coordinatorAgentID: 'agent_failing',
  });
  await runtime.appendUserMessage('ses_1', { text: 'hello', recipients: [ 'agent_worker' ] });

  let frames = await runtime.listFrames('ses_1');
  let firstPassAgentFrames = frames.filter((frame) => frame.parentID === 'msg_1' && frame.type === 'AgentMessage');
  assert.equal(frames[0].type, 'UserMessage');
  assert.equal(firstPassAgentFrames.length, 2);
  assert.match(firstPassAgentFrames[0].content.text, /provider exploded/);
  assert.equal(firstPassAgentFrames[0].authorID, 'agent_failing');
  assert.equal(firstPassAgentFrames[0].authorDisplayName, 'Failing');
  assert.equal(firstPassAgentFrames[0].content.status, 'error');
  assert.equal(firstPassAgentFrames[0].hidden, false);
  assert.deepEqual(firstPassAgentFrames[0].agentRoute.path, [ 'agent_failing' ]);
  assert.equal(firstPassAgentFrames[1].authorID, 'agent_worker');
  assert.equal(firstPassAgentFrames[1].authorDisplayName, 'Worker');
  assert.equal(firstPassAgentFrames[1].content.text, 'Echo: hello');
  assert.deepEqual(firstPassAgentFrames[1].agentRoute.path, [ 'agent_worker' ]);

  // The failing coordinator errors before producing a run call; the worker is
  // the only agent that actually runs.
  let secondPassAgentFrames = frames.filter((frame) => frame.type === 'AgentMessage' && frame.parentID !== 'msg_1');
  assert.deepEqual(secondPassAgentFrames.map((frame) => frame.agentRoute.path), []);
  assert.deepEqual(
    runtime.services.calls
      .filter((call) => call.method === 'run' && call.frameType === 'UserMessage')
      .map((call) => call.agentID),
    [ 'agent_worker' ],
  );
});

test('a failing sub-agent notifies and wakes its creator in the child session where they participate with the exact error', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_zav', {
        id: 'agent_zav',
        name: 'Zav',
        pluginID: 'streaming-agent',
        config: { model: 'test-model' },
        secrets: { apiKey: 'sk-zav' },
        enabled: true,
        isCoordinator: true,
      } ],
      [ 'agent_mimo', {
        id: 'agent_mimo',
        name: 'MiMo',
        pluginID: 'failing-agent',
        config: { model: 'MiMo' },
        secrets: {},
        enabled: true,
        isCoordinator: false,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Parent',
    participantAgentIDs: [ 'agent_zav' ],
  });
  await runtime.createSession({
    id: 'ses_child',
    title: 'MiMo child',
    parentSessionID: 'ses_1',
    createdByAgentID: 'agent_zav',
    participantAgentIDs: [ 'agent_mimo' ],
  });

  await postAgentSessionMessage({
    runtime,
    context: { agent: { id: 'agent_zav', name: 'Zav' } },
    sessionID: 'ses_child',
    targetAgentID: 'agent_mimo',
    text: 'MiMo: investigate the puppeteer flake',
  });
  await new Promise((resolve) => setTimeout(resolve, 25));

  let childFrames = await runtime.listFrames('ses_child');
  let notice = childFrames.find((frame) => frame.type === 'AgentMessage'
    && frame.authorID === 'agent_mimo'
    && /Bot MiMo \(agent_mimo\) in session ses_child FAILED/.test(frame.content?.text || ''));
  assert.ok(notice, 'the child session must receive an error notice authored by the failing sub-agent');
  assert.equal(notice.targetAgentID, 'agent_zav');
  let parentFrames = await runtime.listFrames('ses_1');
  assert.equal(parentFrames.some((frame) => frame.type === 'AgentMessage'
    && /Bot MiMo \(agent_mimo\) in session ses_child FAILED/.test(frame.content?.text || '')), false,
    'the parent session must not receive the child sub-agent error notice');
  assert.match(notice.content.text, /Bot MiMo \(agent_mimo\) in session ses_child FAILED/);
  assert.match(notice.content.text, /provider exploded/);
  assert.match(notice.content.text, /Do not wait for a completion notice/);

  let wokeCreator = runtime.services.calls.some((call) => call.method === 'run'
    && call.agentID === 'agent_zav'
    && call.frameType === 'AgentMessage'
    && /Bot MiMo \(agent_mimo\) in session ses_child FAILED/.test(call.text));
  assert.equal(wokeCreator, true, 'the creator is woken with the error so it can correct the cause and carry on');
});

test('AgentRouteFramePlugin writes a visible error when the coordinator is disabled', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_disabled', {
        id: 'agent_disabled',
        name: 'Disabled',
        pluginID: 'streaming-agent',
        config: {},
        secrets: {},
        enabled: false,
      } ],
      [ 'agent_enabled', {
        id: 'agent_enabled',
        name: 'Enabled',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-enabled' },
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_disabled', 'agent_enabled' ],
    coordinatorAgentID: 'agent_disabled',
  });
  await runtime.appendUserMessage('ses_1', { text: 'hello', recipients: [ 'agent_enabled' ] });

  let frames = await runtime.listFrames('ses_1');
  let firstPassFrames = frames.filter((frame) => frame.parentID === 'msg_1' || frame.type === 'UserMessage');
  assert.deepEqual(firstPassFrames.map((frame) => frame.type), [ 'UserMessage', 'AgentError', 'AgentMessage' ]);
  assert.equal(firstPassFrames[1].authorID, 'agent_disabled');
  assert.equal(firstPassFrames[1].authorDisplayName, 'Disabled');
  assert.match(firstPassFrames[1].content.text, /Agent is disabled: agent_disabled/);
  assert.equal(firstPassFrames[2].authorID, 'agent_enabled');
  assert.equal(firstPassFrames[2].authorDisplayName, 'Enabled');
  assert.equal(firstPassFrames[2].content.text, 'Echo: hello');
  assert.deepEqual(firstPassFrames[2].agentRoute.path, [ 'agent_enabled' ]);

  // The worker's reply re-wakes the disabled coordinator, which errors again.
  let deliveryErrors = frames.filter((frame) => frame.parentID === firstPassFrames[2].id && frame.type === 'AgentError');
  assert.equal(deliveryErrors.length, 1);
  assert.equal(deliveryErrors[0].authorID, 'agent_disabled');
  assert.match(deliveryErrors[0].content.text, /Agent is disabled: agent_disabled/);
  assert.deepEqual(
    runtime.services.calls
      .filter((call) => call.method === 'run' && call.frameType === 'UserMessage')
      .map((call) => call.agentID),
    [ 'agent_enabled' ],
  );
});

test('AgentRouteFramePlugin requests agent secrets through AgentManager', async () => {
  let calls = [];
  let runtime = createRuntime({
    session: {
      participantAgentIDs: [ 'agent_1' ],
    },
    agentManager: {
      async getAgent(agentID, options) {
        calls.push({ agentID, options });
        return {
          id: agentID,
          name: 'Coder',
          pluginID: 'streaming-agent',
          config: {},
          secrets: { apiKey: 'sk-test' },
          enabled: true,
        };
      },
    },
  });

  await runtime.createSession({ title: 'Scratch', participantAgentIDs: [ 'agent_1' ] });
  await runtime.appendUserMessage('ses_1', { text: 'hello' });

  assert.deepEqual(calls.filter((call) => call.options?.includeSecrets === true), [{
    agentID: 'agent_1',
    options: { includeSecrets: true },
  }]);
});

test('AgentRouteFramePlugin passes compaction-aware memory frames to providers', async () => {
  let compactionCalls = [];
  let runtime = createRuntime({
    session: {
      participantAgentIDs: [ 'agent_1' ],
    },
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Coder',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-test' },
        enabled: true,
      } ],
    ]),
    services: {
      compactionService: {
        async prepareAgentContext(input) {
          compactionCalls.push({
            triggerFrameID: input.triggerFrame.id,
            agentID: input.agent.id,
          });
          return {
            frames: [
              {
                id: 'cmp_1',
                type: 'CompactionFrame',
                hidden: true,
                content: {
                  kind: 'compaction_frame',
                  summary: 'old context summary',
                },
              },
              input.triggerFrame,
            ],
          };
        },
      },
    },
  });

  await runtime.createSession({ title: 'Scratch', participantAgentIDs: [ 'agent_1' ] });
  await runtime.appendUserMessage('ses_1', { text: 'hello' });

  let runCall = runtime.services.calls.find((call) => call.method === 'run');
  assert.deepEqual(compactionCalls, [{ triggerFrameID: 'msg_1', agentID: 'agent_1' }]);
  assert.deepEqual(runCall.frameTypes, [ 'CompactionFrame', 'UserMessage' ]);
});

test('AgentRouteFramePlugin keeps a verbose non-coordinator silent on an unaddressed user message', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'coordinator', {
        id: 'coordinator',
        name: 'DeepSeek',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-c' },
        enabled: true,
      } ],
      [ 'verbose', {
        id: 'verbose',
        name: 'Captain Blackbeard',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-v' },
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Session 32',
    participantAgentIDs: [ 'coordinator', 'verbose' ],
    coordinatorAgentID: 'coordinator',
  });
  await runtime.appendUserMessage('ses_1', { text: 'Hello everyone!', userID: 'usr_1' });

  let userCalls = runtime.services.calls
    .filter((call) => call.method === 'run' && call.frameType === 'UserMessage');
  // The verbose persona is not addressed, so it must not run at all — this is
  // the Session 32 cascade regression.
  assert.deepEqual(userCalls.map((call) => call.agentID), [ 'coordinator' ]);

  let visibleAgentFrames = (await runtime.listFrames('ses_1'))
    .filter((frame) => frame.type === 'AgentMessage' && frame.parentID === 'msg_1');
  assert.deepEqual(visibleAgentFrames.map((frame) => frame.authorID), [ 'coordinator' ]);
});

test('AgentRouteFramePlugin runs a non-coordinator only when it is a routed recipient', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'coordinator', {
        id: 'coordinator',
        name: 'DeepSeek',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-c' },
        enabled: true,
      } ],
      [ 'verbose', {
        id: 'verbose',
        name: 'Captain Blackbeard',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-v' },
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Session 32',
    participantAgentIDs: [ 'coordinator', 'verbose' ],
    coordinatorAgentID: 'coordinator',
  });
  await runtime.appendUserMessage('ses_1', {
    text: '@Captain Blackbeard, what say ye?',
    userID: 'usr_1',
    recipients: [ 'verbose' ],
  });

  let userCalls = runtime.services.calls
    .filter((call) => call.method === 'run' && call.frameType === 'UserMessage');
  assert.deepEqual(userCalls.map((call) => call.agentID).sort(), [ 'coordinator', 'verbose' ]);
});

test('AgentRouteFramePlugin dispatches coordinator then recipients serially per session', async () => {
  let releaseSlow;
  let slowGate = {
    promise: new Promise((resolve) => {
      releaseSlow = resolve;
    }),
  };
  let runtime = createRuntime({
    services: { slowAgentGate: slowGate },
    agents: new Map([
      [ 'coordinator', {
        id: 'coordinator',
        name: 'Coordinator',
        pluginID: 'slow-agent',
        config: {},
        secrets: {},
        enabled: true,
      } ],
      [ 'recipient', {
        id: 'recipient',
        name: 'Recipient',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-r' },
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'coordinator', 'recipient' ],
    coordinatorAgentID: 'coordinator',
  });

  let appendPromise = runtime.appendUserMessage('ses_1', {
    text: 'recipient, take this',
    userID: 'usr_1',
    recipients: [ 'recipient' ],
  });

  await waitForCondition(() => runtime.services.calls.some((call) => call.method === 'slow-run-start'));
  // The coordinator (slow) is running; the recipient must NOT have started yet.
  assert.equal(runtime.services.calls.some((call) => call.method === 'run' && call.agentID === 'recipient'), false);

  releaseSlow();
  await appendPromise;

  let userCalls = runtime.services.calls
    .filter((call) => (call.method === 'slow-run-start' || call.method === 'run') && call.frameType === 'UserMessage');
  assert.deepEqual(userCalls.map((call) => call.agentID), [ 'coordinator', 'recipient' ]);
});

test('AgentRouteFramePlugin routes an explicit targetAgentID wake to that agent, not the coordinator', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'coordinator', {
        id: 'coordinator',
        name: 'Coordinator',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-c' },
        enabled: true,
      } ],
      [ 'worker', {
        id: 'worker',
        name: 'Worker',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-w' },
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'coordinator', 'worker' ],
    coordinatorAgentID: 'coordinator',
  });

  let entry = runtime.requireSessionEntry('ses_1');
  entry.frameEngine.merge([{
    id: 'wake_1',
    type: 'UserMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    authorType: 'system',
    authorID: 'internal:process-manager',
    targetAgentID: 'worker',
    hidden: true,
    scheduledAt: 1,
    scheduledStatus: 'firing',
    content: { text: 'your process completed' },
  }], { silent: true });

  // The scheduled-frame queue enqueues the fired commit directly with
  // scheduledDispatch, which is what un-defers hidden scheduled target frames.
  runtime.frameRouter.enqueue(entry.frameEngine, {
    id: 'scheduled:wake_1',
    order: entry.frameEngine.getLatestCommit()?.order || 1,
    scheduledDispatch: true,
    authorType: 'system',
    authorID: 'internal:scheduler',
    silent: false,
    changes: [ { frameID: 'wake_1', operation: 'create' } ],
  }, entry.session, { services: runtime.services });
  await runtime.flush();

  let userCalls = runtime.services.calls
    .filter((call) => call.method === 'run' && call.frameType === 'UserMessage');
  assert.deepEqual(userCalls.map((call) => call.agentID), [ 'worker' ]);
});

function assertNoDanglingStreamingPlaceholder(runtime, sessionID, { agentID }) {
  let rawFrames = runtime.requireSessionEntry(sessionID).frameEngine.toArray();
  let agentFrames = rawFrames.filter((frame) => frame.type === 'AgentMessage' && frame.authorID === agentID);
  let dangling = rawFrames.filter((frame) => frame.type === 'AgentMessage'
    && frame.authorID === agentID
    && frame.hidden === true
    && frame.deleted !== true
    && frame.content?.status === 'streaming');
  assert.deepEqual(dangling, [], 'no orphaned hidden streaming placeholder may remain');
  return agentFrames;
}

test('AgentRouteFramePlugin finalizes a dangling streaming placeholder when a provider fails mid-stream', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Gemma',
        pluginID: 'streaming-failing-agent',
        config: {},
        secrets: {},
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_1' ],
    coordinatorAgentID: 'agent_1',
  });
  await runtime.appendUserMessage('ses_1', { text: 'How are you Gemma?', userID: 'usr_1' });

  let agentFrames = assertNoDanglingStreamingPlaceholder(runtime, 'ses_1', { agentID: 'agent_1' });
  assert.equal(agentFrames.length, 1, 'exactly one agent frame must result from the failed turn');
  assert.equal(agentFrames[0].hidden, false, 'the placeholder must not remain hidden');
  assert.equal(agentFrames[0].content.status, 'error', 'the placeholder must be finalized as an error');
  assert.match(agentFrames[0].content.text, /exceeds the available context size/);
});

test('AgentRouteFramePlugin never leaves a dangling streaming placeholder when a turn ends without a response', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Gemma',
        pluginID: 'silent-terminal-agent',
        config: {},
        secrets: {},
        enabled: true,
      } ],
    ]),
  });

  await runtime.createSession({
    title: 'Scratch',
    participantAgentIDs: [ 'agent_1' ],
    coordinatorAgentID: 'agent_1',
  });
  await runtime.appendUserMessage('ses_1', { text: 'How are you Gemma?', userID: 'usr_1' });

  let agentFrames = assertNoDanglingStreamingPlaceholder(runtime, 'ses_1', { agentID: 'agent_1' });
  assert.equal(agentFrames.length, 1, 'the placeholder must be finalized');
  assert.equal(agentFrames[0].hidden, false, 'the placeholder must not remain hidden');
  assert.equal(agentFrames[0].content.status, 'error');
  assert.match(agentFrames[0].content.text, /without producing a response/);
});

test('AgentRoute retries an empty provider 500 and completes the turn', async () => {
  RetryingAgentProvider.attempts = 0;
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Retrying',
        pluginID: 'retrying-agent',
        config: {},
        secrets: { apiKey: 'sk-test' },
        enabled: true,
      } ],
    ]),
    services: { providerRetryDelaysMs: [ 0 ] },
  });

  await runtime.createSession({
    title: 'Retry',
    participantAgentIDs: [ 'agent_1' ],
    coordinatorAgentID: 'agent_1',
  });
  await runtime.appendUserMessage('ses_1', { text: 'retry this turn', userID: 'usr_1' });

  assert.equal(RetryingAgentProvider.attempts, 2);
  assert.deepEqual(runtime.services.calls.filter((call) => call.method === 'retrying-run'), [
    { method: 'retrying-run', attempt: 1 },
    { method: 'retrying-run', attempt: 2 },
  ]);

  let frames = await runtime.listFrames('ses_1');
  let agentFrames = frames.filter((frame) => frame.type === 'AgentMessage' && frame.authorID === 'agent_1');
  assert.equal(agentFrames.length, 1);
  assert.equal(agentFrames[0].content.text, 'Recovered after provider retry');
  assert.notEqual(agentFrames[0].content.status, 'error');
  // The phantom previews from the failed first attempt must not survive as
  // their own committed frames or as partial text on the response.
  let partial = frames.filter((frame) => frame.type === 'AgentMessageDelta');
  assert.equal(partial.length, 0, 'phantom deltas are previews, never committed');
  assert.equal(agentFrames[0].content.text.includes('partial'), false,
    'the retry replaced the partial preview instead of appending to it');
});

test('a human message auto-resumes only the coordinator and carries the suspension warning', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Coordinator',
        pluginID: 'suspension-probe-agent',
        config: {},
        secrets: { apiKey: 'sk-one' },
        enabled: true,
      } ],
      [ 'agent_2', {
        id: 'agent_2',
        name: 'Worker',
        pluginID: 'suspension-probe-agent',
        config: {},
        secrets: { apiKey: 'sk-two' },
        enabled: true,
      } ],
      [ 'agent_3', {
        id: 'agent_3',
        name: 'Observer',
        pluginID: 'suspension-probe-agent',
        config: {},
        secrets: { apiKey: 'sk-three' },
        enabled: true,
      } ],
    ]),
  });
  runtime.services.frameRuntime = runtime;

  await runtime.createSession({
    title: 'Suspended',
    participantAgentIDs: [ 'agent_1', 'agent_2', 'agent_3' ],
    coordinatorAgentID: 'agent_1',
  });
  runtime.suspendSession('ses_1', {
    agentIDs: [ 'agent_1', 'agent_2', 'agent_3' ],
    coordinatorAgentID: 'agent_1',
  });

  await runtime.appendUserMessage('ses_1', { text: 'what happened?', userID: 'usr_1' });

  let calls = runtime.services.calls.filter((call) => call.method === 'suspension-probe');
  assert.deepEqual(calls.map((call) => call.agentID), [ 'agent_1' ]);
  assert.match(calls[0].suspensionWarning, /user just suspended this session/i);
  assert.equal(runtime.isAgentSuspended('ses_1', 'agent_1'), false);
  assert.equal(runtime.isAgentSuspended('ses_1', 'agent_2'), true);
  assert.equal(runtime.isAgentSuspended('ses_1', 'agent_3'), true);
  assert.equal(runtime.isSessionSuspended('ses_1'), true);

  // A user message explicitly targeting a suspended worker still wakes only the
  // coordinator, so the user is never left with a silently ignored message.
  let entry = runtime.requireSessionEntry('ses_1');
  entry.frameEngine.merge([{
    id: 'human_msg_2',
    type: 'UserMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    authorType: 'user',
    content: { text: 'worker, report now' },
    targetAgentID: 'agent_2',
    hidden: false,
  }]);
  await runtime.flush();

  let targetedCalls = runtime.services.calls.filter((call) => call.method === 'suspension-probe');
  assert.deepEqual(targetedCalls.map((call) => call.agentID), [ 'agent_1', 'agent_1' ]);

  // The coordinator can resume one worker and route work to it while the rest
  // of the team remains suspended. The coordinated pass is not a fresh human
  // turn, so it must not collapse back to the coordinator-only target list.
  runtime.resumeAgent('ses_1', 'agent_2');
  entry = runtime.requireSessionEntry('ses_1');
  entry.frameEngine.merge([{
    id: 'coord_msg_1',
    type: 'UserMessage',
    sessionID: 'ses_1',
    interactionID: 'int_1',
    authorType: 'user',
    content: { text: 'resume your check' },
    coordinated: true,
    targetAgentID: 'agent_2',
    hidden: false,
  }]);
  await runtime.flush();

  let workerCalls = runtime.services.calls.filter((call) => (
    call.method === 'suspension-probe' && call.agentID === 'agent_2'
  ));
  assert.equal(workerCalls.length, 1);
  assert.match(workerCalls[0].suspensionWarning, /explicitly resumed by the coordinator/i);
});

function createRuntime(options = {}) {
  let pluginRegistry = new PluginRegistry({ logger: quietLogger() });
  pluginRegistry.registerAgentProvider('streaming-agent', StreamingAgentProvider);
  pluginRegistry.registerAgentProvider('base-loop-silent-agent', BaseLoopSilentAgentProvider);
  pluginRegistry.registerAgentProvider('suspension-probe-agent', SuspensionProbeAgentProvider);
  pluginRegistry.registerAgentProvider('retrying-agent', RetryingAgentProvider);
  pluginRegistry.registerAgentProvider('steering-agent', SteeringAgentProvider);
  pluginRegistry.registerAgentProvider('forwarding-agent', ForwardingAgentProvider);
  pluginRegistry.registerAgentProvider('removing-forwarding-agent', RemovingForwardingAgentProvider);
  pluginRegistry.registerAgentProvider('service-forwarding-agent', ServiceForwardingAgentProvider);
  pluginRegistry.registerAgentProvider('null-response-agent', NullResponseAgentProvider);
  pluginRegistry.registerAgentProvider('silent-end-turn-agent', SilentEndTurnAgentProvider);
  pluginRegistry.registerAgentProvider('blank-message-agent', BlankMessageAgentProvider);
  pluginRegistry.registerAgentProvider('late-phantom-agent', LatePhantomAfterDoneAgentProvider);
  pluginRegistry.registerAgentProvider('failing-agent', FailingAgentProvider);
  pluginRegistry.registerAgentProvider('streaming-failing-agent', StreamingThenFailingAgentProvider);
  pluginRegistry.registerAgentProvider('silent-terminal-agent', SilentTerminalAgentProvider);
  pluginRegistry.registerAgentProvider('slow-agent', SlowAgentProvider);
  pluginRegistry.registerAgentProvider('continuing-agent', ContinuingAgentProvider);
  pluginRegistry.registerAgentProvider('deferring-agent', DeferringAgentProvider);

  let agents = options.agents || new Map();
  let agentManager = options.agentManager || {
    async getAgent(agentID) {
      return agents.get(agentID) || null;
    },
  };
  let commandRegistry = new CommandRegistry({ logger: quietLogger() });
  let router = new FrameRouter({ logger: quietLogger() });
  router.registerSelector('Type:UserMessage', AgentRouteFramePlugin, AgentRouteFramePlugin.pluginID);
  router.registerSelector('Type:AgentMessage', AgentRouteFramePlugin, AgentRouteFramePlugin.pluginID);

  let tokenUsage = options.tokenUsage || createTokenUsageStub();
  let services = {
    calls: [],
    tokenUsage,
    pluginRegistry,
    agentManager,
    commandRegistry,
    context: {
      require(name) {
        if (name === 'pluginRegistry')
          return pluginRegistry;

        if (name === 'agentManager')
          return agentManager;

        if (name === 'commandRegistry')
          return commandRegistry;

        if (name === 'tokenUsage')
          return tokenUsage;

        throw new Error(`Unknown service: ${name}`);
      },
    },
    ...(options.services || {}),
  };

  let ids = [
    'ses_1',
    'int_1',
    'msg_1',
    'commit_1',
    'agent_frame_1',
    'commit_2',
    'agent_frame_2',
    'commit_3',
    'agent_frame_3',
    'commit_4',
  ];
  let generatedID = 0;
  let runtime = new FrameRuntime({
    aeordb: createClient(),
    frameRouter: router,
    services,
    clock: () => 1000,
    idGenerator: () => ids.shift() || `generated_${++generatedID}`,
  });
  runtime.services = services;

  // Fixture compatibility for the agent-level coordinator model (Vision
  // 2026-12-21): tests name the coordinator through createSession's legacy
  // coordinatorAgentID input. Mark that fixture agent as isCoordinator so the
  // agent-level resolver picks it, and drop the retired session field.
  let createSession = runtime.createSession.bind(runtime);
  runtime.createSession = async (input = {}) => {
    let { coordinatorAgentID, ...rest } = input || {};
    if (coordinatorAgentID && agents.has(coordinatorAgentID)) {
      let current = agents.get(coordinatorAgentID);
      agents.set(coordinatorAgentID, { ...current, isCoordinator: true });
      if (typeof agentManager.getAgent !== 'function') {
        agentManager.getAgent = async (agentID) => agents.get(agentID) || null;
      }
    }
    return createSession(rest);
  };
  return runtime;
}

function createClient() {
  return {
    calls: [],
    files: new Map(),
    async putFile(path, body) {
      this.calls.push({ method: 'putFile', path, body });
      this.files.set(path, body);
      return { path };
    },
    async patchFile(path, body) {
      this.calls.push({ method: 'patchFile', path, body });
      this.files.set(path, {
        ...(this.files.get(path) || {}),
        ...body,
      });
      return { path };
    },
    async getFile(path) {
      this.calls.push({ method: 'getFile', path });
      return this.files.get(path) || null;
    },
    async listDirectory(path, requestOptions) {
      this.calls.push({ method: 'listDirectory', path, options: requestOptions });
      let prefix = `${path.replace(/\/+$/g, '')}/`;
      return {
        items: [ ...this.files.keys() ]
          .filter((filePath) => filePath.startsWith(prefix))
          .map((filePath) => ({ path: filePath })),
      };
    },
  };
}

function createTokenUsageStub() {
  return {
    calls: [],
    async addTokens(serviceKey, usage, options) {
      this.calls.push({ serviceKey, usage, options });
      return {
        tokensUsed: usage.tokensUsed,
        createdAt: options?.updatedAt,
        updatedAt: options?.updatedAt,
      };
    },
  };
}

function deferred() {
  let resolve;
  let promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function promiseState(promise) {
  return await Promise.race([
    promise.then(() => 'resolved', () => 'rejected'),
    sleep(10).then(() => 'pending'),
  ]);
}

async function waitForCondition(predicate, timeoutMS = 250) {
  let deadline = Date.now() + timeoutMS;
  while (Date.now() < deadline) {
    if (predicate())
      return;

    await sleep(1);
  }

  assert.fail('Timed out waiting for condition');
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function quietLogger() {
  return {
    error() {},
    warn() {},
    log() {},
  };
}

test('P5(b): scripted agent going silent schedules the re-wake continuation', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Worker',
        pluginID: 'streaming-agent',
        config: {},
        secrets: {},
        enabled: true,
        behaviorScript: 'SCRIPT coordinator_v6 ... END',
      } ],
    ]),
  });
  await runtime.createSession({ title: 'Scratch', participantAgentIDs: [ 'agent_1' ], coordinatorAgentID: 'agent_1' });
  await runtime.appendUserMessage('ses_1', { text: 'do the work' });
  await runtime.flush();
  await runtime.frameStore.flush();
  let frames = await runtime.listFrames('ses_1');
  let continuationFrame = frames.find((frame) => frame.authorID === 'internal:agent-continuation');
  assert.ok(continuationFrame, 'a scripted silent turn must be re-woken (plan §12.2(6))');
});

test('P5(b): base-loop scripted agent going silent through a real provider AgentMessage is re-woken', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Worker',
        pluginID: 'base-loop-silent-agent',
        config: {},
        secrets: {},
        enabled: true,
        behaviorScript: 'SCRIPT coordinator_v6 ... END',
      } ],
    ]),
  });
  await runtime.createSession({ title: 'Scratch', participantAgentIDs: [ 'agent_1' ], coordinatorAgentID: 'agent_1' });
  await runtime.appendUserMessage('ses_1', { text: 'do the work' });
  await runtime.flush();
  await runtime.frameStore.flush();
  let frames = await runtime.listFrames('ses_1');
  let continuationFrame = frames.find((frame) => frame.authorID === 'internal:agent-continuation');
  assert.ok(continuationFrame, 'a scripted base-loop AgentMessage must be re-woken when no end-turn control ran');
});

test('P5(b): unscripted agent keeps the legacy silent end', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', { id: 'agent_1', name: 'Worker', pluginID: 'streaming-agent', config: {}, secrets: {}, enabled: true } ],
    ]),
  });
  await runtime.createSession({ title: 'Scratch', participantAgentIDs: [ 'agent_1' ], coordinatorAgentID: 'agent_1' });
  await runtime.appendUserMessage('ses_1', { text: 'do the work' });
  await runtime.flush();
  await runtime.frameStore.flush();
  let frames = await runtime.listFrames('ses_1');
  let continuationFrame = frames.find((frame) => frame.authorID === 'internal:agent-continuation');
  assert.equal(continuationFrame, undefined, 'unscripted turns must not be re-woken');
});

test('P5(b): end-turn (finalized) still stops even with a script set', async () => {
  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Worker',
        pluginID: 'silent-end-turn-agent',
        config: {},
        secrets: {},
        enabled: true,
        behaviorScript: 'SCRIPT coordinator_v6 ... END',
      } ],
    ]),
  });
  await runtime.createSession({ title: 'Scratch', participantAgentIDs: [ 'agent_1' ], coordinatorAgentID: 'agent_1' });
  await runtime.appendUserMessage('ses_1', { text: 'do the work' });
  await runtime.flush();
  await runtime.frameStore.flush();
  let frames = await runtime.listFrames('ses_1');
  let continuationFrame = frames.find((frame) => frame.authorID === 'internal:agent-continuation');
  assert.equal(continuationFrame, undefined, 'an explicit end-turn exit must not be re-woken');
});

test('a role-bound coordinator without the legacy flag is routed and may use the route tool', async () => {
  let roleService = createSocialRoleService();
  await roleService.initialize();
  await roleService.bindRole({ agentID: 'agent_1', roleID: 'coordinator' });

  let runtime = createRuntime({
    agents: new Map([
      [ 'agent_1', {
        id: 'agent_1',
        name: 'Role Coordinator',
        pluginID: 'forwarding-agent',
        config: {},
        secrets: {},
        enabled: true,
        isCoordinator: false,
      } ],
      [ 'agent_2', {
        id: 'agent_2',
        name: 'Worker A',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-two' },
        enabled: true,
      } ],
      [ 'agent_3', {
        id: 'agent_3',
        name: 'Worker B',
        pluginID: 'streaming-agent',
        config: {},
        secrets: { apiKey: 'sk-three' },
        enabled: true,
      } ],
    ]),
    services: { socialRoles: roleService },
  });

  // No coordinatorAgentID / isCoordinator flag: the social role alone selects
  // the coordinator and grants the route tool.
  await runtime.createSession({
    title: 'Role coordinated',
    participantAgentIDs: [ 'agent_1', 'agent_2', 'agent_3' ],
  });
  await runtime.appendUserMessage('ses_1', { text: 'please coordinate this', userID: 'usr_1' });

  let calls = runtime.services.calls
    .filter((call) => (call.method === 'ask' || call.method === 'run') && call.frameType === 'UserMessage');
  assert.deepEqual(calls.map((call) => `${call.method}:${call.agentID}`), [
    'ask:agent_1',
    'run:agent_2',
    'run:agent_3',
  ]);
  assert.equal(calls[0].isCoordinator, true);
  assert.deepEqual(calls.slice(1).map((call) => call.coordinated), [ true, true ]);

  let userFrame = (await runtime.listFrames('ses_1')).find((frame) => frame.type === 'UserMessage');
  assert.equal(userFrame.coordinated, true);
  assert.deepEqual(userFrame.recipients.sort(), [ 'agent_2', 'agent_3' ]);
  let coordinatorFrame = (await runtime.listFrames('ses_1')).find((frame) => frame.authorID === 'agent_1');
  assert.equal(coordinatorFrame.deleted, true, 'route wins over speak for the role-bound coordinator');
});
