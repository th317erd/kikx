'use strict';

// Shared mapping from Kikx frames to model chat turns.
//
// Every agent provider adapter (Ollama, OpenAI/Codex, future providers) needs
// the same "which frames become model turns, and as which role" decision. The
// decision now lives in the frame-type class hierarchy: each frame type maps
// itself to a neutral turn via `toAgentMessage()`. This module is the thin
// consumer that builds the typed frame and delegates, so a new frame type is
// handled once — and a plugin can override a frame type through the registry.
//
// Compaction frames are the motivating case: they are hidden from the UI but are
// the model's only memory of the turns they replaced, so they must be projected
// into the prompt even though they are hidden.

import { createTypedFrame } from '../frames/frame-types/create-typed-frame.mjs';
import { resolveService } from '../runtime/frame-runtime-normalize.mjs';
import { selectCompactionLevels } from '../compaction/compaction-summary.mjs';
import { shouldSendStartBrief, markStartBriefSent } from './agent-brief-state.mjs';
import {
  buildMessageBrief,
  buildStartBrief,
} from './agent-script-template.mjs';
import { COMMUNICATION_CONTRACT_LINES, SYSTEM_INVARIANT_LINES } from './agent-precepts.mjs';
import { stripLegacyToolCallMarkup } from '../../shared/legacy-tool-call-markup.mjs';

export { isCompactionFrame } from '../frames/frame-types/frame-type-helpers.mjs';

const DEFAULT_SESSION_SYSTEM_PROMPT = [
  'You are an agent participating in a Kikx session. Use the cached session history as conversational memory. Respond only to the newest user message unless the user asks about prior context.',
  'When history has been compacted, treat the summary as historical context: recover the current objective, latest accepted correction, owed work, and next step from current evidence; continue the current work from the newest user request, do not restart from scratch, and do not treat the summary as a new assignment. If the newest request conflicts with remembered state, the newest request wins.',
  '',
  ...SYSTEM_INVARIANT_LINES,
  '',
  ...COMMUNICATION_CONTRACT_LINES,
].join('\n');

export const SESSION_SYSTEM_PROMPT = DEFAULT_SESSION_SYSTEM_PROMPT;

// Resolve the text a provider should treat as the prompt for the current turn:
// an explicit prompt wins, else the triggering frame's text.
export function resolvePromptContent(params = {}) {
  if (typeof params.prompt === 'string' && params.prompt.trim() !== '')
    return params.prompt;

  if (typeof params.frame?.content?.text === 'string')
    return params.frame.content.text;

  return '';
}

// Map one frame to a neutral model turn `{ role, content }`, or null when the
// frame does not belong in the model context. The frame-type class owns the
// decision; an optional `options.registry` lets a plugin override the type.
export function frameToModelTurn(frame, options = {}) {
  let typed = createTypedFrame(frame, { registry: options.registry || null });
  let turn = typed.toAgentMessage(options);
  if (!turn || typeof turn.content !== 'string')
    return turn;

  if (turn.role === 'assistant' && turn.content.trim() !== '') {
    let cleaned = stripLegacyToolCallMarkup(turn.content);
    if (cleaned.trim() === '')
      return null;
    if (cleaned !== turn.content)
      turn = { ...turn, content: cleaned };
  }

  // A frame may carry an audit tail alongside its text - an edited message keeps the
  // original and appends what changed. The type owns the base rendering, and the tail is
  // appended here so it reaches the agent without every frame type having to know about
  // it. The original text stays first: the agent must always see what was said before
  // what was changed.
  let audit = frame?.content?.audit;
  if (!Array.isArray(audit) || audit.length === 0)
    return turn;

  let lines = audit
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry) => {
      let when = typeof entry.editedAt === 'string' ? entry.editedAt : 'an earlier time';
      let diff = typeof entry.diff === 'string' ? entry.diff : '(no diff recorded)';
      return `Edited at ${when}. The diff is:\n${diff}`;
    });

  if (lines.length === 0)
    return turn;

  return {
    ...turn,
    content: `${turn.content}\n\n--- edit history ---\n${lines.join('\n\n')}`,
  };
}

