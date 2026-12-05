'use strict';

import { FrameTypeBase } from './frame-type-base.mjs';

// The end-turn report (filter-system §1): the Update message a scripted
// end-turn posts — agent prose that lands in the user's Inbox with the
// Acknowled/Respond card. Mirrors AgentProgress exactly: renderable, aligned
// as agent output, message = its text.
export class FrameTypeEndTurn extends FrameTypeBase {
  isRenderable() {
    return true;
  }

  getAlignment() {
    return 'agent';
  }

  toMessage() {
    let content = this._frameData.content || {};
    return content.text || '';
  }
}
