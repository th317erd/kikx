'use strict';

// EndTurnToolFrame taxonomy + registry (filter-system §1/S8): the end-turn
// report is an Update message — it belongs to `agent` (it is agent prose) and
// `inbox` (the big-update source), and deliberately NOT to `tools`, despite
// following the `<Name>ToolFrame` naming convention that the path prefilter
// relies on. Solo-Inbox selections must narrow to the two type-decidable
// Update sources instead of the empty list (which rejects every path).

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  frameCategoriesFromType,
  frameTypesForFilters,
} from '../../src/shared/frame-window-filters.mjs';
import { ClassRegistry } from '../../src/core/plugins/class-registry.mjs';
import { registerFrameTypeClasses } from '../../src/core/plugins/core-classes.mjs';
import {
  FrameTypeEndTurn,
  createTypedFrame,
  frameTypeClass,
} from '../../src/core/frames/frame-types/index.mjs';

test('EndTurnToolFrame files under agent + inbox, never tools', () => {
  const categories = frameCategoriesFromType('EndTurnToolFrame');
  assert.deepEqual(categories, [ 'agent', 'inbox' ],
    'agent prose that lands in the Inbox — the tool-frame suffix must not file it under Tools');
  assert.ok(!categories.includes('tools'), 'an end-turn summary is not a tool output');
});

test('AgentProgress keeps agent + inbox (unchanged by the new type)', () => {
  assert.deepEqual(frameCategoriesFromType('AgentProgress'), [ 'agent', 'inbox' ]);
});

test('solo-Inbox narrows to the type-decidable Update sources, not []', () => {
  const types = frameTypesForFilters({
    user: false, agent: false, question: false, inbox: true,
    session: false, tools: false, commands: false, compaction: false,
    deleted: false, read: false, subsessions: false,
  });
  assert.ok(Array.isArray(types), 'a list, not null');
  assert.deepEqual(types, [ 'AgentProgress', 'EndTurnToolFrame' ],
    'inbox membership is decidable from the type — an empty list would reject every frame');
});

test('the agent category narrows to include the end-turn report', () => {
  const types = frameTypesForFilters({
    user: false, agent: true, question: false, inbox: false,
    session: false, tools: false, commands: false, compaction: false,
    deleted: false, read: false, subsessions: false,
  });
  assert.ok(types.includes('EndTurnToolFrame'), 'agent narrowing covers the Update');
  assert.ok(types.includes('AgentMessage'), 'unchanged members stay');
});

test('the frame-type registry knows EndTurnToolFrame as renderable agent prose', () => {
  const registry = new ClassRegistry();
  registerFrameTypeClasses(registry);
  assert.equal(frameTypeClass('EndTurnToolFrame', registry), FrameTypeEndTurn,
    'its own class is registered (not the base fallback)');

  const typed = createTypedFrame({
    id: 'f_end',
    type: 'EndTurnToolFrame',
    content: { text: 'Turn complete: all green.' },
  }, { registry });
  assert.equal(typed.isRenderable(), true, 'it renders in the thread');
  assert.equal(typed.getAlignment(), 'agent', 'aligned as agent output');
  assert.equal(typed.toMessage(), 'Turn complete: all green.');
});
