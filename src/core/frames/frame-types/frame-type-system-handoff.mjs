'use strict';

import { FrameTypeSystem } from './frame-type-system.mjs';
import {
  SYSTEM_HANDOFF_FRAME_TYPE,
  frameTypePolicy,
} from '../../../shared/frame-type-policies.mjs';

const POLICY = frameTypePolicy(SYSTEM_HANDOFF_FRAME_TYPE);

export class FrameTypeSystemHandoff extends FrameTypeSystem {
  static routingTarget = POLICY.routingTarget;

  get presentationKind() {
    return POLICY.presentationKind;
  }

  // Trigger-only handoff: delivered to the targeted agent as the current turn's
  // prompt, never duplicated into history/compaction memory.
  toAgentMessage() {
    return null;
  }

  isRenderable() {
    return true;
  }

  isThreadVisible() {
    return POLICY.threadVisible && super.isThreadVisible();
  }

  isPreviewVisible() {
    return POLICY.previewVisible && super.isPreviewVisible();
  }

  isModelContextVisible() {
    return POLICY.modelContextVisible;
  }

  isCompactionVisible() {
    return POLICY.compactionVisible;
  }

  getRoutingTarget() {
    return typeof this.targetAgentID === 'string' && this.targetAgentID.trim() !== ''
      ? this.targetAgentID.trim()
      : null;
  }

  get targetAgentID() {
    return this._frameData.targetAgentID;
  }

  getAlignment() {
    return 'system';
  }

  getAuthorDisplayName(_context) {
    return this._frameData.authorDisplayName || 'System handoff';
  }

  toMessage() {
    return this.content?.text || '';
  }
}
