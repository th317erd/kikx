'use strict';

// Participant filters are a local visibility axis: toggling one must hide/show
// the already-mounted frame items in place (no shell rebuild, no refetch), and
// must also cover newly created items from the current state.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

import { installDom } from './support/mini-dom.mjs';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);

const { document } = installDom();
document.addEventListener = () => {};
document.removeEventListener = () => {};
globalThis.document = document;

const { KikxFrameItem } = await import('../../src/client/components/kikx-frame-item.mjs');
const {
  applyParticipantFiltersToApp,
  clearParticipantFilters,
  setParticipantFilter,
} = await import('../../src/client/state/participant-filters.mjs');
const { stateHasFilters } = await import('../../src/client/lib/frame-filters.mjs');

function makeState() {
  return {
    selectedSessionID: 's1',
    sessionDetailsByID: {
      s1: {
        id: 's1',
        participantAgentIDs: [ 'agent_a', 'agent_b' ],
        participantUserIDs: [ 'user_1' ],
      },
    },
    agentDetailsByID: {
      agent_a: { id: 'agent_a', name: 'Alpha' },
      agent_b: { id: 'agent_b', name: 'Beta' },
    },
    account: { id: 'user_1', name: 'Wyatt' },
    framesBySessionID: {},
    participantFiltersBySessionID: {},
  };
}

function makeFrame(id, type, authorType, authorID, extra = {}) {
  return {
    id,
    type,
    sessionID: 's1',
    order: Number(id.replace(/\D/g, '')) || 1,
    authorType,
    authorID,
    content: { text: `${type} from ${authorID}` },
    hidden: false,
    deleted: false,
    ...extra,
  };
}

function mountItem(frame, state) {
  let item = document.createElement('kikx-frame-item');
  item.updateFrame(frame, state);
  document.body.appendChild(item);
  return item;
}

function makeAppHarness(state, items) {
  let refreshed = 0;
  let clear = { hidden: true };
  let view = {
    applyParticipantFilters(nextState) {
      for (let item of items)
        item.applyParticipantFilters(nextState);
    },
    calls: 0,
  };
  let app = {
    _state: state,
    view,
    clear,
    get refreshed() { return refreshed; },
    querySelectorAll(selector) {
      if (selector === 'kikx-chat-view')
        return [ view ];
      return [];
    },
    querySelector(selector) {
      if (selector === 'kikx-participants-popup') {
        return {
          refresh() { refreshed += 1; },
        };
      }
      if (selector === '.kikx-session-search__clear')
        return clear;
      return null;
    },
  };
  return app;
}

test('setParticipantFilter replaces session state, updates mounted items, popup and clear button', () => {
  let state = makeState();
  let message = mountItem(makeFrame('f1', 'AgentMessage', 'agent', 'agent_a'), state);
  let progress = mountItem(makeFrame('f2', 'AgentProgress', 'agent', 'agent_a'), state);
  let other = mountItem(makeFrame('f3', 'AgentMessage', 'agent', 'agent_b'), state);
  let app = makeAppHarness(state, [ message, progress, other ]);

  assert.equal(message.hidden, false);
  assert.equal(progress.hidden, false);
  assert.equal(other.hidden, false);
  assert.equal(app.clear.hidden, true);

  setParticipantFilter(app, 'agent:agent_a', 'partial');
  assert.equal(state.participantFiltersBySessionID.s1['agent:agent_a'], 'partial');
  assert.equal(message.hidden, true, 'partial hides ordinary messages from that participant');
  assert.equal(progress.hidden, false, 'partial keeps important progress frames');
  assert.equal(other.hidden, false, 'another participant is untouched');
  assert.equal(app.refreshed, 1, 'open participant menu repaints from state');
  assert.equal(app.clear.hidden, false, 'clear-all filters becomes available');

  setParticipantFilter(app, 'agent:agent_a', 'none');
  assert.equal(message.hidden, true);
  assert.equal(progress.hidden, true, 'none hides important frames too');
  assert.equal(other.hidden, false);

  setParticipantFilter(app, 'agent:agent_a', 'full');
  assert.equal(message.hidden, false);
  assert.equal(progress.hidden, false);
  assert.equal(state.participantFiltersBySessionID.s1?.['agent:agent_a'], undefined);
  assert.equal(app.clear.hidden, true, 'no narrowing left');
});

