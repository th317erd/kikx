'use strict';

import { BaseFramePlugin } from '../../routing/index.mjs';
import {
  mergeMentionMaps,
  resolveMentionActors,
} from '../../mentions/index.mjs';
import { normalizeProviderUsage } from '../../tokens/index.mjs';
import { logScriptExec } from '../../scripts/script-logger.mjs';
import { isCoordinatorRoleAgent, resolveSocialRoleService } from '../social-role-resolution.mjs';

import {
  delayMsToClockUnits,
  normalizeStringArray,
  resolveService,
  sanitizeParticipantAgent,
} from './normalize.mjs';
import { createResponseAgentRoute } from './targeting.mjs';
import {
  mergeFrameUsage,
  resolveTokenServiceKey,
} from './usage.mjs';
import {
  createMessageDoneFrame,
  isClosedFrame,
  isClosingAgentMessageFrame,
  normalizeClosingFrame,
  normalizeProviderContent,
  shouldSuppressBlankAgentMessage,
} from './frame-content.mjs';
import {
  DEFAULT_CONTINUATION_PROMPT,
  buildContinuationPromptText,
  normalizeContinuation,
  normalizeContinuationDelay,
} from './continuation.mjs';
import {
  canContinueWithCurrentBudget,
  CHAIN_DEPTH_RESET_FIELD,
  createAutonomousPauseFrame,
  exceedsChainLimit,
  nextChainDepth,
  normalizeChainDepth,
} from '../../runtime/autonomous-chain.mjs';

export class AgentRouteFramePluginBase extends BaseFramePlugin {
  async loadParticipantAgents({ participantAgentIDs, agentManager, currentAgent = null }) {
    let agents = [];
    for (let agentID of normalizeStringArray(participantAgentIDs)) {
      let agent = null;
      if (currentAgent?.id === agentID) {
        agent = currentAgent;
      } else {
        try {
          agent = await agentManager.getAgent(agentID, { includeSecrets: false });
        } catch (_error) {
          agent = null;
        }
      }

      agents.push(sanitizeParticipantAgent(agent || { id: agentID }));
    }

    return agents;
  }

  async loadAgentTodoState({ agent, services = {}, session = null }) {
    let store = resolveService(services, 'agentTodoStore');
    let sessionID = session?.id || this.context.session?.id || null;
    if (!agent?.id || !sessionID || typeof store?.getTodoState !== 'function')
      return null;

    return await store.getTodoState(agent.id, sessionID);
  }

  // Open questions this agent is still waiting on, rendered into the brief so
  // it does not re-ask something already pending.
  async loadAgentQuestionsState({ agent, services = {} }) {
    let store = resolveService(services, 'questionsStore');
    if (!agent?.id || typeof store?.listForAgent !== 'function')
      return null;

    return await store.listForAgent(agent.id);
  }

  async loadAgentCwdState({ agent, services = {}, session = null }) {
    let store = resolveService(services, 'agentCwdStore');
    if (!agent?.id || !session?.id || typeof store?.getCWD !== 'function')
      return null;

    return await store.getCWD(agent.id, session.id);
  }

  providerServices({ services, agent, frame }) {
    let tokenUsage = resolveService(services, 'tokenUsage');
    return {
      ...services,
      frameEngine: this.context.engine,
      ...(tokenUsage ? {
        tokenUsage,
        addTokens: async (serviceKey, usage, options = {}) => await tokenUsage.addTokens(serviceKey, usage, options),
      } : {}),
      forwardFrame: async (forward) => await this.forwardFrame({
        ...forward,
        agent,
        frame,
        services,
      }),
    };
  }

  async recordProviderUsage({ output, ProviderClass, agent, frame, responseFrameID, services }) {
    let usage = normalizeProviderUsage(output.content?.usage);
    if (!usage)
      return null;

    let serviceKey = resolveTokenServiceKey({ usage, ProviderClass, agent });
    let tokenUsage = resolveService(services, 'tokenUsage');
    let aggregateEntry = null;
    if (usage.tracked !== true && tokenUsage && typeof tokenUsage.addTokens === 'function') {
      aggregateEntry = await tokenUsage.addTokens(serviceKey, usage, {
        updatedAt: this.clock(),
        // The session that spent it — the status bar's subtree sum reads
        // exactly this attribution (owner, 2026-12-19).
        sessionId: frame?.sessionID || frame?.sessionId || null,
      });
    }

    this.mergeFrameTokenUsage({ frame, responseFrameID, serviceKey, usage });
    await services?.frameRuntime?.frameStore?.flush?.();

    return {
      serviceKey,
      usage,
      aggregateEntry,
    };
  }

