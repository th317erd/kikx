'use strict';

import { createIcon } from '../lib/icons.mjs';
import {
  nextParticipantFilterState,
  normalizeParticipantFilterState,
  participantFiltersForSession,
  participantKey,
  setParticipantFilterState,
} from '../../shared/participant-frame-filters.mjs';

const STATE_COPY = Object.freeze({
  full: Object.freeze({
    label: 'Full',
    description: 'show all messages from this participant',
    tooltip: 'Full: show all messages. Click for Partial (important messages only).',
  }),
  partial: Object.freeze({
    label: 'Partial',
    description: 'show only important messages: Questions, Progress, and End turns',
    tooltip: 'Partial: show only important messages (Questions, Progress, End turns). Click for None (hide everything).',
  }),
  none: Object.freeze({
    label: 'None',
    description: 'show no messages from this participant',
    tooltip: 'None: show no messages from this participant. Click for Full (show all messages).',
  }),
});

export class KikxParticipantsPopup extends HTMLElement {
  constructor() {
    super();
    this._app = null;
    this._appState = null;
    this._sessionID = null;
    this._root = null;
    this._button = null;
    this._panel = null;
    this._list = null;
    this._empty = null;
    this._countLabel = null;
    this._rows = new Map();
    this._outsideHandler = null;
    this._keyHandler = null;
  }

  configure({ app, appState = null, sessionID = null } = {}) {
    this._app = app || null;
    this._appState = appState || app?._state || null;
    this._sessionID = sessionID || null;
    if (this.isConnected)
      this._render();
  }

  connectedCallback() {
    this._render();
  }

  disconnectedCallback() {
    this._removeOutsideHandlers();
  }

  get isOpen() {
    return this._panel?.hidden === false;
  }

  refresh() {
    if (this._root)
      this._patchRender();
    else
      this._render();
  }

