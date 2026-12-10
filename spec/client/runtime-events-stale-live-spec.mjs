'use strict';

// Owner live bug, root-caused 2026-12-09: N AgentMessages left at
// content.status 'streaming' forever make hasLiveFrames() permanently true,
// so branch 3 of the watchdog force-reconnects a HEALTHY stream (heartbeats
// flowing) every STALE_DATA_MS — and every reconnect runs onRuntimeEventsOpen's
// full resync = the flash loop (proven timeline: shell transplant -> full
// /frames refetch -> bottom snap every ~58s). A frame that stopped updating
// long ago is not evidence the subscription is starved; only a FRESH live
// frame is.

import assert from 'node:assert/strict';
import test from 'node:test';

import { checkRuntimeEventsConnection } from '../../src/client/components/runtime-events-connection.mjs';

const OPEN = 1;

function makeApp({ frames, ageDataMs, ageEventMs = 1000, now = 1_000_000 }) {
  return {
    isConnected: true,
    _eventSource: { readyState: OPEN },
    _runtimeEventsLastDataAt: now - ageDataMs,
    _runtimeEventsLastEventAt: now - ageEventMs,
    _runtimeEventsConnectingSince: null,
    _state: { framesBySessionID: { s1: frames }, connectionStatus: 'Connected', connectionStatusKind: 'ok' },
    _setFrameWindowStartFrameID: undefined,
  };
}

function streamingFrame(updatedAt) {
  return { id: 'f1', type: 'AgentMessage', hidden: false, deleted: false, updatedAt, content: { status: 'streaming', text: 'x' } };
}

test('a STALE streaming frame (never finished) must NOT force a reconnect of a healthy stream', () => {
  // Heartbeats keep flowing (ageEvent small), no data for >45s, but the only
  // "live" frame stopped updating 10 minutes ago — it is stranded, not starved.
  const now = 1_000_000;
  const app = makeApp({ frames: [streamingFrame(now - 600_000)], ageDataMs: 60_000, ageEventMs: 5_000, now });

  const reconnected = checkRuntimeEventsConnection(app, now);

  assert.equal(reconnected, false, 'the watchdog must leave a healthy stream alone');
  assert.equal(app._state.connectionStatus, 'Connected', 'no Reconnecting flash for a stranded frame');
});

test('a FRESH streaming frame with 45s+ of no data still forces the reconnect (intent preserved)', () => {
  const now = 1_000_000;
  const app = makeApp({ frames: [streamingFrame(now - 5_000)], ageDataMs: 60_000, ageEventMs: 50_000, now });

  const reconnected = checkRuntimeEventsConnection(app, now);

  assert.equal(reconnected, true, 'an actively-updating frame starved of data = the real subscription-dead case');
});

test('no live frames + heartbeats flowing = no reconnect regardless of data age', () => {
  const now = 1_000_000;
  const app = makeApp({ frames: [], ageDataMs: 120_000, ageEventMs: 2_000, now });

  assert.equal(checkRuntimeEventsConnection(app, now), false, 'heartbeats are health');
});
