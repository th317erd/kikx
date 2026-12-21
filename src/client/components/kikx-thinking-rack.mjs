'use strict';

import './kikx-thinking-panel.mjs';
import { characterAgents, emotionStateForAgent } from '../state/emotion-history.mjs';

// Bottom-left rack of per-agent thinking icons, laid out horizontally. Pinned in
// the "participant space" (lower left): the operator lives on the right, so other
// participants' activity reads naturally from the left edge.
export class KikxThinkingRack extends HTMLElement {
  constructor() {
    super();
    this._panels = new Map();
    this._app = null;
  }

  get thinkingIDs() {
    return [ ...this._panels.keys() ];
  }

  // The STOP inside a panel must reach the app's existing cancel path, and the
  // rack is the only thing that knows the app. `configure` keeps that wiring in
  // one place, mirroring how `kikx-composer-history` is configured by the same
  // shell builder. Panels created before a reconfigure are updated too, so the
  // order of `configure` and `update` does not matter.
  configure({ app = null } = {}) {
    if (app)
      this._app = app;
    for (let panel of this._panels.values())
      panel.configure?.({ app: this._app });
    return this;
  }

  // `agents` is an ordered list of { id, agentID, name, text }.
  //
  // The list is merged with the agents whose PERSISTED frames describe an
  // emotion, because the live thinking buffer empties at end of turn while the
  // character must stay on screen (owner contract: it persists between turns,
  // and sleeps at turn end). An agent present only through its frames keeps its
  // character; an agent that is thinking right now keeps its live text.
  //
  // `frames` is the selected session's frame list. It is optional so every
  // existing caller keeps working — without it the rack renders exactly the
  // live list it always did.
  update(agents = [], frames = null) {
    let live = Array.isArray(agents) ? agents : [];
    let sessionID = this._app?._state?.selectedSessionID || '';
    let frameList = Array.isArray(frames)
      ? frames
      : (sessionID ? this._app?._state?.framesBySessionID?.[sessionID] : null);
    let list = Array.isArray(frameList)
      ? characterAgents(live, frameList, sessionID)
      : live;
    let seen = new Set();

    for (let agent of list) {
      if (!agent?.id)
        continue;

      seen.add(agent.id);
      let panel = this._panels.get(agent.id);
      if (!panel) {
        panel = document.createElement('kikx-thinking-panel');
        panel.dataset.thinkingId = agent.id;
        panel.configure?.({ app: this._app });
        this._panels.set(agent.id, panel);
      }

      // Only insert a new/disconnected panel. Re-appending an existing panel on
      // every thinking packet moves the node and restarts its CSS animation in
      // Firefox, which makes the brain twitch instead of animate.
      if (panel.parentNode !== this)
        this.appendChild(panel);
      // Identity travels with the entry. Without `agentID` the panel knows what
      // an agent is thinking but not WHICH agent it is, so the STOP inside its
      // window would have nothing to target -- and a targeted cancel is the only
      // way to stop one mind without stopping the team.
      //
      // The producer already supplies the field (thinking-state.mjs
      // `thinkingAgents` returns { id, agentID, sessionID, name, text }); it was
      // being dropped here at the last hop.
      panel.setEntry({
        id: agent.id,
        agentID: agent.agentID,
        sessionID: agent.sessionID,
        name: agent.name,
        text: agent.text,
      });
      // The character's mood comes from the agent's committed frames, not from
      // the live buffer: that is what lets it keep showing the last mood after
      // a turn ends (and sleep) instead of resetting to the default face.
      panel.setEmotionStateID?.(emotionStateForAgent(
        Array.isArray(frameList) ? frameList : [],
        agent.agentID || agent.id,
      ));
    }

    for (let [ id, panel ] of [ ...this._panels ]) {
      if (!seen.has(id)) {
        panel.remove();
        this._panels.delete(id);
      }
    }

    this.hidden = list.length === 0;
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('kikx-thinking-rack'))
  customElements.define('kikx-thinking-rack', KikxThinkingRack);
