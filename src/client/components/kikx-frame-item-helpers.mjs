'use strict';

// Pure frame-item helpers: identity, content descriptors, header status, and
// search-highlight visibility. Kept separate so the custom-element controller
// stays under the hard source cap.

import {
  isLegacyCoordinationWakeFrame,
} from '../../shared/coordination-visibility.mjs';
import {
  isSystemHandoffFrame,
} from '../../shared/frame-type-policies.mjs';
import { elements } from '../lib/aeor-ui.mjs';
import { setIcon } from '../lib/icons.mjs';
import { resolveFrameComponentDescriptor } from './frame-component-registry.mjs';
import { sessionReferenceFromFrame } from './kikx-sub-session-frame.mjs';
import { compactFrameHeader } from './tool-frame-summary.mjs';
import { mapEmotionForMood } from '../../shared/emotion-states.mjs';

const { div, span } = elements;

export const MINIMIZED_EXCEPTIONS = new Set([
  'read-file',
  'write-file',
  'web-search',
  'web-fetch',
]);

export function isToolFrame(frame) {
  if (!frame?.type)
    return false;
  return frame.type === 'ToolCall'
    || frame.type === 'ToolResult'
    || /ToolFrame$/.test(frame.type);
}

// Browsers expose element.tagName in UPPERCASE and element.localName in
// lowercase, while descriptors/specs use lowercase names. Normalize once so
// the reuse checks cannot drift apart.
export function normalizeTagName(name) {
  return String(name ?? '').toLowerCase();
}

export function hasTagName(element, expected) {
  if (!element)
    return false;
  return normalizeTagName(element.localName || element.tagName) === normalizeTagName(expected);
}

export function visibleSearchHighlightCount(root) {
  let count = 0;
  for (let mark of root?.querySelectorAll?.('mark.kikx-search-highlight') || []) {
    // A summary is visible even when its parent <details> is closed. Any other
    // mark inside a closed disclosure is hidden and must not suppress the
    // "Match inside" explanation.
    if (!mark.closest?.('summary') && mark.closest?.('details:not([open])'))
      continue;
    count++;
  }
  return count;
}

// The runtime replaces frame objects on every event, so object identity is not
// a stable key. Type + id identifies the logical frame and decides whether the
// item may be reconciled in place.
export function frameKey(frame) {
  if (!frame)
    return null;
  return `${frame.type ?? ''}\u0000${frame.id ?? ''}`;
}

export function streamText(frame) {
  return frame.content?.text || frame.content?.delta || '';
}

export function thinkingText(frame) {
  return frame.content?.text || '';
}

export function plainText(frame) {
  return frame.content?.text || frame.contentText || '';
}

export function markdownText(frame) {
  return frame.content?.text || frame.contentText || '';
}

export function typingAgentName(frame) {
  return frame.content?.agentName || frame.authorDisplayName || frame.authorID || 'Agent';
}

export function typingThinkingText(frame) {
  return frame.content?.thinkingText || frame.content?.text || '';
}

// Describes the content subtree so reconciliation can tell when it may be
// reused (same kind + tag) versus replaced.
// Session portals are RESERVED for session frames and tool results that
// discovered a child session (owner ruling, 2026-11-06, honoring the
// existing tool-card contract the sub-session specs pin). What they must
// NEVER do is hijack a MESSAGE frame: question wake answers carry "this
// session" provenance, and that reference used to replace their content
// with a live portal — hiding the Q+A and mirroring the current session
// inside itself, with clicks stacking Session 1 > Session 1 forever.
export function isSessionPortalFrame(frame) {
  let type = typeof frame?.type === 'string' ? frame.type : '';
  if (type === 'Session' || type === 'SubSession')
    return true;
  // Tool frames keep their embedded child-session cards — that is the
  // feature's original home, not the defect.
  return typeof isToolFrame === 'function' ? isToolFrame(frame) : false;
}

export function frameContentDescriptor(frame, appState) {
  if (sessionReferenceFromFrame(frame) && isSessionPortalFrame(frame))
    return { kind: 'sub-session', tagName: 'kikx-sub-session-frame' };

  let descriptor = resolveFrameComponentDescriptor(frame, appState);
  if (descriptor?.tagName)
    return { kind: 'custom', tagName: descriptor.tagName };

  if (frame.type === 'AgentMessageDelta')
    return { kind: 'stream', tagName: null };

  if (frame.type === 'AgentThinking')
    return { kind: 'thinking', tagName: null };

  // System handoffs have their own first-class frame type/card; legacy hidden
  // UserMessage wakes stay readable through the narrow compatibility path.
  if (isSystemHandoffFrame(frame) || isLegacyCoordinationWakeFrame(frame))
    return { kind: 'coordination', tagName: 'kikx-coordination-frame' };

  if (frame.type === 'UserMessage')
    return { kind: 'user-message', tagName: 'kikx-user-message-frame' };

  // The Update card (filter-system §1): big updates — progress and end-turn
  // calls — render as the collapsed/expandable message with the single
  // Acknowled/Respond button. A streaming progress stays the raw stream (same
  // rule as AgentMessage). EndTurnToolFrame rides the same card the day its
  // emission lands.
  if (frame.type === 'AgentProgress' || frame.type === 'EndTurnToolFrame') {
    if (frame.content?.status === 'streaming')
      return { kind: 'stream', tagName: null };

    return { kind: 'custom', tagName: 'kikx-update-frame' };
  }

  if (frame.type === 'AgentMessage')
    return { kind: frame.content?.status === 'streaming' ? 'stream' : 'markdown', tagName: null };

  return { kind: 'text', tagName: null };
}

