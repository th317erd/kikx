'use strict';

import {
  COMPACTION_FRAME_KIND,
  COMPACTION_FRAME_TYPE,
} from './agent-compaction-template.mjs';
import {
  isCompactionVisibleFrame,
  isModelContextVisibleFrame,
} from '../../shared/frame-type-policies.mjs';

const DEFAULT_CHARS_PER_TOKEN = 4;
const DEFAULT_CONTEXT_WINDOW_TOKENS = 128000;
const DEFAULT_PROMPT_RESERVE_TOKENS = 8000;
// 0.3, not 0.7: context-rot research (Chroma's 18-model study, RULER, and
// Paulsen's 66K-row effective-window analysis) shows recall degrades well before
// a window is full, and that 25-30% fill is a sensible compaction starting point
// even for frontier 1M-token models, where degradation is still measurable at
// 1M (Claude scored 78.3% on MRCR v2, not perfect recall). The old 0.7 let a
// session reach the region where degradation is already measured.
// See docs/reference/configuration.md.
const DEFAULT_COMPACTION_TRIGGER_RATIO = 0.3;
const DEFAULT_HARD_LIMIT_RATIO = 1;

export class FrameContextBuilder {
  constructor(options = {}) {
    this.contextWindowTokens = normalizePositiveInteger(options.contextWindowTokens, DEFAULT_CONTEXT_WINDOW_TOKENS);
    // Fixed overhead that must still fit after the history: system prompt, start
    // brief, tool-schema headroom and the output reserve. Historically this was
    // `promptReserveTokens`; it keeps that value for compatibility.
    this.promptReserveTokens = normalizeNonNegativeInteger(options.promptReserveTokens, DEFAULT_PROMPT_RESERVE_TOKENS);
    this.baseReserveTokens = normalizeNonNegativeInteger(options.baseReserveTokens, this.promptReserveTokens);
    this.compactionTriggerRatio = normalizeRatio(options.compactionTriggerRatio, DEFAULT_COMPACTION_TRIGGER_RATIO);
    this.hardLimitRatio = normalizeRatio(options.hardLimitRatio, DEFAULT_HARD_LIMIT_RATIO);
    this.estimateTokens = typeof options.estimateTokens === 'function'
      ? options.estimateTokens
      : estimateTokens;
  }

  build(frames, options = {}) {
    let allFrames = normalizeFrameArray(frames);
    let activeFrameID = normalizeOptionalString(options.activeFrameID);
    // R1: the trigger follows the SMALLEST bot in the session. Callers pass
    // `agentContextWindowTokens`; otherwise the legacy global window is used.
    let contextWindowTokens = normalizePositiveInteger(
      options.agentContextWindowTokens,
      normalizePositiveInteger(options.contextWindowTokens, this.contextWindowTokens),
    );
    // The compactor budget sizes the request; the trigger reserve is the fixed
    // overhead the consuming request must still fit.
    let baseReserveTokens = normalizeNonNegativeInteger(
      options.baseReserveTokens,
      normalizeNonNegativeInteger(options.promptReserveTokens, this.baseReserveTokens),
    );
    let triggerRatio = normalizeRatio(options.compactionTriggerRatio, this.compactionTriggerRatio);
    let hardLimitRatio = normalizeRatio(options.hardLimitRatio, this.hardLimitRatio);
    // R2: count EVERYTHING that must fit, not just history. `usageOverheadTokens`
    // is the caller's estimate of system + start brief + current message + tools.
    let usageOverheadTokens = normalizeNonNegativeInteger(options.usageOverheadTokens, 0);
    // Count each fixed cost ONCE (owner ruling 2026-12-05, option 1: "fix the
    // double-charge"). The reserve and the measured overhead cover the SAME
    // material -- the reserve's own comment names the system prompt and the start
    // brief, which `estimateRequestOverheadTokens` also counts -- so subtracting
    // the whole reserve from the window and adding the overhead to the numerator
    // charged those tokens twice. The reserve stays as a FLOOR on total fixed
    // cost: a measured overhead consumes it, and only the unmeasured remainder is
    // withheld from the window (the output room, and tool schemas while they are
    // still uncounted). With no overhead supplied, the full reserve applies as
    // before, so no caller loses its safety margin.
    let reserveRemainderTokens = Math.max(0, baseReserveTokens - usageOverheadTokens);
    let hardLimit = Math.max(1, contextWindowTokens - reserveRemainderTokens);
    let latestCompaction = findLatestBoundaryCompaction(allFrames);
    let contextFrames = buildContextFramesAfterCompaction(allFrames, latestCompaction);
    let contextTokens = this.countFrameTokens(contextFrames) + usageOverheadTokens;
    // R5: the trigger uses the SMALLEST window (this build call). For the per-bot
    // hold decision the service checks each bot against ITS OWN window; here we
    // also expose whether this bot's projected context exceeds its own hard limit.
    let activeIndex = activeFrameID
      ? allFrames.findIndex((frame) => frame.id === activeFrameID)
      : allFrames.length;
    let compactionWindow = selectCompactionWindow({
      frames: allFrames,
      latestCompaction,
      activeIndex,
      tokenBudget: normalizePositiveInteger(options.compactionContextBudgetTokens, hardLimit),
      estimateTokens: this.estimateTokens,
    });

    return {
      frames: contextFrames,
      allFrames,
      latestCompaction,
      contextTokens,
      availableTokens: hardLimit,
      hardLimit,
      usageOverheadTokens,
      baseReserveTokens,
      reserveRemainderTokens,
      usageRatio: contextTokens / hardLimit,
      // True when THIS bot's projected context exceeds its OWN window: the
      // condition under which a bot must wait for an in-flight compaction (R5).
      exceedsOwnWindow: contextTokens >= hardLimit,
      shouldCompact: contextTokens >= Math.floor(hardLimit * triggerRatio) && compactionWindow.frames.length > 0 && compactionWindow.hasNewContent,
      shouldWaitForCompaction: contextTokens >= Math.floor(hardLimit * hardLimitRatio) && compactionWindow.frames.length > 0,
      compactionWindow,
    };
  }

