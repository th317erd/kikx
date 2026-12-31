'use strict';

import { projectFrameMessages } from '../../shared/frame-manager/frame-manager.mjs';
import { isSupersededCoordinatorNotice } from './coordinator-notice-coalescing.mjs';

import {
  normalizeDoneStatus,
  normalizeStringArray,
  resolveService,
  shouldCleanupResponseFrame,
} from './agent-route/normalize.mjs';
import { buildCoordinatorLookups } from './coordinator-resolution.mjs';
import {
  filterRedundantRouteTargets,
  resolveRouteTargets,
  shouldRouteToAgents,
} from './agent-route/targeting.mjs';
import { resolveEffectiveContextWindow } from '../compaction/effective-windows.mjs';
import { estimateRequestOverheadTokens } from '../plugins/agent-model-context.mjs';
import {
  createLoopToolDefinitions,
  selectLoopToolDefinitionsWithinBudget,
} from '../plugins/agent-loop-tools.mjs';
import { toolDefinitionsTokens } from '../plugins/tool-exposure-budget.mjs';
import { totalTokensUsed } from './agent-route/usage.mjs';
import { normalizeContinuation } from './agent-route/continuation.mjs';
import { AgentRouteFramePluginBase } from './agent-route/agent-route-frame-plugin-base.mjs';
import { runProviderWithRetry } from './provider-retry.mjs';
import { withProviderWaitHeartbeat } from './provider-wait-heartbeat.mjs';
import { framePriority } from '../../shared/frame-priority.mjs';
import { resolveTurnCompletionContinuation } from './turn-completion.mjs';
import { notifyParentOfAgentError } from './end-turn-notification.mjs';
import { nextChainDepth } from '../runtime/autonomous-chain.mjs';

export class AgentRouteFramePlugin extends AgentRouteFramePluginBase {
  static pluginID = 'internal:agent-router';

