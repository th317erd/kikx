'use strict';

import { applyEmotionSprite } from '../lib/emotion-sprite.mjs';
import { thinkingLines } from '../state/thinking-state.mjs';
import { DEFAULT_EMOTION_ID } from '../../shared/emotion-states.mjs';

const MAX_RENDERED_LINES = 200;
// Distance between the brain icon and the popup, and the smallest gap kept
// between the popup and the viewport edge.
const TIP_GAP = 8;
const VIEWPORT_MARGIN = 8;
// How long the window survives after the pointer leaves the brain.
//
// Without this, the STOP inside the window is unpressable: the pointer has to
// cross the gap between the icon and the popup to reach it, and crossing that
// gap fires `mouseleave` on the brain, which hid the window before the pointer
// arrived. The grace is short enough to still read as "the window belongs to
// the brain" and long enough to cross ~8px of gap.
const HOVER_GRACE_MS = 260;

// One agent's live "thinking" affordance: a brain icon that giggles while the
// agent thinks. Hovering it reveals the live thinking text in a tooltip that
// opens UPWARD from the icon (newest line pinned to the bottom; older lines fade
// out the top). The tooltip is attached to document.body and positioned
// `fixed`, so no ancestor's overflow or transform can clip it.
//
// Vision property 6: "the STOP control moves onto each brain ... inside it sits
// the one deliberately loud control in the interface: a big red hexagonal STOP.
// Pressing it stops *that* agent and no one else."
const TEMPLATE_HTML = `
  <button type="button" class="kikx-thinking-brain" aria-label="Agent is thinking"></button>
`;

const TIP_HTML = `
  <header class="kikx-thinking-tip__head">
    <span class="kikx-thinking-tip__name"></span><span class="kikx-thinking-tip__dots"><span>.</span><span>.</span><span>.</span></span>
  </header>
  <div class="kikx-thinking-tip__window">
    <div class="kikx-thinking-tip__lines"></div>
  </div>
  <div class="kikx-thinking-tip__rail"><button type="button" class="kikx-thinking-tip__stop" aria-label="Stop this agent">STOP</button></div>
`;

function sameLines(previous = [], next = []) {
  if (previous.length !== next.length)
    return false;
  return previous.every((line, index) => line === next[index]);
}

export class KikxThinkingPanel extends HTMLElement {
  constructor() {
    super();
    this._entry = null;
    this._lines = [];
    this._tip = null;
    this._hoverTimer = null;
    this._stopHandler = null;
    this._ownerApp = null;
    this._stopping = false;
    this._emotionStateID = DEFAULT_EMOTION_ID;
    this._onPointerShow = () => this._positionTip();
    this._onPointerLeave = () => this._scheduleHide();
    this._onTipEnter = () => this._cancelScheduledHide();
    this._onTipLeave = () => this._scheduleHide();
  }

  // The panel cannot reach the app by itself: it is created by the rack, which
  // is created by the shell builder. `configure` is the same seam
  // `kikx-composer-history` uses (`composerHistory.configure({ app, sessionID })`)
  // so the STOP calls the app's existing cancel path rather than inventing a
  // second client-side cancellation.
  configure({ app = null, onStop = null } = {}) {
    if (app)
      this._ownerApp = app;
    if (typeof onStop === 'function')
      this._stopHandler = onStop;
    return this;
  }

  connectedCallback() {
    if (!this._initialized) {
      this._initialized = true;
      this.innerHTML = TEMPLATE_HTML;
      this._brainElement = this.querySelector('.kikx-thinking-brain');
      // The character REPLACES the shaking brain SVG (owner contract): the
      // affordance element and all its hover/STOP wiring stay exactly as they
      // were, only the artwork inside it changes. Keeping the affordance is
      // deliberate — the STOP lives in the window this element opens, and
      // every selector that finds it keys off `.kikx-thinking-brain`.
      this._brainArt = document.createElement('span');
      this._brainArt.className = 'kikx-thinking-brain__sprite';
      this._brainElement.appendChild(this._brainArt);
      this.setEmotionStateID(this._emotionStateID);
      this._brainElement.addEventListener('mouseenter', this._onPointerShow);
      this._brainElement.addEventListener('mousemove', this._onPointerShow);
      this._brainElement.addEventListener('mouseleave', this._onPointerLeave);
      this._brainElement.addEventListener('blur', this._onPointerLeave);
    }

    if (this._entry)
      this._applyEntry();
  }

  disconnectedCallback() {
    this._cancelScheduledHide();
    this._tip?.remove();
    this._tip = null;
    this._tipName = null;
    this._tipLines = null;
    this._tipWindow = null;
    this._tipRail = null;
    this._tipStop = null;
  }

