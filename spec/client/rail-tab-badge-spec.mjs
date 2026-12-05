'use strict';

// Spec 14 (filter-system plan §12, badge seam): descriptors may carry an
// optional `count(state) → number|null`, ONE generic badge renderer reads it,
// and the Inbox is the ONLY descriptor that ever passes a count (owner: no
// badges on any other menu item). The count itself must stay the exact
// unread-open number the badge has always shown (unreadQuestionCount — the
// same helper, so the value cannot drift).

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { installDom } = await import('./support/mini-dom.mjs');
installDom();

const { buildProjectsContainer, buildRailTabDescriptors } =
  await import('../../src/client/components/kikx-view-containers.mjs');
const { unreadQuestionCount } =
  await import('../../src/client/state/questions-state.mjs');

function makeApp(questions = []) {
  return {
    _state: {
      account: { name: 'Wyatt', email: 'wegreenway@taraani.org' },
      navigationStack: [ { sessionID: null, collapsed: true } ],
      sessions: [],
      sessionIDs: [],
      sessionDetailsByID: {},
      questionsState: { questions },
    },
    syncCalls: 0,
    renderReasons: [],
    _syncURLFromStack() { this.syncCalls++; },
    _requestRender(reason) { this.renderReasons.push(reason); },
    _render(reason) { this.renderReasons.push(reason || 'render'); },
  };
}

// The non-Inbox rail rows a bare fixture produces, passed explicitly so the
// "no other descriptor" walk has real neighbours.
const OTHER_ROWS = [
  { view: 'agents', label: 'Agents', onSelect() {} },
  { view: 'settings', label: 'Settings', onSelect() {} },
];

test('spec 14: only the Inbox descriptor passes a count', () => {
  const tabs = buildRailTabDescriptors(makeApp([]), OTHER_ROWS);
  const passers = tabs.filter((tab) => typeof tab.count === 'function');
  assert.deepEqual(passers.map((tab) => tab.name), ['inbox'],
    'the Inbox is the only descriptor that ever passes a count');
  for (const tab of tabs) {
    if (tab.name === 'inbox')
      continue;
    assert.ok(tab.count === undefined || tab.count === null || tab.count === false,
      `descriptor '${tab.name}' must not pass a count`);
  }
});

test('spec 14: Inbox count = the unchanged unread-open count; zero → null', () => {
  const questions = [
    { id: 'q1', status: 'open', text: 'Ship it?' },
    { id: 'q2', status: 'open', text: 'Now?' },
    { id: 'q3', status: 'open', text: 'Read already', acknowledgedAt: 99 },
    { id: 'q4', status: 'answered', text: 'Done earlier' },
  ];
  const app = makeApp(questions);
  const [ inbox ] = buildRailTabDescriptors(app, OTHER_ROWS);
  assert.equal(typeof inbox.count, 'function', 'the seam exists on the descriptor');
  assert.equal(inbox.count(app._state), unreadQuestionCount(questions),
    'same helper the badge always used — the value cannot drift');
  assert.equal(inbox.count(app._state), 2, 'fixture: exactly two open+unread');
  assert.equal(inbox.count(makeApp([])._state), null, 'zero → null (no badge)');
});

test('spec 14: the render loop reads the seam — Inbox badge only, exact aria', () => {
  const app = makeApp([ { id: 'q1', status: 'open', text: 'One unread' } ]);
  const host = buildProjectsContainer(app, { entry: {}, viewName: null });
  const tabs = [ ...host.querySelectorAll('aeor-tab') ];
  assert.ok(tabs.length > 1, 'fixture renders the other rail rows too');
  const inbox = tabs.find((tab) => tab.getAttribute('name') === 'inbox');
  assert.ok(inbox, 'the Inbox tab exists');
  assert.equal(inbox.getAttribute('badge'), '1');
  assert.equal(inbox.getAttribute('aria-label'), 'Inbox, 1 unread questions',
    'P3a aria wording unchanged');
  for (const tab of tabs) {
    if (tab === inbox)
      continue;
    assert.equal(tab.getAttribute('badge'), null,
      `no other descriptor renders a badge (${tab.getAttribute('name')})`);
  }

  const quiet = buildProjectsContainer(makeApp([]), { entry: {}, viewName: null });
  for (const tab of quiet.querySelectorAll('aeor-tab'))
    assert.equal(tab.getAttribute('badge'), null, 'zero = no badge anywhere');
});
