'use strict';

import {
  buildMessageBrief,
  buildStartBrief,
} from './agent-script-template.mjs';
import {
  budgetForModel,
  estimateTokens,
  fitMessagesToBudget,
} from './agent-context-budget.mjs';
import {
  iterateAgentResult,
  normalizeConfigFields,
  normalizeStringArray,
  normalizeToolResponseContent,
} from './agent-normalizers.mjs';
import {
  normalizeParticipantAgents,
} from './agent-participants.mjs';
import { stampCoordinatorRoutedFrame } from '../agents/coordinator-update-routing.mjs';
import { isCoordinatorRoleAgent, resolveSocialRoleService } from '../agents/social-role-resolution.mjs';
import {
  applyAvoidableDeferralGuard,
  buildLoopDoneContent,
  captureProviderDoneUsage,
  createLoopState,
  finalizeFrameType,
  handleLoopControl,
  mergeFinalizedProviderFrame,
} from './agent-loop-state.mjs';
import {
  createLoopToolDefinitions,
  createLoopTools,
  dispatchForwards,
  resolvePluginRegistry,
} from './agent-loop-tools.mjs';
import {
  SESSION_SYSTEM_PROMPT,
  buildModelMessages,
  frameToModelTurn,
  resolvePromptContent,
} from './agent-model-context.mjs';
import { PluginInterface } from './plugin-interface.mjs';
import { notifyCoordinatorOfEndTurn } from '../agents/end-turn-notification.mjs';
import {
  buildOcrPrompt,
  normalizeOcrImages,
  normalizeOcrResult,
  OCR_AGENT_SYSTEM_PROMPT,
} from '../ocr/ocr-request.mjs';

export { normalizeConfigFields } from './agent-normalizers.mjs';

export class AgentInterface extends PluginInterface {
  static agentType = null;
  static serviceType = null;
  static configFields = [];
  static maxLoopSteps = 8;

  // Shared frame -> model turn projection. Providers use these so a new core
  // frame type is handled once rather than silently dropped by each adapter.
  static SESSION_SYSTEM_PROMPT = SESSION_SYSTEM_PROMPT;

  // Model-aware context budgeting, exposed to providers that build their own
  // request payloads (for example the Codex plugin) so they do not duplicate
  // the estimation/trimming logic.
  static estimateTokens(text) {
    return estimateTokens(text);
  }

  static budgetForModel(options) {
    return budgetForModel(options);
  }

  static fitMessagesToBudget(messages, options) {
    return fitMessagesToBudget(messages, options);
  }

  static frameToModelTurn(frame, options) {
    return frameToModelTurn(frame, options);
  }

  static buildModelMessages(params, options) {
    return buildModelMessages(params, options);
  }

  static resolvePromptContent(params) {
    return resolvePromptContent(params);
  }

  // Providers call this with the final message list immediately before sending
  // it. The trigger UserMessage stores the list for the client's expanded
  // "sent prompt" view. Providers should call it after their own context
  // fitting/trimming so the stored list matches the real request.
  async recordModelPrompt(messages, params = {}) {
    // Compaction and one-shot prompts are not conversation history. Recording
    // one against the last user frame made the entire compaction request part
    // of that user's model turn on the next request, which could exceed the
    // provider window by hundreds of thousands of tokens.
    if (params.compaction === true || params.oneShot === true || params.rawPrompt === true)
      return null;

    let frame = params.userFrame || params.frame || this.context?.userFrame || this.context?.frame;
    if (!frame || frame.type !== 'UserMessage' || frame.authorType !== 'user' || frame.hidden === true)
      return null;

    let frameRuntime = params.services?.frameRuntime
      || this.context?.services?.frameRuntime
      || this.context?.frameRuntime;
    if (typeof frameRuntime?.recordModelPrompt !== 'function')
      return null;

    let sessionID = params.session?.id || frame.sessionID;
    try {
      return await frameRuntime.recordModelPrompt(sessionID, frame.id, {
        messages,
        agentID: params.agent?.id || this.context?.agent?.id || null,
        agentName: params.agent?.name || this.context?.agent?.name || null,
        userText: frame.content?.text || '',
        messageText: typeof params.prompt === 'string' && params.prompt.trim() !== ''
          ? params.prompt.trim()
          : String(frame.content?.text || '').trim(),
      });
    } catch (error) {
      this.context?.logger?.warn?.(`Unable to record model prompt: ${error?.message || error}`);
      return null;
    }
  }

