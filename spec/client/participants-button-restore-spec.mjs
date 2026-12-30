'use strict';

// Regression: the Participants button disappeared under the shell-skeleton
// topbar keep. The kept search group was preserved whole, freezing it at the
// first (root) paint where there is no session and therefore no participants
// popup. Entering a session then swapped the fresh bar's search group for the
// root's frozen one, so the button never appeared again.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { installDom } = await import('./support/mini-dom.mjs');
installDom();

const { makeShellHarness } = await import('./render-mutate-shell-harness.mjs');
const { createNavigationStack, pushThread } =
  await import('../../src/client/state/navigation-stack.mjs');
const { setParticipantFilter } =
  await import('../../src/client/state/participant-filters.mjs');

function messageFrame(id, extra = {}) {
  return {
    id,
    type: 'AgentMessage',
    sessionID: 's1',
    order: Number(id.replace(/\D/g, '')) || 1,
    authorType: 'agent',
    authorID: 'agent_1',
    content: { text: 'body' },
    hidden: false,
    deleted: false,
    ...extra,
  };
}

function seedSessionState(state) {
  state.account = { id: 'usr_1', name: 'Wyatt' };
  state.sessionIDs = [ 's1' ];
  state.sessionDetailsByID = {
    s1: {
      id: 's1',
      title: 'Harness session',
      participantAgentIDs: [ 'agent_1' ],
      participantUserIDs: [ 'usr_1' ],
    },
  };
  state.agentIDs = [ 'agent_1' ];
  state.agentDetailsByID = {
    agent_1: { id: 'agent_1', name: 'Zav', isCoordinator: true },
  };
}

test('the Participants button appears after navigating from the Projects root into a session', async () => {
  const h = await makeShellHarness({ frames: [ messageFrame('f1') ] });
  seedSessionState(h.kikxState);

  h.kikxState.sessionIDs = [];
  h.kikxState.selectedSessionID = '';
  h.kikxState.navigationStack = createNavigationStack();
  await h.render();
  assert.equal(h.mount.querySelectorAll('kikx-participants-popup').length, 0,
    'precondition: the Projects root has no session-scoped participants control');

  const searchInput = h.query('.kikx-session-search__input');
  const filterPopup = h.query('kikx-frame-filter-popup');
  assert.ok(searchInput && filterPopup);

  h.kikxState.sessionIDs = [ 's1' ];
  h.kikxState.selectedSessionID = 's1';
  h.kikxState.navigationStack = pushThread(createNavigationStack(), 's1');
  await h.render();

  const group = h.query('.kikx-topbar__search-group');
  const participants = group?.querySelector('kikx-participants-popup');
  assert.ok(participants, 'the Participants button must return beside the eye filter');
  assert.ok(group.querySelector('.kikx-participants__button'), 'the trigger button renders');
  assert.deepEqual(
    Array.from(group.children).map((node) => node.localName),
    [ 'div', 'kikx-frame-filter-popup', 'kikx-participants-popup', 'kikx-overflow-popup' ],
    'field, eye, participants, mobile overflow',
  );
  assert.equal(h.query('.kikx-participants__button').getAttribute('aria-label'),
    'Filter frames by participant (2)',
    'the button announces the participant roster count (1 agent + the current user)');
  assert.equal(group.querySelector('.kikx-participants__name')?.textContent, 'Zav');
  assert.equal(h.query('.kikx-session-search__input'), searchInput,
    'the caret-critical search input keeps identity');
  assert.equal(h.query('kikx-frame-filter-popup'), filterPopup,
    'the filter popup keeps identity');
});

test('a same-session shell repaint preserves the Participants popup node', async () => {
  const h = await makeShellHarness({ frames: [ messageFrame('f1') ] });
  seedSessionState(h.kikxState);
  await h.render();

  const before = h.query('kikx-participants-popup');
  assert.ok(before);
  await h.render();
  assert.equal(h.query('kikx-participants-popup'), before,
    'same-session repaint keeps the popup alive instead of tearing it down');
});

test('switching sessions refreshes the Participants roster to the new session', async () => {
  const h = await makeShellHarness({ frames: [ messageFrame('f1') ] });
  seedSessionState(h.kikxState);
  h.kikxState.sessionIDs = [ 's1', 's2' ];
  h.kikxState.sessionDetailsByID.s2 = {
    id: 's2',
    title: 'Second session',
    participantAgentIDs: [ 'agent_2' ],
    participantUserIDs: [],
  };
  h.kikxState.agentIDs = [ 'agent_1', 'agent_2' ];
  h.kikxState.agentDetailsByID.agent_2 = { id: 'agent_2', name: 'Reviewer' };
  await h.render();

  let group = h.query('.kikx-topbar__search-group');
  assert.equal(group.querySelector('.kikx-participants__name')?.textContent, 'Zav');

  h.kikxState.selectedSessionID = 's2';
  h.kikxState.navigationStack = pushThread(navigationBase(), 's2');
  await h.render();

  group = h.query('.kikx-topbar__search-group');
  const names = group.querySelectorAll('.kikx-participants__name').map((node) => node.textContent);
  assert.ok(names.includes('Reviewer'), `new roster must include Reviewer; got ${JSON.stringify(names)}`);
  assert.ok(!names.includes('Zav'), `old roster must not leak into the new session; got ${JSON.stringify(names)}`);
});

function navigationBase() {
  return createNavigationStack();
}

test('the restored Participants menu reactively hides/shows mounted frames per tri-state', async () => {
  const h = await makeShellHarness({
    frames: [
      messageFrame('f1', { authorID: 'agent_1', content: { text: 'ordinary' } }),
      messageFrame('f2', { authorID: 'agent_1', type: 'AgentProgress', content: { text: 'progress' } }),
      messageFrame('f3', { authorID: 'agent_2', content: { text: 'other' } }),
    ],
  });
  seedSessionState(h.kikxState);
  h.kikxState.sessionDetailsByID.s1.participantAgentIDs = [ 'agent_1', 'agent_2' ];
  h.kikxState.agentIDs = [ 'agent_1', 'agent_2' ];
  h.kikxState.agentDetailsByID.agent_2 = { id: 'agent_2', name: 'Reviewer' };
  h.kikxState.participantFiltersBySessionID = {};
  h.app._setParticipantFilter = (key, value, sessionID) =>
    setParticipantFilter(h.app, key, value, sessionID);
  await h.render();

  const items = [ ...h.mount.querySelectorAll('kikx-frame-item') ];
  const byID = (id) => items.find((item) => item.dataset.frameId === id);
  assert.deepEqual(items.map((item) => item.hidden), [ false, false, false ]);

  const row = h.query('[data-participant-key="agent:agent_1"]');
  assert.ok(row);
  const click = () => row.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));

  click();
  assert.equal(row.dataset.participantState, 'partial');
  assert.equal(byID('f1').hidden, true, 'ordinary message hides at partial');
  assert.equal(byID('f2').hidden, false, 'important progress stays visible at partial');
  assert.equal(byID('f3').hidden, false, 'another participant stays visible');
  assert.equal(h.query('.kikx-session-search__clear').hidden, false);

  click();
  assert.equal(row.dataset.participantState, 'none');
  assert.equal(byID('f1').hidden, true);
  assert.equal(byID('f2').hidden, true);
  assert.equal(byID('f3').hidden, false);

  click();
  assert.equal(row.dataset.participantState, 'full');
  assert.deepEqual(items.map((item) => item.hidden), [ false, false, false ]);
  assert.equal(h.query('.kikx-session-search__clear').hidden, true);
});
