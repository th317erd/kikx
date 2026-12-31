'use strict';

import { FrameTypeBase } from './frame-type-base.mjs';

// Base for system-authored frames. Subclasses own their projection policy
// (thread/preview/model/compaction visibility, routing target, presentation).
export class FrameTypeSystem extends FrameTypeBase {
  get presentationKind() {
    return 'system';
  }

  isThreadVisible() {
    return !this.deleted && this.phantom !== true && this.agentOnly !== true;
  }

  isPreviewVisible() {
    return this.isThreadVisible();
  }

  isModelContextVisible() {
    return false;
  }

  isCompactionVisible() {
    return false;
  }

  getRoutingTarget() {
    return null;
  }
}