  // Provider retry contract: once a provider has performed a side effect that
  // must not be repeated (usually executing model-requested tools), it marks
  // the instance retry-unsafe. Core may replay an empty failed request, but
  // never a turn that has crossed this marker.
  get providerRetryUnsafe() {
    return this._providerRetryUnsafe === true;
  }

  markProviderRetryUnsafe() {
    this._providerRetryUnsafe = true;
  }

  async *run(params = {}) {
    yield* this.runAgentLoop(params);
  }

  async *runAgentLoop(params = {}) {
    let context = this.createAgentLoopContext(params);
    let state = createLoopState();

    if (this.shouldRunFirstMessageHook(context)) {
      for await (let output of iterateAgentResult(this.onFirstMessage(context)))
        yield output;
    }

    let stepCount = 0;
    for await (let step of iterateAgentResult(this.createAgentLoopScript(context))) {
      if (state.break || state.nullResponse || state.forwarded || state.finalized)
        break;

      stepCount++;
      if (stepCount > this.maxLoopSteps(context))
        throw new Error(`Agent loop exceeded ${this.maxLoopSteps(context)} steps`);

      if (!step || step.type === 'ask') {
        yield* this.executeAskStep(step || {}, context, state);
        continue;
      }

      if (step.type === 'finalize') {
        state.finalized = true;
        state.finalizedByTool = true;
        let content = normalizeToolResponseContent(step.content);
        state.finalFrame = {
          type: finalizeFrameType(content),
          content,
        };
        break;
      }

      throw new Error(`Unknown agent loop step: ${step.type}`);
    }

    if (state.nullResponse) {
      yield {
        type: 'Done',
        content: buildLoopDoneContent(state, { status: 'null-response' }),
      };
      return;
    }

    if (state.forwarded) {
      yield {
        type: 'Done',
        content: buildLoopDoneContent(state, { status: 'forwarded' }),
      };
      return;
    }

    if (state.finalized) {
      applyAvoidableDeferralGuard(context, state);

      if (state.nullResponse) {
        yield {
          type: 'Done',
          content: buildLoopDoneContent(state, { status: 'null-response' }),
        };
        return;
      }

      if (state.forwarded) {
        yield {
          type: 'Done',
          content: buildLoopDoneContent(state, { status: 'forwarded' }),
        };
        return;
      }

      // The avoidable-deferral guard suppresses a stalling draft: the agent will
      // answer via its immediate continuation instead, so no visible frame is
      // emitted this turn (and the placeholder must not dangle).
      if (state.suppressFinalFrame) {
        yield { type: 'SuppressFinalFrame' };
      } else if (state.finalFrame) {
        state.finalFrame = await stampCoordinatorRoutedFrame(context, state.finalFrame);
        yield state.finalFrame;
      }

      // Dispatch the coordinator notice after the visible frame (when any) is
      // yielded and committed. Hoisted out of the finalFrame branch so a
      // permitted reason-only end-turn (which sets endTurnNotice with no report
      // text), a suppressed deferral draft, or a previously yielded phantom
      // AgentMessage still notifies the coordinator. Best-effort: a failed notice
      // must never fail the turn.
      await dispatchEndTurnNotice(state, context);

      yield {
        type: 'Done',
        content: buildLoopDoneContent(state, {
          status: state.continuation ? 'respond-and-continue' : 'finalized',
          ...(state.continuation ? { continuation: state.continuation } : {}),
        }),
      };
    }
  }

