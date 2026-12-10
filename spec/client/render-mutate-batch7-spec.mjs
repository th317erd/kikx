'use strict';

// RENDER-MUTATE CAMPAIGN — batch 7 (owner order: every component, every
// mutation): the thinking rack/panel and tool-call frames.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { installDom } = await import('./support/mini-dom.mjs');
installDom();

const { snapshot, assertPersisted } = await import('./render-mutate-support.mjs');
await import('../../src/client/components/kikx-thinking-rack.mjs');
await import('../../src/client/components/tool-renderers/kikx-tool-call-frame.mjs');

// ---------------- thinking rack/panel ------------------------------------

function mountRack(agents = [{ id: 'a1', agentID: 'agent_a', name: 'Zav', text: 'thinking about it' }]) {
  const rack = document.createElement('kikx-thinking-rack');
  document.body.appendChild(rack);
  rack.configure({ app: null });
  rack.update(agents);
  return rack;
}

test('rack mutate: one agent\'s thinking text updates IN PLACE (panel identity kept)', () => {
  const rack = mountRack();
  const panel = rack.querySelector('kikx-thinking-panel');
  assert.ok(panel, 'precondition: panel rendered');
  const before = snapshot(rack);

  rack.update([{ id: 'a1', agentID: 'agent_a', name: 'Zav', text: 'a completely different thought' }]);  // THE mutation

  assertPersisted(before, snapshot(rack), { label: 'rack text update' });
});

test('rack mutate: a NEW agent arriving keeps the existing panel identity', () => {
  const rack = mountRack();
  const panel = rack.querySelector('kikx-thinking-panel');
  assert.ok(panel, 'precondition: panel rendered');
  const before = snapshot(rack);

  rack.update([
    { id: 'a1', agentID: 'agent_a', name: 'Zav', text: 'thinking about it' },
    { id: 'a2', agentID: 'agent_b', name: 'Marie', text: 'also thinking' },
  ]);                                                            // THE mutation

  const after = snapshot(rack);
  assertPersisted(before, after, { label: 'rack sibling add' });
  assert.equal(rack.querySelectorAll('kikx-thinking-panel').length >= 1, true, 'panels present');
});

test('rack mutate: an agent going idle removes ONLY its own panel (survivor identity + shell kept)', () => {
  const rack = mountRack([
    { id: 'a1', agentID: 'agent_a', name: 'Zav', text: 'thinking about it' },
    { id: 'a2', agentID: 'agent_b', name: 'Marie', text: 'also thinking' },
  ]);
  const survivor = rack.querySelector('kikx-thinking-panel');
  assert.ok(survivor, 'precondition: first panel rendered');
  const survivorBefore = snapshot(survivor);
  const shellBefore = rack;

  rack.update([{ id: 'a1', agentID: 'agent_a', name: 'Zav', text: 'done' }]);  // THE mutation (b goes away)

  const survivorAfter = rack.querySelector('kikx-thinking-panel');
  assert.equal(survivorAfter, survivor, 'the SURVIVING agent keeps its panel node');
  assertPersisted(survivorBefore, snapshot(survivor), { label: 'rack shrink survivor' });
  assert.equal(rack, shellBefore, 'the rack shell itself is untouched');
  assert.equal(rack.querySelectorAll('kikx-thinking-panel').length, 1, 'exactly the departed panel left');
});

// ---------------- tool-call frame -----------------------------------------

function toolFrame(overrides = {}) {
  return {
    id: 't1', type: 'ToolCall', sessionID: 's1',
    content: { toolName: 'exec', command: 'ls -la', text: 'file1\nfile2' },
    status: 'running', read_at: 0, hidden: false, deleted: false,
    ...overrides,
  };
}

function mountTool(frame) {
  const el = document.createElement('kikx-tool-call-frame');
  document.body.appendChild(el);
  el.updateFrame(frame, {});
  return el;
}

test('tool frame mutate: output text change patches in place', () => {
  const el = mountTool(toolFrame());
  const before = snapshot(el);

  el.updateFrame(toolFrame({ content: { toolName: 'exec', command: 'ls -la', text: 'file1\nfile3\nfile4' } }), {});

  assertPersisted(before, snapshot(el), { label: 'tool output' });
});

test('tool frame mutate: status running->done keeps identity', () => {
  const el = mountTool(toolFrame());
  const before = snapshot(el);

  el.updateFrame(toolFrame({ status: 'done' }), {});

  assertPersisted(before, snapshot(el), { label: 'tool status' });
});

test('tool frame mutate: no-op refresh changes nothing', () => {
  const el = mountTool(toolFrame());
  const before = snapshot(el);

  el.updateFrame(toolFrame(), {});

  assertPersisted(before, snapshot(el), { label: 'tool no-op' });
});