test('toggling a participant keeps the mounted frame items and their DOM identity', () => {
  let state = makeState();
  let item = mountItem(makeFrame('f1', 'AgentMessage', 'agent', 'agent_a'), state);
  let content = item.querySelector('.kikx-frame__meta');
  let app = makeAppHarness(state, [ item ]);

  setParticipantFilter(app, 'agent:agent_a', 'none');
  assert.equal(item.hidden, true);
  assert.equal(item.querySelector('.kikx-frame__meta'), content,
    'hiding is an in-place visibility change, not a rebuild');

  setParticipantFilter(app, 'agent:agent_a', 'full');
  assert.equal(item.hidden, false);
  assert.equal(item.querySelector('.kikx-frame__meta'), content);
});

test('newly created frames read the participant filter state at creation time', () => {
  let state = makeState();
  state.participantFiltersBySessionID = { s1: { 'agent:agent_a': 'none' } };
  let hidden = mountItem(makeFrame('f1', 'Question', 'agent', 'agent_a'), state);
  let visible = mountItem(makeFrame('f2', 'Question', 'agent', 'agent_b'), state);
  let user = mountItem(makeFrame('f3', 'UserMessage', 'user', 'user_1'), state);

  assert.equal(hidden.hidden, true);
  assert.equal(visible.hidden, false);
  assert.equal(user.hidden, false);
});

test('user participants follow the same tri-state semantics', () => {
  let state = makeState();
  let userMessage = mountItem(makeFrame('f1', 'UserMessage', 'user', 'user_1'), state);
  let app = makeAppHarness(state, [ userMessage ]);

  setParticipantFilter(app, 'user:user_1', 'none');
  assert.equal(userMessage.hidden, true);

  setParticipantFilter(app, 'user:user_1', 'partial');
  assert.equal(userMessage.hidden, true, 'UserMessage is not an important frame');
  assert.equal(state.participantFiltersBySessionID.s1['user:user_1'], 'partial');
});

test('clearParticipantFilters resets only the selected session and refreshes UI', () => {
  let state = makeState();
  state.participantFiltersBySessionID = {
    s1: { 'agent:agent_a': 'none' },
    s2: { 'agent:agent_b': 'partial' },
  };
  let item = mountItem(makeFrame('f1', 'AgentMessage', 'agent', 'agent_a'), state);
  let app = makeAppHarness(state, [ item ]);

  assert.equal(item.hidden, true);
  assert.equal(clearParticipantFilters(app), true);
  assert.deepEqual(state.participantFiltersBySessionID, {
    s2: { 'agent:agent_b': 'partial' },
  });
  assert.equal(item.hidden, false);
  assert.equal(app.clear.hidden, true);
  assert.equal(clearParticipantFilters(app), false, 'clearing an already-default session is a no-op');
});

test('applyParticipantFiltersToApp repaints items after direct state replacement', () => {
  let state = makeState();
  let item = mountItem(makeFrame('f1', 'AgentMessage', 'agent', 'agent_a'), state);
  let app = makeAppHarness(state, [ item ]);

  state.participantFiltersBySessionID = { s1: { 'agent:agent_a': 'none' } };
  applyParticipantFiltersToApp(app);
  assert.equal(item.hidden, true);
});

test('participant narrowing makes the header clear-all control available', () => {
  let state = makeState();
  state.participantFiltersBySessionID = { s1: { 'agent:agent_a': 'partial' } };
  assert.equal(stateHasFilters(state), true);
  state.participantFiltersBySessionID = { s1: { 'agent:agent_a': 'full' } };
  assert.equal(stateHasFilters(state), false, 'full is the default and is not a narrowing');
});

test('partial keeps all important participant frame kinds and hides ordinary ones', () => {
  let state = makeState();
  state.participantFiltersBySessionID = { s1: { 'agent:agent_a': 'partial' } };
  let question = mountItem(makeFrame('f1', 'Question', 'agent', 'agent_a'), state);
  let progress = mountItem(makeFrame('f2', 'AgentProgress', 'agent', 'agent_a'), state);
  let endTurn = mountItem(makeFrame('f3', 'EndTurnToolFrame', 'agent', 'agent_a'), state);
  let legacyEnd = mountItem(makeFrame('f4', 'AgentMessage', 'agent', 'agent_a', { content: { text: 'report', turnReport: true } }), state);
  let ordinary = mountItem(makeFrame('f5', 'AgentMessage', 'agent', 'agent_a'), state);
  let tool = mountItem(makeFrame('f6', 'ShellToolFrame', 'agent', 'agent_a', { content: { toolName: 'exec', phase: 'result' } }), state);

  assert.equal(question.hidden, false);
  assert.equal(progress.hidden, false);
  assert.equal(endTurn.hidden, false);
  assert.equal(legacyEnd.hidden, false);
  assert.equal(ordinary.hidden, true);
  assert.equal(tool.hidden, true);
});