  createAgentLoopContext(params = {}) {
    let participantAgentIDs = normalizeStringArray(params.session?.participantAgentIDs);
    // Owner Vision 2026-12-21 (§3.1.2): the coordinator role is agent-level
    // (`agent.isCoordinator`), and the resolved primary coordinator id is passed
    // in by the router. The retired session pointer is never consulted.
    let coordinatorAgentID = typeof params.coordinatorAgentID === 'string' && params.coordinatorAgentID.trim() !== ''
      ? params.coordinatorAgentID.trim()
      : null;
    let agentID = params.agent?.id || null;
    let roleService = resolveSocialRoleService(params);
    return {
      ...params,
      participantAgentIDs,
      coordinatorAgentID,
      participantAgents: normalizeParticipantAgents(params.participantAgents || params.sessionAgents, {
        participantAgentIDs,
        coordinatorAgentID,
        selfAgentID: agentID,
        roleService,
        sessionID: params.session?.id || null,
      }),
      isCoordinator: params.isCoordinator ?? (coordinatorAgentID
        ? agentID === coordinatorAgentID
        : isCoordinatorRoleAgent({
          agent: params.agent,
          agentID,
          sessionID: params.session?.id || null,
          roleService,
        })),
      suspensionWarning: params.suspensionWarning || null,
    };
  }

  createAgentLoopScript(_context = {}) {
    // The default loop is a single ask. The per-turn message text is derived
    // from the trigger frame in `executeAskStep`; the model-facing prompt shape
    // (Brief A once + Brief B every turn) is assembled by `buildModelMessages`.
    return [{ type: 'ask' }];
  }

  async *executeAskStep(step, context, state) {
    // The window THIS agent's model really has, resolved through the provider's
    // own manifest. Tool exposure is budgeted from it, so a 32k local model is
    // not sent the same schema set as a 1M-token one. Unresolved -> null, which
    // the selection treats as "keep everything".
    let contextWindowTokens = typeof this.resolveContextWindow === 'function'
      ? this.resolveContextWindow(context)
      : null;
    let toolContext = contextWindowTokens == null
      ? context
      : { ...context, contextWindowTokens };

    let tools = createLoopTools(state, toolContext);
    let toolDefinitions = createLoopToolDefinitions(toolContext);
    let yieldedOutput = false;
    // Pass the raw message text (not a pre-built prompt); providers expose it as
    // `params.prompt` and `buildModelMessages` wraps it in the message brief. Keep
    // a non-empty fallback so providers never reject an empty prompt for a routed
    // frame that happens to carry no text (the old monolith always had boilerplate).
    let messageText = step.prompt || context.frame?.content?.text || 'Please continue what you were doing.';
    let result = this.ask(messageText, {
      ...context,
      prompt: step.prompt || null,
      rawPrompt: step.rawPrompt === true,
      tools,
      toolDefinitions,
      step,
    });

    let loopControlOptions = {
      resolveTerminal: (action) => {
        let pluginRegistry = resolvePluginRegistry(context);
        if (typeof pluginRegistry?.getLoopControlTerminal !== 'function')
          return null;

        return pluginRegistry.getLoopControlTerminal(action);
      },
    };

    for await (let output of iterateAgentResult(result)) {
      if (handleLoopControl(output, state, loopControlOptions))
        continue;

      // A LoopControl the loop does not recognise is a hard stop, not something to
      // ignore. Falling through would leave state.finalized/break untouched and let a
      // plugin-supplied control silently keep the turn alive - the unbounded hidden wake
      // path the loop contract forbids. Breaking here bounds it to the current turn.
      if (output?.type === 'LoopControl') {
        state.break = true;
        continue;
      }

      captureProviderDoneUsage(state, output);

      if (state.finalized && output?.type === 'AgentMessage') {
        output = mergeFinalizedProviderFrame(output, state.finalFrame);
        state.finalFrame = output;
        yieldedOutput = true;
        continue;
      }

      if (state.break || state.nullResponse || state.forwarded || state.finalized)
        continue;

      if (output?.type === 'AgentMessage' && output.phantom !== true) {
        state.finalized = true;
        state.finalFrame = output;
        yieldedOutput = true;
        continue;
      }

      yieldedOutput = true;
      yield output;
    }

    if (!yieldedOutput && state.break) {
      yield {
        type: 'Done',
        content: {
          status: 'break',
        },
      };
    }

    if (state.forwarded && !state.forwardDispatched) {
      state.forwardDispatched = true;
      await dispatchForwards(context, state);
    }
  }