  async process(next, done) {
    let frame = this.context.newFrame;
    if (!shouldRouteToAgents(this.context, frame)) {
      await next(this.context);
      return;
    }

    let participantAgentIDs = normalizeStringArray(this.context.session?.participantAgentIDs);
    if (participantAgentIDs.length === 0) {
      await next(this.context);
      return;
    }

    let services = this.context.services || {};
    let agentManager = resolveService(services, 'agentManager');
    let pluginRegistry = resolveService(services, 'pluginRegistry');

    if (!agentManager)
      throw new Error('AgentRouteFramePlugin requires agentManager');

    if (!pluginRegistry)
      throw new Error('AgentRouteFramePlugin requires pluginRegistry');

    // Owner Vision 2026-12-21 (§3.1.2): the coordinator is resolved from
    // agent-level coordinator flags (ranked, walking ancestors). No forced
    // promotion — a session of only workers resolves to none.
    let frameRuntime = resolveService(services, 'frameRuntime') || services?.frameRuntime || this.context.frameRuntime || null;
    let sessionID = this.context.session?.id || frame?.sessionID || '';
    let lookups = await buildCoordinatorLookups({
      sessionID,
      session: this.context.session || null,
      runtime: frameRuntime,
      agentManager,
    });
    let coordinatorAgentID = lookups.resolution.coordinatorAgentID;
    // Exactly ONE coordinator acts per session: the resolved primary
    // coordinator. A second agent that happens to carry the isCoordinator flag
    // (e.g. from legacy data) runs as an ordinary participant here instead of
    // claiming the coordinator role — the Kikx2 "TWO coordinators" incident.
    let isCoordinatorRole = (agentID) => Boolean(coordinatorAgentID) && agentID === coordinatorAgentID;

    let coordinated = frame?.coordinated === true;
    let hasExplicitTarget = typeof frame?.targetAgentID === 'string' && frame.targetAgentID.trim() !== '';
    // The coordinator is the sole initial target for ordinary frames. An
    // explicit targetAgentID bypass (scheduled continuation, process wake) goes
    // straight to that agent instead, in both the coordinated and uncoordinated
    // cases. resolveRouteTargets already implements the bypass precedence.
    let initialRouteTargets;
    if (hasExplicitTarget || coordinated)
      initialRouteTargets = resolveRouteTargets({ frame, participantAgentIDs, coordinatorAgentID });
    else if (coordinatorAgentID && frame?.authorID === coordinatorAgentID)
      // The coordinator spoke; it is never re-woken by its own message.
      initialRouteTargets = [];
    else if (coordinatorAgentID && participantAgentIDs.includes(coordinatorAgentID))
      initialRouteTargets = [ coordinatorAgentID ];
    else
      // Either no coordinator resolves or the resolved coordinator is not a
      // participant of this session (inherited from an ancestor): never leave
      // the message silently unrouted — wake the local participants instead.
      initialRouteTargets = participantAgentIDs.filter((agentID) => agentID !== frame?.authorID);

    let frameRouter = resolveService(services, 'frameRouter') || services?.frameRuntime?.frameRouter;
    let initialTargets = filterRedundantRouteTargets({
      frame,
      routeTargets: initialRouteTargets,
      frameEngine: this.context.engine,
    });
    let suspended = frameRuntime?.isSessionSuspended?.(sessionID) === true;
    let precomputedSuspensionWarnings = new Map();
    // Consume the coordinator warning before auto-resuming it for a human turn.
    // Resuming the last suspended agent clears the suspension, and with it the warning.
    if (suspended && frame?.authorType === 'user' && frame?.coordinated !== true) {
      let warning = frameRuntime?.consumeAgentSuspensionWarning?.(sessionID, coordinatorAgentID, {
        isCoordinator: true,
      });
      if (warning?.message)
        precomputedSuspensionWarnings.set(coordinatorAgentID, warning.message);
    }

    if (suspended)
      initialTargets = await this.filterSuspendedTargets({
        targets: initialTargets,
        frame,
        sessionID,
        coordinatorAgentID,
        frameRuntime,
        agentManager,
        autoResumeCoordinator: true,
      });

    if (initialTargets.length === 0) {
      if (suspended)
        done();
      else
        await next(this.context);
      return;
    }

    let dispatch = async () => {
      let engineFrames = typeof this.context.engine?.toArray === 'function'
        ? this.context.engine.toArray()
        : [];
      for (let agentID of initialTargets) {
        if (isSupersededCoordinatorNotice(frame, engineFrames, agentID)) {
          try { await frameRuntime?.markFrameDelivered?.(sessionID, frame?.id); } catch (_error) {}
          continue;
        }
        let consumedWarning = frameRuntime?.consumeAgentSuspensionWarning?.(sessionID, agentID, {
          isCoordinator: isCoordinatorRole(agentID),
        })?.message || null;
        let suspensionWarning = precomputedSuspensionWarnings.get(agentID) || consumedWarning;
        await this.routeAgent({
          agentID,
          coordinatorAgentID,
          agentManager,
          pluginRegistry,
          services,
          frame,
          suspensionWarning,
        });
      }

      // The coordinator has now had its turn and may have added or removed
      // recipients via the route tool. If it routed, its re-enqueued
      // `coordinated` pass dispatches recipients; otherwise this pass does.
      // Recipients are read here (not before the coordinator ran), so the
      // coordinator's `remove` is authoritative.
      if (coordinated || hasExplicitTarget)
        return;

      let currentFrame = this.context.engine.get(frame?.id) || frame;
      if (currentFrame?.coordinated === true)
        return;

      let recipientTargets = resolveRouteTargets({ frame: currentFrame, participantAgentIDs, coordinatorAgentID })
        .filter((agentID) => agentID !== coordinatorAgentID);
      if (frameRuntime?.isSessionSuspended?.(sessionID) === true)
        recipientTargets = await this.filterSuspendedTargets({
          targets: recipientTargets,
          frame: currentFrame,
          sessionID,
          coordinatorAgentID,
          frameRuntime,
          agentManager,
          autoResumeCoordinator: false,
        });

      for (let agentID of recipientTargets) {
        let suspensionWarning = frameRuntime?.consumeAgentSuspensionWarning?.(sessionID, agentID, {
          isCoordinator: isCoordinatorRole(agentID),
        })?.message || null;
        await this.routeAgent({
          agentID,
          coordinatorAgentID,
          agentManager,
          pluginRegistry,
          services,
          frame: currentFrame,
          suspensionWarning,
        });
      }
    };

    // Pin the session runtime across the whole serial run. Without this, an
    // unrelated session load could evict the runtime mid-run, detaching the
    // engine captured in `this.context` and dropping every later commit.
    frameRuntime?.pinSession?.(sessionID);
    let runPinned = async () => {
      try {
        await dispatch();
      } finally {
        frameRuntime?.unpinSession?.(sessionID);
      }
    };

    if (typeof frameRouter?.runSerial === 'function')
      frameRouter.runSerial(sessionID, runPinned, { priority: framePriority(frame) });
    else if (typeof frameRouter?.runBackground === 'function')
      frameRouter.runBackground(runPinned);
    else
      await runPinned();

    done();
  }

