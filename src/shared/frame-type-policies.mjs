'use strict';

// Projection/routing policy declared by shared frame-type identity. Core
// FrameType classes expose these same values through methods, and every shared
// gate (server window/preview, client thread, compaction) asks this table instead
// of overloading the persisted `hidden` boolean.

export const SYSTEM_HANDOFF_FRAME_TYPE = 'SystemHandoff';
export const SYSTEM_HANDOFF_PRESENTATION_KIND = 'system-handoff';

const POLICIES = Object.freeze({
  [SYSTEM_HANDOFF_FRAME_TYPE]: Object.freeze({
    threadVisible: true,
    previewVisible: true,
    modelContextVisible: false,
    compactionVisible: false,
    routingTarget: 'explicit-target',
    presentationKind: SYSTEM_HANDOFF_PRESENTATION_KIND,
    filterCategory: 'user',
  }),
});

export function frameTypePolicy(frameOrType) {
  let type = typeof frameOrType === 'string' ? frameOrType : frameOrType?.type;
  return type ? POLICIES[type] || null : null;
}

export function isSystemHandoffFrame(frame) {
  return frame?.type === SYSTEM_HANDOFF_FRAME_TYPE;
}

export function isCompactionVisibleFrame(frame) {
  if (!frame || frame.deleted === true || frame.phantom === true)
    return false;

  let policy = frameTypePolicy(frame);
  if (policy)
    return policy.compactionVisible === true;

  return frame.hidden !== true;
}

export function isModelContextVisibleFrame(frame) {
  if (!frame || frame.deleted === true || frame.phantom === true)
    return false;

  let policy = frameTypePolicy(frame);
  if (policy)
    return policy.modelContextVisible === true;

  return frame.hidden !== true;
}
