'use strict';

import './kikx-thinking-panel.mjs';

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
  update(agents = []) {
    let list = Array.isArray(agents) ? agents : [];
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