export function setTextIfChanged(node, next) {
  let value = next ?? '';
  if (node.textContent !== value)
    node.textContent = value;
}

export function frameDebugClass(frame) {
  return frame?.type ? `kikx-frame--${frame.type}` : '';
}

// A plugin that registers a frame component may also declare how its frame type
// should be labelled in the header: `{ label, icon }` on the descriptor that
// registerFrameComponent() accepted. normalizeComponentDescriptor() spreads the
// input, so those fields survive registration -- but nothing read them for
// frames, even though the same fields are honoured for sidebar, settings-panel
// and topbar surfaces. A transport plugin could therefore ship a working
// renderer and still have its collapsed frame call itself by its raw type name
// ("DiscordFrame") in a chip with no author and no body.
function declaredFrameHeaderStatus(frame, state) {
  let type = frame?.type;
  if (typeof type !== 'string' || type === '')
    return null;

  let descriptor = state?.clientFrameComponentsByType?.[type];
  if (!descriptor)
    return null;

  let label = typeof descriptor.label === 'string' ? descriptor.label.trim() : '';
  if (label === '')
    return null;

  // Only the icon is allowed to be decorative. A missing label means the plugin
  // did not declare one, and a guess would be worse than the type name.
  let icon = typeof descriptor.icon === 'string' && descriptor.icon.trim() !== ''
    ? descriptor.icon.trim()
    : 'diamond';

  return { label, icon };
}

export function frameHeaderStatus(frame, compact, state = {}) {
  // Built-ins first, in BOTH modes: a plugin must not be able to relabel the
  // owner's own turn or an agent's reply, because the mood word there is
  // different information. This check has to run before the descriptor lookup in
  // the compact path too -- hoisting the lookup above it was a real regression,
  // caught by the negative-control spec rather than reasoned about.
  let isMessage = frame?.type === 'AgentMessage'
    || frame?.type === 'AgentMessageDelta'
    || frame?.type === 'AgentProgress'
    || frame?.type === 'EndTurnToolFrame'
    || frame?.type === 'UserMessage';

  if (compact) {
    // Compact mode has deliberately more specific wording for tool frames (a
    // shell command's focus word, todo verbs, file names). A descriptor may only
    // step in where that path would otherwise fall back to a raw type name --
    // which is the exact failure the descriptor path exists to prevent, and it
    // used to apply to compact mode as well.
    if (isMessage || isToolFrame(frame))
      return compactFrameHeader(frame);
    return declaredFrameHeaderStatus(frame, state) ?? compactFrameHeader(frame);
  }

  // Owner correction (annotated screenshot, 2026-12-09): this caption reads
  // "Question" — it IS a question, not a user message.
  if (frame?.type === 'Question')
    return { label: 'Question', icon: 'question' };

  if (!isMessage)
    return declaredFrameHeaderStatus(frame, state);

  let moodWord = typeof frame?.content?.moodWord === 'string' ? frame.content.moodWord.trim() : '';
  return { label: moodWord || 'Message', icon: 'chat' };
}

// The emotion registry id this frame resolves to — the seam the animated
// status character renders from (replaces the shaking brain).
//
// Turn end is detected first: a completed turn's report (AgentMessage with
// turnReport, or an EndTurnToolFrame) pins 'sleeping' regardless of any mood
// the report itself carried, because a summary can inherit the last update's
// {mood,moodWord} and must not keep the character awake. A later progress
// frame then re-maps normally, so the character flips back on the next turn.
// Progress/continue-turn frames are the swap trigger; anything without a
// usable emotion falls back to the centered default, 'thinking'.
export function frameEmotionStateID(frame) {
  if (frame?.type === 'EndTurnToolFrame'
    || (frame?.type === 'AgentMessage' && frame?.content?.turnReport === true))
    return mapEmotionForMood({ phase: 'end' });

  if (frame?.type !== 'AgentProgress' && frame?.type !== 'AgentMessage')
    return mapEmotionForMood({});

  return mapEmotionForMood({
    mood: frame?.content?.mood,
    moodWord: typeof frame?.content?.moodWord === 'string' ? frame.content.moodWord : undefined,
  });
}

export function renderHeaderStatusLabel(label, data = {}) {
  let next = data.label || '';
  let hasCode = typeof label.querySelector === 'function' && Boolean(label.querySelector('code'));

  if (data.code === true) {
    let existing = typeof label.querySelector === 'function' ? label.querySelector('code') : null;
    if (existing && existing.textContent === next)
      return;
    label.textContent = '';
    let code = document.createElement('code');
    code.textContent = next;
    label.appendChild(code);
    return;
  }

  // Busy agents emit frame.updated for the same header label many times a
  // second. Clearing/reassigning it every time is a needless DOM mutation.
  if (label.textContent !== next || hasCode)
    label.textContent = next;
}

export function buildHeaderStatus(frame, compact, state = {}) {
  let data = frameHeaderStatus(frame, compact, state);
  if (!data)
    return null;

  let label = span.class('kikx-frame__meta-status-label').build(document);
  renderHeaderStatusLabel(label, data);
  let icon = span.class('kikx-frame__compact-icon').build(document);
  icon.setAttribute('aria-hidden', 'true');
  setIcon(icon, data.icon, { ownerDocument: document });

  return div.class('kikx-frame__meta-status')(label, icon).build(document);
}