  // Project the durable context after the newest boundary compaction. Used by
  // session merging, which needs the same memory a normal agent turn would see.
  context(frames) {
    let allFrames = normalizeFrameArray(frames);
    let latestCompaction = findLatestBoundaryCompaction(allFrames);
    return {
      frames: buildContextFramesAfterCompaction(allFrames, latestCompaction),
      latestCompaction,
    };
  }

  countFrameTokens(frames) {
    let total = 0;
    for (let frame of normalizeFrameArray(frames))
      total += this.estimateTokens(serializeFrameForContext(frame));

    return total;
  }

  // Trim the oldest context entries until the request fits. This is the
  // hard-limit escape hatch: never wait for compaction to finish. Preserve the
  // current trigger and the latest compaction summary when possible so the
  // active turn still has its instruction and whatever memory already exists.
  trimToFit(frames, tokenBudget, options = {}) {
    let list = normalizeFrameArray(frames);
    let budget = normalizePositiveInteger(tokenBudget, 1);
    let preserve = new Set(Array.isArray(options.preserveFrameIDs)
      ? options.preserveFrameIDs.filter((id) => typeof id === 'string' && id)
      : []);
    let estimate = typeof options.estimateTokens === 'function' ? options.estimateTokens : this.estimateTokens;
    let overheadTokens = normalizeNonNegativeInteger(options.usageOverheadTokens, 0);
    let tokens = overheadTokens;
    for (let frame of list)
      tokens += estimate(serializeFrameForContext(frame));

    let trimmed = 0;
    while (tokens > budget) {
      let index = list.findIndex((frame) => !preserve.has(frame.id));
      if (index < 0)
        break;

      let [ removed ] = list.splice(index, 1);
      tokens -= estimate(serializeFrameForContext(removed));
      trimmed++;
    }

    return {
      frames: list,
      contextTokens: tokens,
      trimmedFrames: trimmed,
    };
  }
}

export function estimateTokens(value) {
  let text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return Math.max(1, Math.ceil(text.length / DEFAULT_CHARS_PER_TOKEN));
}

export function serializeFrameForContext(frame) {
  if (!frame)
    return '';

  let header = [
    `type=${frame.type || ''}`,
    `id=${frame.id || ''}`,
    `authorType=${frame.authorType || ''}`,
    `authorID=${frame.authorID || ''}`,
    `authorDisplayName=${frame.authorDisplayName || ''}`,
    `createdAt=${frame.createdAt || frame.timestamp || ''}`,
  ].filter(Boolean).join(' ');

  if (frame.type === COMPACTION_FRAME_TYPE || frame.content?.kind === COMPACTION_FRAME_KIND) {
    let summary = frame.content?.summary || frame.content?.text || '';
    return `[${header}]\nCompacted context memory:\n${summary}`;
  }

  return `[${header}]\n${extractFrameText(frame)}`;
}

export function serializeFramesForCompaction(frames) {
  return normalizeFrameArray(frames)
    .map((frame) => serializeFrameForContext(frame))
    .filter((text) => text.trim() !== '')
    .join('\n\n---\n\n');
}

export function isCompactionFrame(frame) {
  return frame?.type === COMPACTION_FRAME_TYPE || frame?.content?.kind === COMPACTION_FRAME_KIND;
}

function buildContextFramesAfterCompaction(frames, latestCompaction) {
  if (latestCompaction) {
    let boundaryOrder = compactionBoundaryOrder(latestCompaction);
    return [
      latestCompaction,
      ...frames
        .filter((frame) => frame?.id !== latestCompaction.id)
        .filter((frame) => frame?.deleted !== true)
        .filter((frame) => !isCompactionFrame(frame))
        .filter((frame) => isModelContextVisibleFrame(frame))
        .filter((frame) => Number(frame.order || 0) > boundaryOrder),
    ];
  }

  return frames
    .filter((frame) => frame?.deleted !== true)
    .filter((frame) => isModelContextVisibleFrame(frame) || isCompactionFrame(frame));
}

