'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';

import { isSubstantiveProviderOutput } from '../../../src/core/agents/provider-retry.mjs';
import { withProviderWaitHeartbeat } from '../../../src/core/agents/provider-wait-heartbeat.mjs';

// Owner issue #2 (2026-12-12): the bot's busy indicator vanishes while the
// provider call sits pending — `for await (output of runProviderWithRetry(..))`
// yields NOTHING for up to the provider's 600s timeout, so no frames are
// emitted, the brain-jiggle dies, and the client's data clock starves (which
// also trips the STALE_DATA forced-reconnect branch — owner issue #1).
// The wrapper must tick wait-beats at cadence for as long as the underlying
// iterator produces nothing, inject synthetic phantom beats into the stream
// when the consumer is pulling, and be completely transparent otherwise.

function gatedProvider() {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  async function* gen() {
    await gate;
    yield { type: 'AgentMessageDelta', content: { delta: 'hi' } };
    yield { type: 'Done', content: { status: 'complete' } };
  }
  return { gen, release };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function collect(iterator, limit = 50) {
  const out = [];
  for await (const item of iterator) {
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

const real = (items) => items.filter((o) => o.phantom !== true);

test('onWait ticks at cadence while the provider is silent, and real outputs pass through', async () => {
  const { gen, release } = gatedProvider();
  const beats = [];
  const iterator = withProviderWaitHeartbeat(gen(), {
    intervalMs: 5,
    onWait: (elapsedMs) => { beats.push(elapsedMs); },
  });

  // Consumer is NOT pulling during this window: onWait must still tick
  // (ticker lives in the factory — the generator body has not even started).
  await sleep(26);
  assert.ok(beats.length >= 2, `expected >=2 onWait ticks, got ${beats.length}`);
  assert.ok(beats[0] >= 3, `first tick should carry real elapsed, got ${beats[0]}`);

  release();
  const got = await collect(iterator);
  assert.equal(real(got).length, 2, 'real provider outputs pass through untouched');
  assert.equal(real(got)[0].type, 'AgentMessageDelta');
  assert.equal(real(got)[1].type, 'Done');
});

test('stream beats appear while pulling, are phantom + rack-visible, and NEVER substantive', async () => {
  const { gen, release } = gatedProvider();
  const iterator = withProviderWaitHeartbeat(gen(), { intervalMs: 5 });

  const seen = [];
  const pull = (async () => {
    for await (const output of iterator) {
      seen.push(output);
      // Pull until BOTH real outputs have landed (safety cap at 10):
      // stopping at a raw count could break out on beats alone and never
      // reach the provider outputs.
      if (real(seen).length >= 2 || seen.length >= 10) break;
    }
  })();

  await sleep(26); // provider still silent: beats must have been yielded
  release();
  await pull;

  const beat = seen.find((o) => o.phantom === true);
  assert.ok(beat, `a synthetic wait beat must appear in the stream (saw: ${seen.map((o) => o.type).join(',')})`);
  assert.equal(beat.hidden, false, 'beats must reach the thinking rack and the live-frame clock');
  assert.equal(isSubstantiveProviderOutput(beat), false, 'beats must not disable mid-stream retry');
  assert.equal(real(seen)[0].type, 'AgentMessageDelta', 'real outputs stay in order after the beats');
});

test('beats stop and the timer is cleared once the iterator settles', async () => {
  const { gen, release } = gatedProvider();
  let beatCount = 0;
  const iterator = withProviderWaitHeartbeat(gen(), {
    intervalMs: 5,
    onWait: () => { beatCount += 1; },
  });
  release();
  await collect(iterator);
  const frozen = beatCount;
  await sleep(30);
  assert.equal(beatCount, frozen, 'no beats may fire after the iterator settles (no leaked timer)');
});

test('an iterator error propagates and still clears the timer', async () => {
  let beatCount = 0;
  async function* failing() {
    yield { type: 'AgentThinking', content: { text: 'x' } };
    throw new Error('provider exploded');
  }
  const iterator = withProviderWaitHeartbeat(failing(), {
    intervalMs: 5,
    onWait: () => { beatCount += 1; },
  });

  await assert.rejects(
    async () => { await collect(iterator); },
    /provider exploded/,
  );
  const frozen = beatCount;
  await sleep(30);
  assert.equal(beatCount, frozen, 'timer must be cleared when the iterator throws');
});

test('transparent when no heartbeat is configured (intervalMs 0)', async () => {
  const { gen, release } = gatedProvider();
  let called = 0;
  release();
  const got = await collect(withProviderWaitHeartbeat(gen(), {
    intervalMs: 0,
    onWait: () => { called += 1; },
  }));
  assert.equal(got.length, 2);
  assert.equal(called, 0);
});