  mergeFrameTokenUsage({ frame, responseFrameID, serviceKey, usage }) {
    let sourceReadTokens = usage.readTokens || usage.inputTokens;
    if (sourceReadTokens > 0) {
      this.mergeSingleFrameTokenUsage({
        frameID: frame.id,
        serviceKey,
        tokenUsage: {
          readTokens: sourceReadTokens,
          inputTokens: usage.inputTokens,
          tokensUsed: sourceReadTokens,
        },
      });
    }

    if (!responseFrameID)
      return;

    this.mergeSingleFrameTokenUsage({
      frameID: responseFrameID,
      serviceKey,
      tokenUsage: {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        readTokens: usage.readTokens,
        writeTokens: usage.writeTokens || usage.outputTokens,
        tokensUsed: usage.tokensUsed,
      },
    });
  }

  mergeSingleFrameTokenUsage({ frameID, serviceKey, tokenUsage }) {
    let existing = this.context.engine.get(frameID);
    if (!existing)
      return;

    let now = this.clock();
    let next = mergeFrameUsage(existing.tokenUsage, serviceKey, tokenUsage, now);
    this.context.engine.merge([{
      ...existing,
      tokenUsage: next,
    }], {
      authorType: 'system',
      authorID: 'token-usage',
      silent: true,
    });
  }

  async createResponseFrame({ agent, frame, responseFrameID, services }) {
    let now = this.clock();
    let agentRoute = createResponseAgentRoute({ sourceFrame: frame, agentID: agent.id });
    let responseFrame = {
      id: responseFrameID,
      type: 'AgentMessage',
      sessionID: frame.sessionID,
      interactionID: frame.interactionID,
      parentID: frame.id,
      authorType: 'agent',
      authorID: agent.id,
      authorDisplayName: agent.name || agent.id,
      timestamp: now,
      createdAt: now,
      updatedAt: now,
      hidden: true,
      deleted: false,
      agentRoute,
      content: {
        text: '',
        thinking: {
          text: '',
          status: 'pending',
        },
        status: 'streaming',
      },
    };

    let merged = this.context.engine.merge([ responseFrame ], {
      authorType: 'agent',
      authorID: agent.id,
    });

    await services?.frameRuntime?.frameStore?.flush?.();

    return merged[0] || this.context.engine.get(responseFrameID) || responseFrame;
  }

  mergeProviderFrame(output, { agent, frame, responseFrameID }) {
    if (!output || output.type === 'Done')
      return;

    let now = this.clock();
    let responseFrame = this.context.engine.get(responseFrameID);
    if (output.phantom && isClosedFrame(responseFrame))
      return;

    let content = normalizeProviderContent(output, responseFrame);
    if (shouldSuppressBlankAgentMessage(output, content)) {
      if (!output.id || output.id === responseFrameID)
        this.cleanupResponseFrame({ responseFrameID, responseFrame, agent, status: 'empty' });

      return;
    }

    let mergedFrame = {
      ...output,
      id: output.id || (output.phantom ? this.context.engine.idGenerator() : responseFrameID),
      responseFrameID: output.responseFrameID || responseFrameID,
      sessionID: output.sessionID || frame.sessionID,
      interactionID: output.interactionID || frame.interactionID,
      parentID: output.parentID ?? frame.id,
      authorType: output.authorType || 'agent',
      authorID: output.authorID || agent.id,
      authorDisplayName: output.authorDisplayName || agent.name || agent.id,
      timestamp: output.timestamp || now,
      createdAt: output.createdAt || now,
      updatedAt: output.updatedAt || now,
      hidden: output.hidden ?? (output.phantom ? true : false),
      deleted: output.deleted ?? false,
      agentRoute: output.agentRoute || this.context.engine.get(responseFrameID)?.agentRoute,
      content,
    };

    let frames = [ normalizeClosingFrame(mergedFrame, { now }) ];
    if (isClosingAgentMessageFrame(mergedFrame)) {
      frames.push(createMessageDoneFrame({
        agent,
        frame,
        responseFrameID,
        responseFrame: frames[0],
        now,
      }));
    }

    this.context.engine.merge(frames, {
      authorType: 'agent',
      authorID: agent.id,
    });
  }