  async filterSuspendedTargets({ targets = [], frame, sessionID, coordinatorAgentID, frameRuntime, agentManager = null, autoResumeCoordinator = false }) {
    // A coordinated user frame is already the coordinator's routed pass; it must
    // not be mistaken for a fresh human turn that only wakes the coordinator.
    let human = frame?.authorType === 'user' && frame?.coordinated !== true;
    if (human) {
      if (autoResumeCoordinator && coordinatorAgentID) {
        if (typeof frameRuntime?.recordAgentResumes === 'function') {
          await frameRuntime.recordAgentResumes(sessionID, [ coordinatorAgentID ], {
            reason: 'human-message',
            agentManager,
          });
        } else {
          frameRuntime?.resumeAgent?.(sessionID, coordinatorAgentID);
        }
        // A real user turn always wakes the coordinator, even when the user
        // explicitly targeted a worker. The coordinator explains the suspension
        // and decides whether to resume that worker.
        return [ coordinatorAgentID ];
      }
      return targets.includes(coordinatorAgentID) ? [ coordinatorAgentID ] : [];
    }

    // Coordinator-authored routed work may reach agents that the coordinator has
    // explicitly resumed. Scheduled/plugin/external messages never wake a
    // suspended agent, and never wake the coordinator while suspension is active.
    if (frame?.coordinated !== true)
      return [];

    return targets.filter((agentID) => (
      agentID !== coordinatorAgentID
      && !frameRuntime?.isAgentSuspended?.(sessionID, agentID)
    ));
  }

  // True when the pre-created response placeholder is still an unfinalized
  // hidden `streaming`/`pending` AgentMessage. A visible/complete frame, or a
  // deleted/cleanup-finalized placeholder, is not dangling.
  hasDanglingResponsePlaceholder(responseFrameID) {
    if (!responseFrameID)
      return false;

    let responseFrame = this.context.engine.get(responseFrameID);
    if (!responseFrame || responseFrame.hidden !== true || responseFrame.deleted === true)
      return false;

    return responseFrame.content?.status === 'streaming'
      || responseFrame.content?.status === 'pending';
  }

