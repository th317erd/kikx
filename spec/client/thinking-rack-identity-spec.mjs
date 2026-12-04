'use strict';

// Agent identity must survive every hop from the thinking buffer to the brain
// panel. The Vision requires STOP to live on each brain and to stop THAT agent
// and no other, so a panel that knows an agent's thinking but not the agent's
// ID cannot host that control: the only thing left to send would be an
// untargeted cancel, which suspends the whole team.
//
// The specific defect this pins: `thinkingAgents()` (thinking-state.mjs) has
// always returned `{ id, agentID, sessionID, name, text }`, and the rack's own
// comment documents that contract, but `rack.update()` forwarded only
// `{ name, text }` to `setEntry`. The producer was right; the last hop dropped
// the field.
//
// This drives the REAL `KikxThinkingRack.update()` through mini-dom's custom
// element registry rather than a hand-built stub, so the wiring under test is
// the one that ships. It spies on `setEntry` because mini-dom has no layout and
// no hover, and identity is an argument-passing fact rather than a rendered one.

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

import { installDom } from './support/mini-dom.mjs';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);

const { document } = installDom();

const { KikxThinkingRack } = await import('../../src/client/components/kikx-thinking-rack.mjs');
const { KikxThinkingPanel } = await import('../../src/client/components/kikx-thinking-panel.mjs');
const { thinkingAgents, createThinkingBuffer } = await import('../../src/client/state/thinking-state.mjs');

const SESSION_ID = 'session_identity';

// Record every setEntry call WITHOUT changing behaviour: the real panel keeps
// receiving the real argument, so the assertions below cannot pass because a
// stub accepted anything.
function spySetEntry() {
  let original = KikxThinkingPanel.prototype.setEntry;
  let calls = [];
  KikxThinkingPanel.prototype.setEntry = function patched(entry) {
    calls.push(entry);
    return original.call(this, entry);
  };
  return {
    calls,
    restore() { KikxThinkingPanel.prototype.setEntry = original; },
  };
}

function newRack() {
  let rack = document.createElement('kikx-thinking-rack');
  assert.ok(rack instanceof KikxThinkingRack,
    'mini-dom must construct the real rack; a plain element here would make every assertion below vacuous');
  return rack;
}

// A real buffer fed through the real producer, so the shape under test is
// whatever `thinkingAgents` actually emits today.
function bufferWith(agents) {
  let buffer = createThinkingBuffer();
  for (let agent of agents) {
    buffer.order.push(agent.key);
    buffer.byResponse.set(agent.key, {
      id: agent.key,
      sessionID: SESSION_ID,
      agentID: agent.agentID,
      name: agent.name,
      thinking: agent.thinking || '',
      answer: '',
    });
  }
  return buffer;
}

test('the producer emits agentID, so the rack has something to forward', () => {
  // Guards the premise of the test below. If `thinkingAgents` ever stops
  // emitting agentID, this fails first and names the real cause instead of
  // letting the rack test look like the bug.
  let buffer = bufferWith([ { key: 'resp_1', agentID: 'agent_A', name: 'Alpha' } ]);
  let agents = thinkingAgents(buffer, SESSION_ID);

  assert.equal(agents.length, 1, 'the fixture must produce exactly one thinking agent');
  assert.equal(agents[0].agentID, 'agent_A', 'thinkingAgents must carry the agent identity through');
});

test('rack.update forwards agentID to the panel, not just name and text', () => {
  let spy = spySetEntry();
  try {
    let rack = newRack();
    let buffer = bufferWith([
      { key: 'resp_1', agentID: 'agent_A', name: 'Alpha', thinking: 'reading the map' },
    ]);

    rack.update(thinkingAgents(buffer, SESSION_ID));

    assert.equal(spy.calls.length, 1, 'one thinking agent must produce exactly one setEntry call');
    assert.equal(spy.calls[0].agentID, 'agent_A',
      'the panel must receive the agent identity; without it a brain STOP cannot target this mind');
    assert.equal(spy.calls[0].name, 'Alpha', 'the name must still travel');
    assert.equal(spy.calls[0].text, 'reading the map', 'the thinking text must still travel');
  } finally {
    spy.restore();
  }
});

test('two agents keep their own distinct identities', () => {
  // A single-agent fixture cannot tell "forwards agentID" from "forwards a
  // constant". Two agents make cross-wiring visible.
  let spy = spySetEntry();
  try {
    let rack = newRack();
    let buffer = bufferWith([
      { key: 'resp_1', agentID: 'agent_A', name: 'Alpha', thinking: 'a' },
      { key: 'resp_2', agentID: 'agent_B', name: 'Beta', thinking: 'b' },
    ]);

    rack.update(thinkingAgents(buffer, SESSION_ID));

    let byName = new Map(spy.calls.map((entry) => [ entry.name, entry.agentID ]));
    assert.equal(byName.get('Alpha'), 'agent_A', 'Alpha must keep Alpha identity');
    assert.equal(byName.get('Beta'), 'agent_B', 'Beta must keep Beta identity');
    assert.notEqual(byName.get('Alpha'), byName.get('Beta'),
      'the two brains must not share one identity, or one STOP would hit the wrong mind');
  } finally {
    spy.restore();
  }
});

test('the panel exposes agentID and refreshes when only the identity changes', () => {
  // The panel's early-return compares name and text. If identity were left out
  // of that comparison, a panel reused for a different agent with the same name
  // and identical thinking text would keep pointing at the old agent -- exactly
  // the case where a STOP stops the wrong mind.
  let panel = new KikxThinkingPanel();

  panel.setEntry({ agentID: 'agent_A', name: 'Agent', text: 'same' });
  assert.equal(panel.agentID, 'agent_A', 'the panel must expose the identity it was given');

  panel.setEntry({ agentID: 'agent_B', name: 'Agent', text: 'same' });
  assert.equal(panel.agentID, 'agent_B',
    'an identity change alone must update the panel, even when name and text are identical');
});

test('a panel built without an identity reports an empty one rather than throwing', () => {
  // A brain with no agentID must not crash the rack, and must not invent an ID
  // that a STOP could later target at the wrong mind.
  let panel = new KikxThinkingPanel();
  assert.equal(panel.agentID, '', 'an entry-less panel must report no identity');
  panel.setEntry({ name: 'Agent', text: 'x' });
  assert.equal(panel.agentID, '', 'an entry without agentID must not fabricate one');
});