  appendAgentError({ agent, frame, error, responseFrameID = null }) {
    let now = this.clock();
    let type = responseFrameID ? 'AgentMessage' : 'AgentError';
    let existingResponseFrame = responseFrameID ? this.context.engine.get(responseFrameID) : null;
    this.context.engine.merge([{
      id: responseFrameID || this.context.engine.idGenerator(),
      type,
      sessionID: frame.sessionID,
      interactionID: frame.interactionID,
      parentID: frame.id,
      authorType: 'agent',
      authorID: agent.id,
      authorDisplayName: agent.name || agent.id,
      timestamp: now,
      createdAt: now,
      updatedAt: now,
      hidden: false,
      deleted: false,
      agentRoute: existingResponseFrame?.agentRoute,
      content: {
        agentID: agent.id,
        agentName: agent.name || agent.id,
        text: error?.message || 'Agent provider failed',
        error: {
          message: error?.message || 'Agent provider failed',
        },
        status: 'error',
      },
    }], {
      authorType: 'agent',
      authorID: agent.id,
    });
  }

  cleanupResponseFrame({ responseFrameID, responseFrame, agent, status }) {
    if (!responseFrameID)
      return;

    this.context.engine.merge([{
      ...responseFrame,
      id: responseFrameID,
      type: 'AgentMessage',
      authorDisplayName: responseFrame?.authorDisplayName || agent.name || agent.id,
      hidden: true,
      deleted: true,
      content: {
        ...(responseFrame?.content || {}),
        status,
      },
    }], {
      authorType: 'agent',
      authorID: agent.id,
      silent: true,
    });
  }

  async forwardFrame({ frame, targets = [], remove = [], message = '', services = {}, agent = null }) {
    let participantAgentIDs = normalizeStringArray(this.context.session?.participantAgentIDs);
    let sessionID = this.context.session?.id || frame?.sessionID || null;
    // Coordination is a role: the resolved per-session coordinator role (or a
    // custom role carrying the `route` authority) may route frames, even when
    // the legacy agent flag is not set.
    let roleService = resolveSocialRoleService(this.context, services, this.context?.services);
    if (!agent?.id || !isCoordinatorRoleAgent({
      agent,
      agentID: agent.id,
      sessionID,
      roleService,
    }))
      throw new Error('Only a coordinator agent can route frames');

    let targetMentions = await resolveMentionActors(targets, {
      ...this.context.services,
      ...services,
    });
    let mentionedIDs = Object.entries(targetMentions)
      .filter(([actorID, mention]) => mention?.type === 'agent' || participantAgentIDs.includes(actorID))
      .map(([actorID]) => actorID);
    let removeIDs = new Set(normalizeStringArray(remove));

    // Recipients are the trigger truth: start from the frame's existing
    // recipients (or its resolved mentions), then add routed targets and drop
    // any removed actors.
    let existing = normalizeStringArray(frame.recipients);
    if (existing.length === 0 && frame.mentions && typeof frame.mentions === 'object')
      existing = Object.keys(frame.mentions);

    let recipients = [];
    for (let actorID of [ ...existing, ...mentionedIDs ]) {
      if (!actorID || removeIDs.has(actorID) || recipients.includes(actorID))
        continue;

      recipients.push(actorID);
    }

    let mentions = mergeMentionMaps(frame.mentions, targetMentions);
    let updated = {
      ...frame,
      mentions,
      recipients,
      coordinated: true,
    };
    if (message)
      updated.coordination = { message };

    let merged = this.context.engine.merge([ updated ], {
      authorType: 'agent',
      authorID: agent?.id || null,
      silent: true,
    });
    let updatedFrame = merged[0] || this.context.engine.get(frame.id) || updated;
    await services?.frameRuntime?.frameStore?.flush?.();

    let frameRouter = resolveService(services, 'frameRouter') || services?.frameRuntime?.frameRouter;
    let commit = this.context.engine.getLatestCommit();
    if (!frameRouter || !commit)
      return updatedFrame;

    await Promise.resolve();
    frameRouter.enqueue(this.context.engine, {
      ...commit,
      silent: false,
      changes: commit.changes.map((change) => ({ ...change, operation: 'update' })),
    }, this.context.session, {
      services: this.context.services,
    });

    return updatedFrame;
  }

  clock() {
    return this.context.services?.clock?.() || Date.now();
  }