  async routeAgent({ agentID, coordinatorAgentID, agentManager, pluginRegistry, services, frame, suspensionWarning = null }) {
    let agent;
    let responseFrameID = null;
    let doneStatus = '';
    let continuation = null;
    let finalizedByTool = false;
    let sessionID = this.context.session?.id || frame.sessionID || '';
    let frameRuntime = resolveService(services, 'frameRuntime') || services?.frameRuntime;
    try {
      agent = await agentManager.getAgent(agentID, { includeSecrets: true });
      if (!agent?.id)
        throw new Error(`Unknown agent: ${agentID}`);

      if (agent.enabled === false)
        throw new Error(`Agent is disabled: ${agentID}`);

      let ProviderClass = pluginRegistry.getAgentProvider(agent.pluginID);
      if (!ProviderClass)
        throw new Error(`Unknown agent provider: ${agent.pluginID}`);

      // Exactly one coordinator acts per session: the resolved primary
      // coordinator. A second flagged agent runs as an ordinary participant in
      // this session (Kikx2 "TWO coordinators" incident, 2026-12-21).
      let isPrimaryCoordinator = Boolean(coordinatorAgentID) && agentID === coordinatorAgentID;

      frameRuntime?.markAgentRunStart?.(sessionID, agentID, frame.order);

      let participantAgents = await this.loadParticipantAgents({
        participantAgentIDs: this.context.session?.participantAgentIDs,
        agentManager,
        currentAgent: agent,
      });
      let sessionFrames = typeof this.context.engine.toArray === 'function'
        ? projectFrameMessages(this.context.engine.toArray())
        : [];
      let compactionService = resolveService(services, 'compactionService');
      let contextMemory = null;
      if (typeof compactionService?.prepareAgentContext === 'function') {
        // Count what this request will really carry, not just the projected
        // history. Measured without it: the 30% trigger actually fired at 23.6%
        // of the hard limit (32k, 128k and 200k alike), so agents compacted
        // earlier than the threshold asks. The estimate is pure and runs before
        // the provider exists, so tool schemas are deliberately NOT included
        // (see the estimator's comment, which also records the ~8% over-count
        // in countFrameTokens and the remaining gap to a true 30%).
        // The schemas this agent will ACTUALLY be sent, priced the same way
        // exposure selects them, so the trigger is charged for the request that
        // goes out and not for an inventory the model never sees.
        let toolSchemaTokens = 0;
        try {
          let providerClass = pluginRegistry.getAgentProvider(agent.pluginID);
          let toolContext = {
            isCoordinator: isPrimaryCoordinator,
            agent,
            contextWindowTokens: resolveEffectiveContextWindow({ agent, providerClass }),
          };
          toolSchemaTokens = toolDefinitionsTokens(
            selectLoopToolDefinitionsWithinBudget(createLoopToolDefinitions(toolContext), toolContext));
        } catch (_error) {
          // Pricing is an accounting improvement, never a reason to fail a turn.
          // Unpriced means the trigger under-counts exactly as it did before.
          toolSchemaTokens = 0;
        }

        let usageOverheadTokens = estimateRequestOverheadTokens({
          session: this.context.session,
          frame,
          agent,
          participantAgents,
          coordinatorAgentID,
          config: agent?.config || {},
          toolSchemaTokens,
        });
        contextMemory = await compactionService.prepareAgentContext({
          session: this.context.session,
          frameEngine: this.context.engine,
          triggerFrame: frame,
          agent,
          participantAgents,
          services,
          routerContext: this.context,
          coordinatorAgentID,
          usageOverheadTokens,
        });
        if (Array.isArray(contextMemory?.frames))
          sessionFrames = contextMemory.frames;
      }

      responseFrameID = this.context.engine.idGenerator();
      let responseFrame = await this.createResponseFrame({ agent, frame, responseFrameID, services });
      let tokenUsage = resolveService(services, 'tokenUsage');
      let tokenUsageSnapshot = typeof tokenUsage?.snapshot === 'function' ? tokenUsage.snapshot() : {};
      let todoState = await this.loadAgentTodoState({ agent, services, session: this.context.session });
      let questionsState = await this.loadAgentQuestionsState({ agent, services });
      let cwdState = await this.loadAgentCwdState({ agent, services, session: this.context.session });
      let providerServices = this.providerServices({ services, agent, frame });
      let createProvider = () => new ProviderClass({
        ...this.context,
        agent,
        services: providerServices,
      });
      let runParams = {
        frame,
        userFrame: frame,
        session: this.context.session,
        participantAgents,
        agent,
        config: agent.config || {},
        secrets: agent.secrets || {},
        frames: sessionFrames,
        sessionFrames,
        contextMemory,
        tokenUsage: tokenUsageSnapshot,
        todoState,
        questionsState,
        cwdState,
        totalTokensUsed: typeof tokenUsage?.totalTokensUsed === 'function'
          ? tokenUsage.totalTokensUsed()
          : totalTokensUsed(tokenUsageSnapshot),
        services: providerServices,
        responseFrameID,
        responseFrame,
        coordinatorAgentID,
        isCoordinator: isPrimaryCoordinator,
        suspensionWarning,
      };

      if (frameRuntime?.hasAgentCancellation?.(sessionID, agentID)) {
        this.cleanupResponseFrame({ responseFrameID, responseFrame, agent, status: 'cancelled' });
        await services?.frameRuntime?.frameStore?.flush?.();
        return { status: 'cancelled' };
      }

      if (frameRuntime?.hasAgentSteering?.(sessionID, agentID)) {
        this.cleanupResponseFrame({ responseFrameID, responseFrame, agent, status: 'steered' });
        await services?.frameRuntime?.frameStore?.flush?.();
        return { status: 'steered' };
      }

      // The person's message is being handed to the provider right here, so
      // record that the agent received it. Deliberately AFTER the cancellation
      // and steering guards above: those return before any provider call, so a
      // turn that stops there was never fed, and marking it delivered would be
      // a lie. Wrapped because a display concern must never be able to fail a
      // real turn.
      try {
        await frameRuntime?.markFrameDelivered?.(sessionID, frame?.id);
      } catch (error) {
        console.warn(`[kikx] delivery mark failed for ${frame?.id}: ${error.message}`);
      }

      // Owner issue #2: while the provider call sits pending (up to its 600s
      // timeout) this iterator yields NOTHING — no frames, no jiggle, no data
      // clock. The wrapper injects phantom busy beats at cadence (default 15s,
      // overridable per-agent via providerServices.providerWaitHeartbeatMs)
      // so the bot visibly works even when the provider is silent; beats are
      // phantom + non-substantive, so retry/merge semantics are untouched.
      for await (let output of withProviderWaitHeartbeat(runProviderWithRetry({
        createProvider,
        runParams,
        retryDelaysMs: providerServices?.providerRetryDelaysMs,
        onRetry({ attempt, maxAttempts, delayMs, error }) {
          console.warn(`[kikx] provider ${agent.pluginID} retry ${attempt}/${maxAttempts} in ${delayMs}ms: ${error.message}`);
        },
      }), { intervalMs: providerServices?.providerWaitHeartbeatMs })) {
        if (frameRuntime?.hasAgentCancellation?.(sessionID, agentID)) {
          this.cleanupResponseFrame({ responseFrameID, responseFrame, agent, status: 'cancelled' });
          await services?.frameRuntime?.frameStore?.flush?.();
          return { status: 'cancelled' };
        }

        if (frameRuntime?.hasAgentSteering?.(sessionID, agentID)) {
          this.cleanupResponseFrame({ responseFrameID, responseFrame, agent, status: 'steered' });
          await services?.frameRuntime?.frameStore?.flush?.();
          return { status: 'steered' };
        }

        // The agent suppressed its own visible frame (avoidable-deferral guard):
        // finalize the placeholder invisible+complete so it neither renders nor
        // dangles, and let any scheduled continuation deliver the real answer.
        if (output?.type === 'SuppressFinalFrame') {
          this.cleanupResponseFrame({ responseFrameID, responseFrame, agent, status: 'suppressed' });
          continue;
        }

        if (output?.type === 'Done') {
          let status = normalizeDoneStatus(output.content?.status);
          doneStatus = status || doneStatus;
          continuation = normalizeContinuation(output.content?.continuation) || continuation;
          finalizedByTool = output?.content?.finalized === true;
          if (shouldCleanupResponseFrame(status))
            this.cleanupResponseFrame({ responseFrameID, responseFrame, agent, status });

          await this.recordProviderUsage({
            output,
            ProviderClass,
            agent,
            frame,
            responseFrameID,
            services,
          });

          break;
        }

        this.mergeProviderFrame(output, { agent, frame, responseFrameID });
      }

      // P5(b) turn-completion hook (plan §12.2(6)): silence must not escape
      // the loop — a scripted agent that neither continued nor ended gets a
      // re-wake carrying the active line; explicit exits keep legacy behavior,
      // and (owner report 2026-12-17, Miri) an UNSCRIPTED agent with open
      // todos gets a re-wake too — evidence that work remains.
      continuation = resolveTurnCompletionContinuation({
        agent,
        continuation,
        finalized: finalizedByTool,
        todos: todoState,
        chainDepth: nextChainDepth(frame),
      });

      if (continuation && responseFrameID)
        await this.scheduleAgentContinuation({ agent, frame, responseFrameID, continuation, services });

      // A turn that ends without a visible response (and without a silent
      // status that cleaned the placeholder) would otherwise leave the
      // pre-created hidden `streaming` frame dangling. Finalize it as a visible
      // error so the placeholder never survives the turn.
      if (this.hasDanglingResponsePlaceholder(responseFrameID)) {
        let missingResponseError = new Error('Agent provider finished without producing a response');
        this.appendAgentError({
          agent: agent || { id: agentID, name: agentID },
          frame,
          error: missingResponseError,
          responseFrameID,
        });
        await services?.frameRuntime?.frameStore?.flush?.();
        await this.notifyAgentError({ agentID, agent, frame, sessionID, error: missingResponseError, agentManager, services, frameRuntime });
        doneStatus = doneStatus || 'error';
      }

      return { status: doneStatus };
    } catch (error) {
      this.appendAgentError({
        agent: agent || { id: agentID, name: agentID },
        frame,
        error,
        responseFrameID,
      });
      await services?.frameRuntime?.frameStore?.flush?.();
      await this.notifyAgentError({ agentID, agent, frame, sessionID, error, agentManager, services, frameRuntime });

      return { status: 'error' };
    } finally {
      frameRuntime?.markAgentRunEnd?.(sessionID, agentID);
    }
  }

