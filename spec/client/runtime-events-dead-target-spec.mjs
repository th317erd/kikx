'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';

import { onRuntimeEventsError } from '../../src/client/components/runtime-events-connection.mjs';

// Gecko dead-wrapper guard. A late `error` event from an EventSource whose
// native object was already collected throws on ANY property access —
// including `event.target`, which the stale-source identity guard reads first.
// That throw escapes the listener straight into window.onerror, which is what
// filled the owner's error panel with `window.onerror: can't access dead
// object` (screenshot 2026-12-12 18:36). The handler must contain it.
test('a throwing event.target (dead Gecko wrapper) never escapes the handler', () => {
  const app = { _state: {} };
  const event = {
    get target() {
      throw new Error("can't access dead object");
    },
  };

  assert.doesNotThrow(() => onRuntimeEventsError(app, event));
});

test('a readable foreign target still short-circuits without touching the source', () => {
  let readyStateReads = 0;
  const app = {
    _state: {},
    _eventSource: {
      get readyState() {
        readyStateReads += 1;
        return 1;
      },
    },
  };
  const event = { target: {} };

  onRuntimeEventsError(app, event);
  assert.equal(readyStateReads, 0);
});