  async scheduleAgentContinuation({ agent, frame, responseFrameID, continuation, services = {} }) {
    let delayMs = normalizeContinuationDelay(continuation.delayMs);
    let now = this.clock();
    let chainDepth = nextChainDepth(frame);

    let budgetGate = services?.budgetGate?.canContinueWithCurrentBudget
      || this.context?.services?.budgetGate?.canContinueWithCurrentBudget
      || canContinueWithCurrentBudget;
    let budget = await budgetGate({
      chainDepth,
      agent,
      sessionID: frame.sessionID,
    });
    if (!budget?.allowed) {
      this.postAutonomousPauseNotice({ frame, now });
      await services?.frameRuntime?.frameStore?.flush?.();
      return null;
    }

    let scheduledAt = now + delayMsToClockUnits(delayMs, now);
    let schedule = {
      agentID: agent.id,
      responseFrameID,
      sourceFrameID: frame.id,
      delayMs,
      continuationPrompt: continuation.continuationPrompt || DEFAULT_CONTINUATION_PROMPT,
      scheduledAt,
      chainDepth,
    };
    return await this.createScheduledAgentContinuationFrame({
      agent,
      frame,
      responseFrameID,
      continuation: schedule,
      services,
    });
  }

  async createScheduledAgentContinuationFrame({ agent, frame, responseFrameID, continuation, services = {} }) {
    let responseFrame = this.context.engine.get(responseFrameID);
    // The avoidable-deferral guard suppresses and cleans up the response
    // placeholder before the provider's Done event is processed. A deleted
    // placeholder is therefore expected here; the explicit continuation is
    // what keeps the turn alive. Only a frame that is truly gone is fatal.
    if (!responseFrame)
      return null;

    let now = this.clock();
    let chainDepth = normalizeChainDepth(continuation.chainDepth);

    // P6 slice (g) (section 12.2(6)): an advancing script refreshes the
    // chain — restart depth at 1 and consume the reset flag, so only steps
    // that make NO progress can grow toward the 64-step pause.
    if (agent?.[CHAIN_DEPTH_RESET_FIELD] === true) {
      chainDepth = 1;
      logScriptExec('chain-refresh', {
        agent: typeof agent?.id === 'string' ? agent.id : null,
        depth: 1,
      });
      try {
        let agentManager = resolveService(services, 'agentManager');
        if (typeof agentManager?.updateAgent === 'function') {
          await agentManager.updateAgent(agent.id, { [CHAIN_DEPTH_RESET_FIELD]: false });
          if (agent && typeof agent === 'object')
            agent[CHAIN_DEPTH_RESET_FIELD] = false;
        }
      } catch (_error) {
        // Advisory: a failed flag clear must not block scheduling.
      }
    }

    // Fail-safe: an over-limit chain pauses instead of scheduling past the
    // threshold. Post one visible notice (non-routing, silent commit) and stop.
    if (exceedsChainLimit(chainDepth)) {
      this.postAutonomousPauseNotice({ frame, now });
      await services?.frameRuntime?.frameStore?.flush?.();
      return null;
    }

    let continuationFrame = {
      id: this.context.engine.idGenerator(),
      type: 'UserMessage',
      sessionID: frame.sessionID,
      interactionID: frame.interactionID,
      parentID: responseFrameID,
      authorType: 'system',
      authorID: 'internal:agent-continuation',
      targetAgentID: agent.id,
      continuationDepth: chainDepth,
      timestamp: continuation.scheduledAt,
      createdAt: now,
      updatedAt: now,
      scheduledAt: continuation.scheduledAt,
      scheduledStatus: 'pending',
      hidden: true,
      deleted: false,
      continuation: {
        ...continuation,
        kind: 'send',
        continuationDepth: chainDepth,
        createdAt: now,
      },
      content: {
        text: buildContinuationPromptText({ agent, responseFrame, continuation }),
        status: 'scheduled',
        agentID: agent.id,
        agentName: agent.name || agent.id,
        sourceFrameID: frame.id,
        responseFrameID,
        continuationPrompt: continuation.continuationPrompt || DEFAULT_CONTINUATION_PROMPT,
      },
    };

    let merged = this.context.engine.merge([ continuationFrame ], {
      authorType: 'system',
      authorID: 'internal:agent-continuation',
    });
    await services?.frameRuntime?.frameStore?.flush?.();
    return merged[0] || this.context.engine.get(continuationFrame.id) || continuationFrame;
  }

  postAutonomousPauseNotice({ frame, now }) {
    let pauseFrame = createAutonomousPauseFrame({
      id: this.context.engine.idGenerator(),
      sessionID: frame.sessionID,
      interactionID: frame.interactionID || null,
      parentID: frame.id || null,
      now,
    });

    this.context.engine.merge([ pauseFrame ], {
      authorType: 'system',
      authorID: 'internal:autonomous-chain',
      silent: true,
    });
  }
}
