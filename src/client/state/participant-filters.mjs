'use strict';

import { stateHasFilters } from '../lib/frame-filters.mjs';
import {
  normalizeParticipantFilterState,
  participantFiltersForSession,
  setParticipantFilterState,
} from '../../shared/participant-frame-filters.mjs';

// Per-session participant visibility filters live on app state so the menu,
// mounted frame items and newly created items all read the same map. Reactive
// updates replace the by-session object (ReactiveState notifies top-level
// assignments only), and the thread is repainted IN PLACE — item.hidden flips
// rather than a shell/thread rebuild.

export function participantFiltersForAppState(appState, sessionID = appState?.selectedSessionID) {
  return participantFiltersForSession(appState, sessionID);
}

export function participantFilterStateForParticipant(appState, participantOrKey, sessionID = appState?.selectedSessionID) {
  let filters = participantFiltersForSession(appState, sessionID);
  let key = typeof participantOrKey === 'string'
    ? participantOrKey
    : `${participantOrKey?.kind || ''}:${participantOrKey?.id || ''}`;
  return normalizeParticipantFilterState(filters[key]);
}

export function setParticipantFilter(app, participantOrKey, nextState, sessionID = app?._state?.selectedSessionID) {
  if (!app?._state || !sessionID)
    return false;

  let state = app._state;
  let bySession = {
    ...(state.participantFiltersBySessionID && typeof state.participantFiltersBySessionID === 'object'
      ? state.participantFiltersBySessionID
      : {}),
  };
  let current = participantFiltersForSession(state, sessionID);
  let next = setParticipantFilterState(current, participantOrKey, nextState);
  if (next && Object.keys(next).length > 0)
    bySession[sessionID] = next;
  else
    delete bySession[sessionID];

  state.participantFiltersBySessionID = bySession;
  applyParticipantFiltersToApp(app, sessionID);
  return true;
}

export function clearParticipantFilters(app, sessionID = app?._state?.selectedSessionID) {
  if (!app?._state || !sessionID)
    return false;

  let state = app._state;
  let bySession = state.participantFiltersBySessionID && typeof state.participantFiltersBySessionID === 'object'
    ? { ...state.participantFiltersBySessionID }
    : {};
  let had = Object.keys(participantFiltersForSession(state, sessionID)).length > 0;
  if (!had)
    return false;

  delete bySession[sessionID];
  state.participantFiltersBySessionID = bySession;
  applyParticipantFiltersToApp(app, sessionID);
  return true;
}

export function applyParticipantFiltersToApp(app, _sessionID = app?._state?.selectedSessionID) {
  if (!app)
    return;

  let views = app.querySelectorAll?.('kikx-chat-view') || [];
  for (let view of views)
    view.applyParticipantFilters?.(app._state);

  app.querySelector?.('kikx-participants-popup')?.refresh?.();

  let clear = app.querySelector?.('.kikx-session-search__clear');
  if (clear)
    clear.hidden = !stateHasFilters(app._state);
}