function selectCompactionWindow({ frames, latestCompaction, activeIndex, tokenBudget, estimateTokens: tokenEstimator }) {
  let candidates;
  let activeFrame = activeIndex >= 0 ? frames[activeIndex] : null;
  let activeOrder = activeFrame ? Number(activeFrame.order || 0) : Number.POSITIVE_INFINITY;
  if (latestCompaction) {
    let boundaryOrder = compactionBoundaryOrder(latestCompaction);
    candidates = [
      latestCompaction,
      ...frames
        .filter((frame) => frame?.id !== latestCompaction.id)
        .filter((frame) => !isCompactionFrame(frame))
        .filter((frame) => Number(frame.order || 0) > boundaryOrder)
        .filter((frame) => Number(frame.order || 0) < activeOrder),
    ];
  } else {
    let endExclusive = activeIndex >= 0 ? activeIndex : frames.length;
    candidates = frames.slice(0, endExclusive);
  }
  let selected = [];
  let tokens = 0;

  for (let frame of candidates) {
    if (!isCompactableFrame(frame))
      continue;

    let frameTokens = tokenEstimator(serializeFrameForContext(frame));
    if (selected.length > 0 && tokens + frameTokens > tokenBudget)
      break;

    selected.push(frame);
    tokens += frameTokens;
  }

  let startFrame = selected[0] || null;
  let boundaryFrame = selected[selected.length - 1] || null;
  // A window whose only member is the summary it would replace is not work. The
  // summary STAYS a candidate (the summariser needs it for continuity - dropping
  // it would lose prior memory), but re-summarising it re-sends identical input
  // for a result that cannot shrink, so a session with nothing new after its
  // boundary would re-trigger on every turn and never converge.
  let hasNewContent = selected.some((frame) => frame.id !== latestCompaction?.id && !isCompactionFrame(frame));
  return {
    frames: selected,
    tokens,
    hasNewContent,
    startFrameID: startFrame?.id || null,
    boundaryFrameID: boundaryFrame?.id || null,
    boundaryOrder: boundaryFrame?.order ?? null,
    contextText: serializeFramesForCompaction(selected),
  };
}

function isCompactableFrame(frame) {
  if (!frame?.id || !frame.type || frame.deleted === true)
    return false;

  if (frame.phantom === true)
    return false;

  return isCompactionVisibleFrame(frame) || isCompactionFrame(frame);
}

// The latest boundary the projection must start from. P7 (ruling Q1): a
// `complete` compaction AND a `failed`/`trimmed` boundary both advance the
// start-point — a trimmed boundary is a degraded compaction, not a deletion, so
// the bot resumes with a trimmed context instead of re-sending the old one. Only
// an in-flight `started`/`running` frame is skipped. Frames before the boundary
// remain in storage and can be re-compacted later.
function findLatestBoundaryCompaction(frames) {
  let compactFrames = normalizeFrameArray(frames)
    .filter((frame) => isCompactionFrame(frame))
    .filter((frame) => frame.content?.status !== 'started' && frame.content?.status !== 'running');

  compactFrames.sort((a, b) => {
    return compareNumber(compactionBoundaryOrder(a), compactionBoundaryOrder(b))
      || compareNumber(a.createdAt || a.timestamp || 0, b.createdAt || b.timestamp || 0)
      || String(a.id || '').localeCompare(String(b.id || ''));
  });

  return compactFrames.at(-1) || null;
}

function compactionBoundaryOrder(frame) {
  return frame?.compaction?.boundaryOrder ?? frame?.content?.boundaryOrder ?? frame?.order ?? 0;
}

function extractFrameText(frame) {
  let content = frame?.content;
  if (content == null)
    return '';

  if (typeof content === 'string')
    return content;

  // UserMessage replays the captured provider message text for KV-cache
  // stability. The estimator must count the same text, or a captured prompt
  // that is larger than the visible message is invisible to compaction.
  if (frame?.type === 'UserMessage'
    && typeof content.modelPrompt?.messageText === 'string'
    && content.modelPrompt.messageText.trim() !== '')
    return content.modelPrompt.messageText;

  if (typeof content.text === 'string')
    return content.text;

  if (typeof content.summary === 'string')
    return content.summary;

  if (typeof content.output === 'string')
    return content.output;

  try {
    return JSON.stringify(content);
  } catch (_error) {
    return '';
  }
}

function normalizeFrameArray(frames) {
  if (!Array.isArray(frames))
    return [];

  return frames.filter((frame) => frame?.id && frame.type).slice();
}

function normalizePositiveInteger(value, fallback) {
  if (value == null)
    return fallback;

  let number = Number(value);
  if (!Number.isFinite(number) || number < 1)
    return fallback;

  return Math.trunc(number);
}

function normalizeNonNegativeInteger(value, fallback) {
  if (value == null)
    return fallback;

  let number = Number(value);
  if (!Number.isFinite(number) || number < 0)
    return fallback;

  return Math.trunc(number);
}

function normalizeRatio(value, fallback) {
  if (value == null)
    return fallback;

  let number = Number(value);
  if (!Number.isFinite(number) || number <= 0)
    return fallback;

  return Math.min(number, 1);
}

function normalizeOptionalString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function compareNumber(a, b) {
  return (Number(a) || 0) - (Number(b) || 0);
}
