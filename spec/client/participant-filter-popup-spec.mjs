'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

import { installDom } from './support/mini-dom.mjs';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);

const { document } = installDom();
document.addEventListener = () => {};
document.removeEventListener = () => {};
globalThis.document = document;

const { KikxParticipantsPopup, participantsForSession } = await import('../../src/client/components/kikx-participants-popup.mjs');

function makeState() {
  return {
    account: { id: 'usr_1', name: 'Wyatt' },
    sessionDetailsByID: {
      ses_1: {
        id: 'ses_1',
        participantAgentIDs: [ 'agent_2', 'agent_1' ],
        participantUserIDs: [ 'usr_1' ],
      },
    },
    agentDetailsByID: {
      agent_1: { id: 'agent_1', name: 'Zav', isCoordinator: true },
      agent_2: { id: 'agent_2', name: 'Reviewer' },
      agent_3: { id: 'agent_3', name: 'Newcomer' },
    },
    framesBySessionID: { ses_1: [] },
    participantFiltersBySessionID: {},
  };
}

function makeApp(state) {
  let calls = [];
  let app = {
    _state: state,
    _participantsPopupOpen: false,
    calls,
    _setParticipantFilter(key, value, sessionID) {
      calls.push({ key, value, sessionID });
      let bySession = { ...(state.participantFiltersBySessionID || {}) };
      let current = { ...(bySession[sessionID] || {}) };
      if (value === 'full')
        delete current[key];
      else
        current[key] = value;
      bySession[sessionID] = current;
      state.participantFiltersBySessionID = bySession;
    },
  };
  return app;
}

function mountPopup(app) {
  let popup = document.createElement('kikx-participants-popup');
  popup.configure({ app, appState: app._state, sessionID: 'ses_1' });
  document.body.appendChild(popup);
  return popup;
}

function rowFor(popup, key) {
  return popup.querySelector(`[data-participant-key="${key}"]`);
}

test('participants render as tri-state checkbox selections with explanatory accessible labels', () => {
  let state = makeState();
  let app = makeApp(state);
  let popup = mountPopup(app);

  let rows = popup.querySelectorAll('.kikx-participants__row');
  assert.equal(rows.length, 3);
  for (let row of rows) {
    let input = row.querySelector('input[type="checkbox"]');
    assert.ok(input, 'each participant row owns a real checkbox input');
    assert.equal(input.checked, true, 'the default is full');
    assert.equal(input.indeterminate, false, 'full is not mixed');
    let label = input.getAttribute('aria-label') || '';
    assert.match(label, /Full/i);
    assert.match(label, /Partial/i);
    assert.match(label, /None/i);
    assert.ok(row.getAttribute('title'), 'row has a tooltip describing the current state/cycle');
    assert.equal(row.dataset.participantState, 'full');
  }

  let button = popup.querySelector('.kikx-participants__button');
  assert.ok(button);
  assert.equal(popup.querySelector('.kikx-participants__count').textContent, '3');
});

test('clicking a participant cycles full -> partial -> none -> full and paints indeterminate for partial', () => {
  let state = makeState();
  let app = makeApp(state);
  let popup = mountPopup(app);

  let row = rowFor(popup, 'agent:agent_1');
  let input = row.querySelector('input[type="checkbox"]');

  let click = () => row.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));

  click();
  assert.deepEqual(app.calls.at(-1), { key: 'agent:agent_1', value: 'partial', sessionID: 'ses_1' });
  assert.equal(state.participantFiltersBySessionID.ses_1['agent:agent_1'], 'partial');
  assert.equal(input.checked, false);
  assert.equal(input.indeterminate, true, 'partial renders as an indeterminate checkbox');
  assert.equal(row.dataset.participantState, 'partial');
  assert.equal(row.querySelector('.kikx-participants__state').textContent, 'Partial');
  assert.match(row.getAttribute('title'), /Partial/i);

  click();
  assert.deepEqual(app.calls.at(-1), { key: 'agent:agent_1', value: 'none', sessionID: 'ses_1' });
  assert.equal(input.checked, false);
  assert.equal(input.indeterminate, false);
  assert.equal(row.dataset.participantState, 'none');
  assert.equal(row.querySelector('.kikx-participants__state').textContent, 'None');
  assert.match(row.getAttribute('title'), /None/i);

  click();
  assert.deepEqual(app.calls.at(-1), { key: 'agent:agent_1', value: 'full', sessionID: 'ses_1' });
  assert.equal(state.participantFiltersBySessionID.ses_1['agent:agent_1'], undefined,
    'returning to full clears the narrowing entry');
  assert.equal(input.checked, true);
  assert.equal(input.indeterminate, false);
  assert.equal(row.dataset.participantState, 'full');
  assert.equal(row.querySelector('.kikx-participants__state').textContent, 'Full');
});

test('a participant list change updates the menu keyed by participant while preserving existing rows', () => {
  let state = makeState();
  let app = makeApp(state);
  let popup = mountPopup(app);

  let existingRow = rowFor(popup, 'agent:agent_1');
  assert.ok(existingRow);
  popup.refresh();

  // The roster gains Newcomer and loses Reviewer.
  state.sessionDetailsByID.ses_1.participantAgentIDs = [ 'agent_1', 'agent_3' ];
  state.agentDetailsByID.agent_3 = { id: 'agent_3', name: 'Newcomer' };
  popup.configure({ app, appState: state, sessionID: 'ses_1' });
  popup.refresh();

  assert.equal(rowFor(popup, 'agent:agent_2'), null, 'a removed participant disappears from the menu');
  assert.equal(rowFor(popup, 'agent:agent_3').querySelector('.kikx-participants__name').textContent, 'Newcomer');
  assert.equal(rowFor(popup, 'agent:agent_1'), existingRow,
    'existing participant rows keep DOM identity across list changes');
  assert.equal(popup.querySelector('.kikx-participants__count').textContent, '3',
    'count reflects the updated roster: 2 agents + the current user');
  assert.equal(rowFor(popup, 'agent:agent_3').querySelector('input[type="checkbox"]').checked, true,
    'a newly added participant starts at full');
});

test('existing participant narrowing survives a list change and paints from state', () => {
  let state = makeState();
  state.participantFiltersBySessionID = { ses_1: { 'agent:agent_1': 'partial' } };
  let app = makeApp(state);
  let popup = mountPopup(app);

  assert.equal(rowFor(popup, 'agent:agent_1').dataset.participantState, 'partial');
  assert.equal(rowFor(popup, 'agent:agent_2').dataset.participantState, 'full');

  state.sessionDetailsByID.ses_1.participantAgentIDs = [ 'agent_1', 'agent_2', 'agent_3' ];
  popup.refresh();

  assert.equal(rowFor(popup, 'agent:agent_1').dataset.participantState, 'partial');
  assert.equal(rowFor(popup, 'agent:agent_3').dataset.participantState, 'full');
});

test('refreshing from an external filter clear repaints rows in place', () => {
  let state = makeState();
  state.participantFiltersBySessionID = { ses_1: { 'agent:agent_1': 'none' } };
  let app = makeApp(state);
  let popup = mountPopup(app);

  let row = rowFor(popup, 'agent:agent_1');
  assert.equal(row.dataset.participantState, 'none');

  state.participantFiltersBySessionID = {};
  popup.refresh();

  assert.equal(rowFor(popup, 'agent:agent_1'), row, 'refresh must not rebuild rows');
  assert.equal(row.dataset.participantState, 'full');
  assert.equal(row.querySelector('input[type="checkbox"]').checked, true);
});