  _render() {
    if (!this._app || !this._appState || !this._sessionID)
      return;

    // Build once, then patch in place. The shell keeps this element across
    // same-session repaints; replacing the tree would close/detach the open
    // menu and throw away row identity on every paint.
    if (this._root) {
      this._patchRender();
      return;
    }

    let participants = participantsForSession(this._appState, this._sessionID);
    let root = document.createElement('div');
    root.className = 'kikx-participants';

    let button = document.createElement('button');
    button.type = 'button';
    button.className = 'kikx-participants__button';
    button.title = `Filter by participant (${participants.length})`;
    button.setAttribute('aria-label', `Filter frames by participant (${participants.length})`);
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-expanded', 'false');
    button.appendChild(createIcon('people', { ownerDocument: document }));
    let countLabel = document.createElement('span');
    countLabel.className = 'kikx-participants__count';
    countLabel.textContent = String(participants.length);
    button.appendChild(countLabel);
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      this._toggle();
    });

    let panel = document.createElement('div');
    panel.className = 'kikx-participants__panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Filter frames by participant');
    panel.hidden = true;

    let header = document.createElement('div');
    header.className = 'kikx-participants__header';
    let title = document.createElement('strong');
    title.textContent = 'Participants';
    let count = document.createElement('span');
    count.textContent = String(participants.length);
    header.append(title, count);

    let list = document.createElement('div');
    list.className = 'kikx-participants__list';
    list.setAttribute('role', 'group');
    list.setAttribute('aria-label', 'Participant visibility filters');

    panel.append(header, list);
    root.append(button, panel);
    this.replaceChildren(root);
    this._root = root;
    this._button = button;
    this._panel = panel;
    this._list = list;
    this._countLabel = count;
    this._empty = null;
    this._rows = new Map();

    this._patchRender();
    if (this._app._participantsPopupOpen === true)
      this._open({ focus: false });
  }

  _patchRender() {
    if (!this._panel || !this._list)
      return;

    let participants = participantsForSession(this._appState, this._sessionID);
    if (this._countLabel && this._countLabel.textContent !== String(participants.length))
      this._countLabel.textContent = String(participants.length);
    let buttonTitle = `Filter by participant (${participants.length})`;
    if (this._button) {
      this._button.title = buttonTitle;
      this._button.setAttribute('aria-label', `Filter frames by participant (${participants.length})`);
    }

    this._reconcileRows(participants);
    this._paint();
  }

  _reconcileRows(participants) {
    if (!this._list)
      return;

    let seen = new Set();
    let orderedKeys = [];
    for (let participant of participants) {
      let key = participantKey(participant);
      if (!key || seen.has(key))
        continue;
      seen.add(key);
      orderedKeys.push(key);

      let row = this._rows.get(key);
      if (!row) {
        row = createParticipantRow(participant, key, this);
        this._rows.set(key, row);
      }
      updateParticipantRow(row, participant);
      let expectedIndex = orderedKeys.length - 1;
      let currentAtIndex = this._list.children[expectedIndex] || null;
      if (currentAtIndex !== row.row)
        this._list.insertBefore(row.row, currentAtIndex);
    }

    for (let [ key, row ] of [ ...this._rows ]) {
      if (seen.has(key))
        continue;
      row.row.remove();
      this._rows.delete(key);
    }

    if (participants.length === 0) {
      if (!this._empty) {
        let empty = document.createElement('p');
        empty.className = 'kikx-participants__empty';
        empty.textContent = 'No participants recorded.';
        this._list.appendChild(empty);
        this._empty = empty;
      }
    } else if (this._empty) {
      this._empty.remove();
      this._empty = null;
    }
  }

  _paint() {
    let filters = participantFiltersForSession(this._appState, this._sessionID);
    for (let [ key, row ] of this._rows) {
      let state = normalizeParticipantFilterState(filters[key]);
      let copy = STATE_COPY[state];
      row.input.checked = state === 'full';
      row.input.indeterminate = state === 'partial';
      row.input.setAttribute('aria-checked', state === 'partial' ? 'mixed' : (state === 'full' ? 'true' : 'false'));
      row.row.dataset.participantState = state;
      row.row.classList.toggle('is-partial', state === 'partial');
      row.row.classList.toggle('is-none', state === 'none');
      row.stateLabel.textContent = copy.label;
      let name = row.name.textContent || key;
      row.input.setAttribute(
        'aria-label',
        `${name}: ${copy.label} — ${copy.description}. Click to cycle Full, Partial, and None.`,
      );
      row.input.setAttribute('title', copy.tooltip);
      row.row.setAttribute('title', `${name}: ${copy.tooltip}`);
    }
  }

  _cycleParticipant(key) {
    let filters = participantFiltersForSession(this._appState, this._sessionID);
    let current = normalizeParticipantFilterState(filters[key]);
    let next = nextParticipantFilterState(current);
    if (typeof this._app?._setParticipantFilter === 'function') {
      this._app._setParticipantFilter(key, next, this._sessionID);
      this._paint();
      return;
    }

    // Fallback for an older shell/test harness without the app hook: write the
    // top-level state map directly so the menu still behaves.
    if (this._appState) {
      let bySession = { ...(this._appState.participantFiltersBySessionID || {}) };
      let nextMap = setParticipantFilterState(filters, key, next);
      if (Object.keys(nextMap).length > 0)
        bySession[this._sessionID] = nextMap;
      else
        delete bySession[this._sessionID];
      this._appState.participantFiltersBySessionID = bySession;
    }
    this._paint();
  }

  _toggle() {
    if (this.isOpen)
      this._close();
    else
      this._open({ focus: true });
  }

  _open({ focus = true } = {}) {
    if (!this._panel || !this._app)
      return;
    this._app._participantsPopupOpen = true;
    this._panel.hidden = false;
    this._button?.setAttribute('aria-expanded', 'true');
    this.classList.add('is-open');
    this._paint();
    this._installOutsideHandlers();
    if (focus)
      this._panel.focus?.();
  }

  _close() {
    if (!this._panel)
      return;
    this._panel.hidden = true;
    this._button?.setAttribute('aria-expanded', 'false');
    this.classList.remove('is-open');
    if (this._app)
      this._app._participantsPopupOpen = false;
    this._removeOutsideHandlers();
  }

  _installOutsideHandlers() {
    this._removeOutsideHandlers();
    this._outsideHandler = (event) => {
      if (!this.contains(event.target))
        this._close();
    };
    this._keyHandler = (event) => {
      if (event.key !== 'Escape')
        return;
      event.preventDefault();
      this._close();
      this._button?.focus?.();
    };
    document.addEventListener('pointerdown', this._outsideHandler, true);
    document.addEventListener('keydown', this._keyHandler, true);
    this._panel?.setAttribute('tabindex', '-1');
  }

  _removeOutsideHandlers() {
    if (this._outsideHandler)
      document.removeEventListener('pointerdown', this._outsideHandler, true);
    if (this._keyHandler)
      document.removeEventListener('keydown', this._keyHandler, true);
    this._outsideHandler = null;
    this._keyHandler = null;
  }
}