// Build the full ordered message list for a provider request (two-tier, P3):
//
//   [system]                        — stable authority, invariants, communication
//   [history…]                      — projected frame turns, trigger skipped
//   [Brief B as the final user turn] — raw trigger text first; Brief A text is
//                                    prepended inside this same user turn when
//                                    shouldSendStartBrief (P4) is true.
//
// Brief A is intentionally embedded after the raw user text rather than emitted
// as a separate user message: this preserves the byte-identical history prefix
// providers cache across turns. The trigger/message text appears exactly once.
export function buildModelMessages(params = {}, options = {}) {
  let frames = Array.isArray(params.frames) ? params.frames : [];
  let messages = [];
  // Which registry resolves a 'FrameType<Type>' override. An explicit
  // options.registry always wins. No production provider passes options -- both
  // call `this.constructor.buildModelMessages(params)` -- so fall back to the
  // plugin registry carried on the services object core already hands every
  // provider. Without this fallback the override hook is registered, listed in
  // the inventory, and changes no message.
  let registry = options.registry
    || resolveService(options.services || params.services, 'pluginRegistry')
    || null;
  let currentFrameID = params.frame?.id || null;
  let currentAgentID = params.agent?.id || '';
  let systemPrompt = typeof options.systemPrompt === 'string'
    ? options.systemPrompt
    : (typeof params.systemPrompt === 'string' && params.systemPrompt.trim() !== ''
      ? params.systemPrompt
      : DEFAULT_SESSION_SYSTEM_PROMPT);
  let isRawPrompt = params.rawPrompt === true || params.compaction === true || params.oneShot === true;
  // Which compaction priority levels this model's window can afford (P7). An
  // unknown window yields every level, so this never filters when unsure.
  let compactionLevels = selectCompactionLevels(resolveContextWindowTokens(params));

  messages.push({ role: 'system', content: systemPrompt });

  // Brief A is scaffolding, not conversation history. Put it at the tail of
  // this turn's prompt instead of between the system message and history so the
  // history prefix stays byte-identical from one turn to the next. The previous
  // turn's final user message starts with the raw user text, which is exactly
  // what the next turn replays as history; the provider can therefore reuse the
  // cached prefix through that text. Brief A only appears on (re)starts and is
  // beyond that reusable prefix.
  let startBriefText = '';
  if (!isRawPrompt && shouldSendStartBrief(params).send) {
    let startBrief = buildStartBrief(params);
    if (startBrief.text.trim() !== '') {
      startBriefText = startBrief.text;
      markStartBriefSent(params);
    }
  }

  for (let frame of frames) {
    if (currentFrameID && frame?.id === currentFrameID)
      continue;

    let message = frameToModelTurn(frame, {
      currentAgentID,
      currentFrameID,
      registry,
      compactionLevels,
    });
    if (message)
      messages.push(message);
  }

  // Raw-prompt mode: one-shot/compaction turns (P3) carry their own bespoke
  // prompt rather than a session message. Keep it as-is so the compaction
  // contract is preserved; only the normal agent turn gets Brief A + Brief B.
  if (isRawPrompt) {
    messages.push({ role: 'user', content: resolvePromptContent(params) });
    return messages;
  }

  let messageBrief = buildMessageBrief({
    ...params,
    messageText: resolvePromptContent(params),
    startBriefText,
  });
  // A hidden/continuation frame must still carry its message. Providers fall back
  // to `frame.content.text` when the prompt is empty, so only substitute that
  // fallback when no brief text can be produced at all.
  let briefContent = messageBrief.text.trim() !== ''
    ? messageBrief.text
    : resolvePromptContent(params);
  messages.push({ role: 'user', content: briefContent });

  return messages;
}

// Total context window available to this request. Providers may pass a resolved
// window as `params.contextWindow`; otherwise the agent config override
// (`contextWindowTokens`) is used. Returns null when neither is known, which
// tells `selectCompactionLevels` not to filter.
export function resolveContextWindowTokens(params = {}) {
  for (let value of [ params.contextWindow, params.config?.contextWindowTokens ]) {
    if (value == null || value === '')
      continue;

    let number = Number(value);
    if (Number.isFinite(number) && number > 0)
      return number;
  }

  return null;
}