  // Generic OCR contract. Providers may override this (the host-command OCR
  // provider runs a local executable); the default asks the provider as a
  // one-shot text request so a regular vision-capable agent can also serve as
  // an OCR bot.
  async runOcr(request = {}) {
    let images = normalizeOcrImages(request.images);
    let textPrompt = buildOcrPrompt({ images, prompt: request.prompt });
    let agent = request.agent || this.context?.agent || null;
    let session = request.session || this.context?.session || { id: 'ocr' };
    let frame = request.frame || {
      id: `ocr-${Date.now()}`,
      type: 'UserMessage',
      sessionID: session.id || null,
      authorType: 'user',
      authorID: 'ocr',
      content: { text: textPrompt },
    };
    let params = {
      ...request,
      frame,
      userFrame: frame,
      session,
      agent,
      config: request.config || agent?.config || {},
      secrets: request.secrets || agent?.secrets || {},
      frames: [],
      sessionFrames: [],
      prompt: textPrompt,
      systemPrompt: request.systemPrompt || OCR_AGENT_SYSTEM_PROMPT,
      rawPrompt: true,
      responseFrameID: '',
      tools: request.tools || {},
      toolDefinitions: request.toolDefinitions || [],
      services: request.services || this.context?.services || {},
    };
    let texts = [];
    for await (let output of this.ask(textPrompt, params)) {
      if (output?.type === 'AgentMessage' && typeof output.content?.text === 'string' && output.content.text.trim() !== '')
        texts.push(output.content.text);
    }
    return normalizeOcrResult({
      text: texts.join('\n').trim(),
      agentID: agent?.id || null,
      agentName: agent?.name || null,
      providerID: this.constructor.pluginID || this.constructor.pluginId || null,
      images,
    });
  }

  async ask() {
    throw new Error(`${this.constructor.name}.ask() is not implemented`);
  }

  async *onFirstMessage() {}

  shouldRunFirstMessageHook(context = {}) {
    if (this.onFirstMessage === AgentInterface.prototype.onFirstMessage)
      return false;

    let agentID = context.agent?.id;
    if (!agentID)
      return true;

    for (let frame of Array.isArray(context.frames) ? context.frames : []) {
      if (frame?.type === 'AgentMessage' && frame.authorID === agentID && frame.phantom !== true)
        return false;
    }

    return true;
  }

  maxLoopSteps() {
    let value = this.constructor.maxLoopSteps;
    return Number.isInteger(value) && value > 0 ? value : 8;
  }

  // Instance wrappers around the pure two-tier builders so tests and providers
  // can assemble either brief directly. These are the model-facing API.
  buildStartBrief(context = {}) {
    return buildStartBrief(context);
  }

  buildMessageBrief(context = {}) {
    return buildMessageBrief(context);
  }

  // The model's context window: from the model manifest first, then from an
  // explicit `config.contextWindowTokens` override. Returns null when unknown.
  resolveContextWindow(context = {}) {
    let modelID = context.config?.model;
    let fromModel = this.contextWindowFor(modelID);
    if (Number.isFinite(fromModel) && fromModel > 0)
      return fromModel;

    let configured = Number(context.config?.contextWindowTokens);
    return Number.isFinite(configured) && configured > 0 ? Math.trunc(configured) : null;
  }