export function participantsForSession(appState, sessionID) {
  let session = appState?.sessionDetailsByID?.[sessionID] || {};
  let agentIDs = Array.isArray(session.participantAgentIDs) ? session.participantAgentIDs : [];
  let userIDs = Array.isArray(session.participantUserIDs) ? session.participantUserIDs : [];
  let accountID = appState?.account?.id || '';
  let userNames = collectUserNames(appState, sessionID);
  let participants = [];
  let seen = new Set();

  for (let agentID of agentIDs) {
    if (!agentID || seen.has(`agent:${agentID}`))
      continue;
    seen.add(`agent:${agentID}`);
    let agent = appState?.agentDetailsByID?.[agentID] || {};
    // Owner Vision 2026-12-21 (§3.1.2): coordinator is agent-level.
    let coordinator = agent.isCoordinator === true;
    participants.push({
      kind: 'agent',
      id: agentID,
      name: agent.name || agentID,
      role: coordinator ? 'Coordinator' : 'Agent',
      coordinator,
    });
  }

  for (let userID of userIDs) {
    if (!userID || seen.has(`user:${userID}`))
      continue;
    seen.add(`user:${userID}`);
    participants.push({
      kind: 'user',
      id: userID,
      name: userDisplayName(appState, userNames, userID),
      role: userID === accountID ? 'You' : 'User',
      coordinator: false,
    });
  }

  if (accountID && !seen.has(`user:${accountID}`)) {
    // The session creator/current user is a participant even on older sessions
    // whose participantUserIDs array predates user tracking.
    participants.push({
      kind: 'user',
      id: accountID,
      name: appState.account?.name || appState.account?.username || accountID,
      role: 'You',
      coordinator: false,
    });
  }

  participants.sort((left, right) => {
    if (left.coordinator !== right.coordinator)
      return left.coordinator ? -1 : 1;
    if (left.kind !== right.kind)
      return left.kind === 'agent' ? -1 : 1;
    return left.name.localeCompare(right.name);
  });
  return participants;
}

function collectUserNames(appState, sessionID) {
  let names = new Map();
  let frames = appState?.framesBySessionID?.[sessionID] || [];
  for (let frame of frames) {
    if (frame?.authorType !== 'user' || !frame.authorID)
      continue;
    let name = typeof frame.authorDisplayName === 'string' ? frame.authorDisplayName.trim() : '';
    if (name)
      names.set(frame.authorID, name);
  }
  return names;
}

function userDisplayName(appState, names, userID) {
  if (userID === appState?.account?.id)
    return appState.account?.name || appState.account?.username || 'You';
  return names.get(userID) || `User ${shortID(userID)}`;
}

function shortID(value) {
  let text = String(value || '');
  return text.length > 8 ? text.slice(0, 8) : text;
}

function createParticipantRow(participant, key, popup) {
  let row = document.createElement('label');
  row.className = `kikx-participants__row kikx-participants__row--${participant.kind}`;
  row.dataset.participantKey = key;

  let input = document.createElement('input');
  input.type = 'checkbox';
  input.setAttribute('type', 'checkbox');
  input.className = 'kikx-participants__checkbox';
  input.checked = true;

  let avatar = document.createElement('span');
  avatar.className = `kikx-participants__avatar kikx-participants__avatar--${participant.kind}`;
  avatar.setAttribute('aria-hidden', 'true');

  let body = document.createElement('span');
  body.className = 'kikx-participants__body';
  let name = document.createElement('strong');
  name.className = 'kikx-participants__name';
  let role = document.createElement('span');
  role.className = 'kikx-participants__role';
  body.append(name, role);

  let stateLabel = document.createElement('span');
  stateLabel.className = 'kikx-participants__state';

  row.append(input, avatar, body, stateLabel);
  row.addEventListener('click', (event) => {
    // Like the frame-filter rows: keep the checkbox under our control so one
    // activation cycles the tri-state instead of applying a plain two-state
    // native toggle first.
    event.preventDefault();
    popup._cycleParticipant(key);
  });

  return { key, row, input, avatar, name, role, stateLabel };
}

function updateParticipantRow(row, participant) {
  row.row.className = `kikx-participants__row kikx-participants__row--${participant.kind}${participant.coordinator ? ' is-coordinator' : ''}`;
  row.avatar.className = `kikx-participants__avatar kikx-participants__avatar--${participant.kind}`;
  row.avatar.textContent = initialFor(participant.name);
  row.name.textContent = participant.name;
  row.role.textContent = participant.role;
}

function initialFor(name) {
  let text = String(name || '?').trim();
  return (text[0] || '?').toUpperCase();
}

if (typeof customElements !== 'undefined' && !customElements.get('kikx-participants-popup'))
  customElements.define('kikx-participants-popup', KikxParticipantsPopup);