// Non-history tokens this request carries: the system prompt, Brief A when it
// is sent, and Brief B (the per-turn envelope). Excludes projected history,
// which the caller counts separately.
//
// Why this exists: the compaction trigger computes
// `countFrameTokens(contextFrames) + usageOverheadTokens`
// (frame-context-builder.mjs:59). The builder always accepted that overhead, but
// no production caller supplied it, so it was 0 and the trigger measured history
// alone. MEASURED (see the spec for the harness):
//   - a typical coordinator turn carries 4,205 non-history tokens;
//   - with the overhead omitted, the trigger fired at 23.6% of the hard limit on
//     32k, 128k and 200k windows alike -- i.e. the requested "~30%" was
//     under-shooting by about a fifth, and the agent compacted earlier than asked.
//   - with it counted, the same windows fire at 27.2% / 24.4% / 24.1%.
// The remaining gap to 30% is NOT this function: countFrameTokens over-counts
// rendered history by ~8% (it measures the serialized frame rather than the turn
// the provider receives), which pushes the other way, and tool schemas --
// uncounted here, see below -- push back again. Both are pre-existing and
// recorded rather than silently absorbed here.
//
// Deliberately pure: it runs BEFORE the provider is constructed
// (agent-route-frame-plugin.mjs prepares context ahead of `createProvider`), so
// it cannot ask a provider for its tool schema. That ordering is why this value
// was previously left at 0.
//
// Tool schemas are therefore supplied BY THE CALLER as `toolSchemaTokens`, from
// the same selection that decides what the model is actually sent
// (`selectLoopToolDefinitionsWithinBudget`). The schema for a CORE tool does not
// need a provider: it comes from `AGENT_TOOL_DEFINITIONS`. Plugin-registered
// tools are still excluded, because their inventory lives in the registry the
// caller holds, not here.
export function estimateRequestOverheadTokens(params = {}) {
  // Mirrors buildModelMessages() message for message. It does NOT re-derive the
  // composition, because two independent derivations drift: rebuilding Brief B
  // with an empty `startBriefText` and adding Brief A separately undercounted by
  // 2 characters, since the builder splices Brief A in as extra array elements
  // and each one adds a '\n' join. Parity is pinned by a test that compares this
  // number against the real assembled request.
  //
  // Pure and side-effect free: it never mutates the start-brief marker (only
  // markStartBriefSent does that), and it is safe to call before the provider
  // exists. Timestamps inside the brief are fixed-width, so a millisecond
  // boundary between this call and the real build cannot change the LENGTH.
  let systemPrompt = typeof params.systemPrompt === 'string' && params.systemPrompt.trim() !== ''
    ? params.systemPrompt
    : DEFAULT_SESSION_SYSTEM_PROMPT;

  // Accumulate characters and round once: the request is one request, so
  // ceiling each piece separately drifts a token or two upward.
  let totalChars = String(systemPrompt ?? '').length;

  let isRawPrompt = params.rawPrompt === true || params.compaction === true || params.oneShot === true;

  // Raw-prompt mode (one-shot / compaction) sends only [system, prompt] -- no
  // Brief A, no envelope. Charging the envelope here would over-count, and
  // over-counting fires compaction early, which is a cost, not a safe default.
  if (isRawPrompt) {
    let raw = resolvePromptContent(params);
    if (typeof raw === 'string' && raw.trim() !== '')
      totalChars += raw.length;
    return Math.max(0, Math.ceil(totalChars / 4));
  }

  // Brief A is included only when buildModelMessages' identical check would
  // include it. shouldSendStartBrief is a read; it does not set the marker.
  let startBriefText = '';
  if (shouldSendStartBrief(params).send === true) {
    let startBrief = buildStartBrief(params);
    if (typeof startBrief?.text === 'string' && startBrief.text.trim() !== '')
      startBriefText = startBrief.text;
  }

  let messageBrief = buildMessageBrief({
    ...params,
    messageText: resolvePromptContent(params),
    startBriefText,
  });
  let briefContent = typeof messageBrief?.text === 'string' ? messageBrief.text : '';
  // Same fallback buildModelMessages applies: providers fall back to the raw
  // prompt when no brief text can be produced.
  if (briefContent.trim() === '')
    briefContent = String(resolvePromptContent(params) ?? '');
  totalChars += briefContent.length;

  // Tool schemas ride in the same request, so they belong to the same count.
  // Kept OUTSIDE the chars accumulation on purpose: schemas are serialized JSON
  // measured in tokens by `estimateTokens`, not prompt text measured in chars,
  // and folding them in as chars would re-price them by a different rule than
  // the one exposure used to select them.
  let schemaTokens = normalizeNonNegativeTokenCount(params.toolSchemaTokens);
  return Math.max(0, Math.ceil(totalChars / 4)) + schemaTokens;
}

// A caller may pass anything; a bad value must not silently shrink or inflate
// the trigger. Non-numeric and negative costs are ignored rather than coerced.
function normalizeNonNegativeTokenCount(value) {
  if (value == null || value === '')
    return 0;

  let number = Number(value);
  if (!Number.isFinite(number) || number < 0)
    return 0;

  return Math.trunc(number);
}