  // `agentID` is the identity of the mind this brain belongs to. It is what a
  // STOP in this window targets: without it the panel can show what an agent is
  // thinking but cannot name which agent to stop, and an untargeted cancel
  // stops the whole team.
  get agentID() {
    return this._entry?.agentID || '';
  }

  setEntry(entry = {}) {
    let next = entry || {};
    let name = next.name || 'Agent';
    let text = next.text || '';
    let agentID = next.agentID || '';
    if (this._entry && this._entryName === name && this._entryText === text && this._entryAgentID === agentID)
      return;

    this._entry = next;
    this._entryName = name;
    this._entryText = text;
    this._entryAgentID = agentID;
    if (this.isConnected)
      this._applyEntry();
  }

  _ensureTip() {
    if (this._tip)
      return this._tip;

    let tip = document.createElement('div');
    tip.className = 'kikx-thinking-tip';
    tip.hidden = true;
    tip.innerHTML = TIP_HTML;
    // The window itself stays transparent to the pointer so it cannot block the
    // thread underneath it; only the STOP (and, below, the panel's own gap) is
    // pressable. Entering either cancels the pending hide, which is what lets
    // the pointer reach the hexagon at all.
    tip.addEventListener('mouseenter', this._onTipEnter);
    tip.addEventListener('mouseleave', this._onTipLeave);
    document.body.appendChild(tip);
    this._tip = tip;
    this._tipName = tip.querySelector('.kikx-thinking-tip__name');
    this._tipLines = tip.querySelector('.kikx-thinking-tip__lines');
    this._tipWindow = tip.querySelector('.kikx-thinking-tip__window');
    this._tipRail = tip.querySelector('.kikx-thinking-tip__rail');
    this._tipStop = tip.querySelector('.kikx-thinking-tip__stop');
    if (this._tipStop) {
      this._tipStop.addEventListener('mouseenter', this._onTipEnter);
      this._tipStop.addEventListener('click', () => this._stopAgent());
    }
    return tip;
  }

  // The registry state id this character is showing. Rendering is idempotent:
  // the rack repaints the same mood on every thinking packet, and rewriting the
  // background on each one would restart the CSS transition.
  setEmotionStateID(stateID) {
    let next = typeof stateID === 'string' && stateID.trim() !== '' ? stateID : DEFAULT_EMOTION_ID;
    if (this._emotionStateID === next && this._brainArt?.dataset?.emotion)
      return this._emotionStateID;

    this._emotionStateID = next;
    if (this._brainArt)
      applyEmotionSprite(this._brainArt, next);
    // The CSS keys the "asleep" treatment off this attribute, and it also makes
    // the current mood inspectable from the DOM when someone reports a stuck
    // character.
    this.dataset.emotionState = next;
    this._brainElement?.setAttribute('aria-label', `Agent is ${next}`);
    return this._emotionStateID;
  }

  get emotionStateID() {
    return this._emotionStateID;
  }

  _applyEntry() {
    this._applyName(this._entry?.name || 'Agent');
    this._applyLines(thinkingLines(this._entry?.text || '', MAX_RENDERED_LINES));
    // The STOP targets a specific mind, so it has no meaning until an identity
    // has arrived. Hiding it here keeps an unidentified window from offering a
    // control that would have to fall back to a team-wide stop.
    this._applyStopAvailability();
  }

  _applyStopAvailability() {
    let stop = this._tipStop;
    if (!stop)
      return;
    // The rail is the STOP's own container. With no target to name, the control
    // is meaningless, so the whole rail collapses and the text takes the width;
    // an empty bordered column beside the text would read as a missing control.
    if (this._tipRail)
      this._tipRail.hidden = !this.agentID;

    if (this.agentID) {
      stop.hidden = false;
      stop.removeAttribute('aria-disabled');
      let label = this._entryName ? `Stop ${this._entryName}` : 'Stop this agent';
      stop.setAttribute('aria-label', label);
      stop.title = label;
    } else {
      stop.hidden = true;
      stop.setAttribute('aria-disabled', 'true');
      stop.removeAttribute('title');
    }
  }

