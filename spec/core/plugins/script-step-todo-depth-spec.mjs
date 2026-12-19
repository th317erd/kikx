'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { countCompletedTodos } from '../../../src/core/plugins/script-step-tool.mjs';

// With child todos (hierarchy, 2026-12-19), the stall guard must see accepted
// work at any depth — otherwise completing only child todos looks like zero
// progress and the guard fires a false stall.
test('stall-guard acceptance counts completed todos at every nesting depth', () => {
  let items = [
    {
      id: 'a',
      status: 'pending',
      children: [
        { id: 'a1', status: 'complete', children: [] },
        { id: 'a2', status: 'pending', children: [ { id: 'a2x', status: 'complete', children: [] } ] },
      ],
    },
    { id: 'b', status: 'complete', children: [] },
  ];

  assert.equal(countCompletedTodos(items), 3);
  assert.equal(countCompletedTodos([]), 0);
  assert.equal(countCompletedTodos(null), 0);
});