  // Owner report 2026-12-22: an agent that tried to use a sub-agent must be
  // notified AND woken when that sub-agent dies on a provider/configuration
  // error (MiMo with model "MiMo" -> Ollama HTTP 404), so it can correct the
  // cause and carry on. Best-effort: the failure notice must never mask the
  // original error.
  async notifyAgentError({ agentID, agent, frame, sessionID, error, agentManager, services, frameRuntime }) {
    try {
      return await notifyParentOfAgentError({
        context: {
          agent: { id: agent?.id || agentID, name: agent?.name || agentID },
          session: this.context.session || null,
          frame: frame || this.context.frame || null,
          frameRuntime: frameRuntime || this.context.frameRuntime || null,
          services,
          agentManager,
        },
        agentID,
        agentName: agent?.name || agentID,
        sessionID,
        session: this.context.session || null,
        errorMessage: error?.message || String(error || ''),
        reason: 'agent-error',
      });
    } catch (notifyError) {
      console.warn(`[kikx] unable to notify parent of agent error for ${agentID}: ${notifyError?.message || notifyError}`);
      return null;
    }
  }
}

export function registerAgentRouting(frameRouter) {
  if (!frameRouter?.registerSelector)
    throw new TypeError('registerAgentRouting() requires a FrameRouter');

  frameRouter.registerSelector('Type:UserMessage', AgentRouteFramePlugin, AgentRouteFramePlugin.pluginID);
  frameRouter.registerSelector('Type:AgentMessage', AgentRouteFramePlugin, AgentRouteFramePlugin.pluginID);
  // Coordination wakes are first-class visible SystemHandoff frames now; they
  // are not hidden UserMessages and not agentOnly, so without this selector
  // a fired wake persisted and showed scheduledStatus:'fired' while never
  // reaching AgentRouteFramePlugin — the wake→turn conversion failure.
  frameRouter.registerSelector('Type:SystemHandoff', AgentRouteFramePlugin, AgentRouteFramePlugin.pluginID);

  // A transport frame type is routed, or nothing a plugin writes can wake an agent.
  //
  // The two selectors above are exact type matches (SelectorCompiler compiles
  // 'Type:UserMessage' to `frame.type === 'UserMessage'`), so a frame of a
  // *plugin-registered* type - the Discord transport's DiscordFrame - matched
  // nothing and was never dispatched here at all. shouldRouteAgentOnlyFrame()
  // below exists precisely to route such frames, and was unreachable for every
  // frame it was written for. The live symptom was silence: the frame persisted,
  // the coordinator resolved, and no turn started.
  //
  // The matcher keys on `agentOnly`, which frame-runtime stamps from the
  // registered frame-type class and never from the caller, so a plugin cannot
  // forge a wake by pretending to be one. A frame type that is not agent-only is
  // left to its own selector rather than defaulted to routing.
  frameRouter.registerSelector(
    (frame) => frame?.agentOnly === true,
    AgentRouteFramePlugin,
    AgentRouteFramePlugin.pluginID,
  );
}