  // Press the hexagon. Target the agent id, not the agent name: the server
  // resolves the reference through `findAgentByIDOrName`, and an id cannot be
  // ambiguous the way two agents sharing a display name can.
  async _stopAgent() {
    let agentID = this.agentID;
    if (!agentID || this._stopping)
      return null;

    let stopHandler = this._stopHandler || ((target) => this._ownerApp?._cancelAgents?.(target));
    if (typeof stopHandler !== 'function')
      return null;

    this._stopping = true;
    this._tipStop?.classList.add('is-busy');
    try {
      let result = await stopHandler(agentID);
      return result;
    } catch (error) {
      // "Never fail the primary action": the STOP itself was sent, and a
      // refusal (a 404 from an unresolved id, say) is reported where the person
      // already looks for status, not swallowed.
      let state = this._ownerApp?._state;
      if (state) {
        state.status = error?.message || 'Could not stop that agent';
        state.statusKind = 'error';
        this._ownerApp?._requestRender?.();
      }
      return null;
    } finally {
      this._stopping = false;
      this._tipStop?.classList.remove('is-busy');
      this._hideTip();
    }
  }

  _applyName(name) {
    let tip = this._ensureTip();
    if (this._tipName && this._tipName.textContent !== name)
      this._tipName.textContent = name;
    return tip;
  }

  _applyLines(next) {
    if (sameLines(this._lines, next))
      return;

    this._ensureTip();
    let container = this._tipLines;
    if (!container)
      return;

    let children = container.children;
    for (let index = 0; index < next.length; index++) {
      let line = children[index];
      if (!line) {
        line = document.createElement('div');
        line.className = 'kikx-thinking-tip__line';
        container.appendChild(line);
      }

      if (line.textContent !== next[index])
        line.textContent = next[index];
    }

    while (container.children.length > next.length)
      container.removeChild(container.lastElementChild);

    while (container.children.length > MAX_RENDERED_LINES)
      container.removeChild(container.firstElementChild);

    // The tooltip is a real scroll window now: keep the newest line visible at
    // the bottom instead of bottom-aligning a static block whose lower rows
    // appear frozen while wrapped text above reflows.
    this._scrollTipToBottom();
    this._lines = next;
  }

  // Place the popup relative to the BRAIN, and prefer UPWARD.
  //
  // Downward was the old preference and it is wrong here: the rack is pinned to
  // the lower edge of the viewport, immediately above the composer, so the one
  // direction with no room is the one it chose. A 96px-tall popup starting 16px
  // below the icon still fitted inside the viewport, so the old overflow
  // fallback never fired and the popup sat on the message input.
  //
  // The anchor is the icon rather than the pointer for two reasons: a
  // pointer-anchored popup lands beside the cursor and, once flipped, covers
  // the brain the operator is inspecting; and touch has no hover to follow, so
  // the placement has to exist before any pointer movement (the rack is a
  // long-press target on mobile).
  _positionTip() {
    this._cancelScheduledHide();
    let tip = this._ensureTip();
    tip.hidden = false;
    this._scrollTipToBottom();

    let brain = this._brainElement?.getBoundingClientRect?.();
    let rect = tip.getBoundingClientRect?.();
    // Nothing measurable to anchor to: leave the previous coordinates rather
    // than writing NaN into the inline style.
    if (!brain || !rect)
      return;

    let viewportWidth = window.innerWidth;
    let viewportHeight = window.innerHeight;

    let above = brain.top - TIP_GAP - rect.height;
    let below = brain.bottom + TIP_GAP;
    let top = above >= VIEWPORT_MARGIN ? above : below;

    // A viewport too short to fit the popup on either side: clamp it to the
    // top edge instead of letting it run off screen.
    if (top + rect.height > viewportHeight - VIEWPORT_MARGIN)
      top = Math.max(VIEWPORT_MARGIN, above);

    // Aligned to the icon's left edge, clamped so the wider popup still fits.
    let left = Math.min(
      Math.max(VIEWPORT_MARGIN, brain.left),
      Math.max(VIEWPORT_MARGIN, viewportWidth - rect.width - VIEWPORT_MARGIN),
    );

    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  }

  _scheduleHide() {
    this._cancelScheduledHide();
    this._hoverTimer = setTimeout(() => {
      this._hoverTimer = null;
      this._hideTip();
    }, HOVER_GRACE_MS);
  }

  _cancelScheduledHide() {
    if (this._hoverTimer) {
      clearTimeout(this._hoverTimer);
      this._hoverTimer = null;
    }
  }

  _hideTip() {
    this._cancelScheduledHide();
    if (this._tip)
      this._tip.hidden = true;
  }

  _scrollTipToBottom() {
    let windowElement = this._tipWindow;
    // Reading scrollHeight and writing scrollTop forces layout. The hidden tip
    // does not need to be pinned; _positionTip() pins it when it is shown.
    if (!windowElement || this._tip?.hidden)
      return;

    windowElement.scrollTop = windowElement.scrollHeight;
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('kikx-thinking-panel'))
  customElements.define('kikx-thinking-panel', KikxThinkingPanel);