  static async getAgentProviderDescriptor() {
    let pluginID = (this.pluginID && this.pluginID !== 'unknown') ? this.pluginID : this.pluginId;
    return {
      pluginID,
      agentType: this.agentType || pluginID,
      serviceType: this.serviceType || null,
      displayName: this.displayName || pluginID,
      description: this.description || '',
      configFields: normalizeConfigFields(await this.resolveConfigFields()),
    };
  }

  // Resolve the provider's config fields. Providers may override this to make
  // fields dynamic (for example, populating a model list from the configured
  // server). `context` carries the in-progress `{ config, secrets }` so a
  // provider can discover options for a not-yet-saved configuration.
  static async resolveConfigFields(_context = {}) {
    return this.configFields;
  }

  // Optional provider hook for provider-specific validation that cannot be
  // expressed with static `required` flags on config fields. Called by
  // AgentManager while creating an agent, after generic field validation. A
  // provider may throw (or reject) to reject the input. Default: no-op.
  static async validateCreateAgent() {}

  // Model manifest. Providers override this with their available models so the
  // system can aggregate a catalog (see AgentManager.listModels) for model
  // selection and model-aware token budgeting. Descriptor fields:
  //   { id, contextWindow, maxOutputTokens, displayName, description,
  //     pricePerToken, useWhen }
  static getModels() {
    return [];
  }

  // Rough token estimate for a block of text. Providers may override with a
  // more accurate tokenizer.
  estimateTokens(text) {
    let value = typeof text === 'string' ? text : JSON.stringify(text ?? '');
    return Math.max(1, Math.ceil(value.length / 4));
  }

  // Context-window size for a model id, from the provider's manifest.
  //
  // An UNKNOWN id must report unknown. `resolveContextWindow()` treats any finite
  // result as authoritative and never consults the catalog, so substituting
  // `models[0]` here did not fall back -- it answered the compaction trigger with a
  // different model's window and left no trace. A MISSING id (no model chosen yet)
  // still resolves to the provider's declared default, which is what that means.
  //
  // The trade, measured rather than assumed: reporting unknown is not free. A
  // provider whose manifest declares a window on EVERY model (claude: 200000,
  // google: 1048576) used to answer a typo'd id with its first model's window. It
  // now reports unknown, and the compaction chain (resolveEffectiveContextWindow)
  // falls through to the catalog and then to 32768. On a 32k window the 30% trigger
  // is 9830 tokens, while measured overhead alone is ~4205 and overhead plus the 60
  // built-in tool schemas is ~15473 -- permanently true, and a pass cannot reduce
  // it (47.2% of the hard limit). So a bad model id trades a silent wrong window
  // for an honest unknown that lands near the floor. This removes the lie; it does
  // not remove the band, which is the open tool-budget decision. Providers with no
  // window in their manifest (codex) are unaffected either way.
  contextWindowFor(modelID) {
    let models = this.constructor.getModels();
    if (!Array.isArray(models) || models.length === 0)
      return null;

    let modelId = typeof modelID === 'string' ? modelID.trim() : '';
    let match = modelId ? models.find((model) => model?.id === modelId) : models[0];
    return match?.contextWindow || null;
  }

  // Whether the provider wants to compact given token statistics.
  shouldCompact() {
    return { compact: false, reason: '' };
  }

  // Max tokens the compaction summary may consume.
  getMaxCompactionTokens() {
    return 8000;
  }
}

async function dispatchEndTurnNotice(state, context) {
  let notice = state.endTurnNotice;
  if (!notice)
    return;

  state.endTurnNotice = null;
  try {
    state.endTurnNoticeResult = await notifyCoordinatorOfEndTurn({
      context,
      summary: notice.summary,
      details: notice.details,
      reason: notice.reason || '',
    });
  } catch (error) {
    state.endTurnNoticeError = error?.message || String(error);
    let logger = context?.logger || context?.services?.logger;
    logger?.warn?.(`Unable to notify the coordinator after end-turn: ${state.endTurnNoticeError}`);
  }
}
