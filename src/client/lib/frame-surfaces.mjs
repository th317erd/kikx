'use strict';

// Surface descriptors (filter-system plan §6 / spec 9): ONE table declaring
// which facet rows and widen rows each surface offers — the generalization
// of the proven grid precedent (no session on screen = Hidden only, the
// popup's own comment already says so). The popup renders FROM this table
// (S3b wires the component); wire params and signatures consult it for
// applicability (§5.5: off-surface keys are neither sent nor signed, and
// the bag retains them).
//
// Selection: grid when no session is on screen; `filterSurface: 'inbox'`
// (set by the Inbox preset's Transition step, restored by its Undo) selects
// the Inbox descriptor while a session is open; otherwise session.

export const SURFACE_DESCRIPTORS = Object.freeze({
  session: Object.freeze({
    id: 'session',
    rows: Object.freeze([ 'user', 'agent', 'question', 'session', 'tools', 'commands', 'compaction', 'inbox' ]),
    // Eight facet rows per the key table (§4): the seven legacy categories
    // plus `inbox` — its FRAME_FILTER_ROWS row lands with the popup/DOM
    // slice (S3b); the descriptor declares the surface's truth regardless.
    widen: Object.freeze([ 'deleted' ]),
    source: 'path',
  }),
  inbox: Object.freeze({
    id: 'inbox',
    rows: Object.freeze([ 'question', 'inbox' ]),
    widen: Object.freeze([ 'read', 'subsessions' ]),
    defaultTypes: Object.freeze([ 'Question', 'end-turn', 'progress' ]),
    universeStatus: 'open',
    source: 'global',
  }),
  grid: Object.freeze({
    id: 'grid',
    rows: Object.freeze([]),
    widen: Object.freeze([ 'deleted' ]),
    source: 'sessions',
  }),
});

export function activeSurfaceDescriptor(state = {}) {
  if (!state.sessionID)
    return SURFACE_DESCRIPTORS.grid;
  if (state.filterSurface === 'inbox')
    return SURFACE_DESCRIPTORS.inbox;
  return SURFACE_DESCRIPTORS.session;
}
