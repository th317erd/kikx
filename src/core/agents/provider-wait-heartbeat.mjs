'use strict';

// Owner issue #2 (2026-12-12), with a direct line into owner issue #1.
//
// The turn pipeline is `for await (output of runProviderWithRetry(..))`.
// Provider calls can sit pending for their full 600s timeout (measured: this
// morning's "bot looked dead" incident), and during that wait the iterator
// yields NOTHING — so no frames are emitted, the brain-jiggle/busy indicator
// dies, and the client's data clock starves. A starved clock with a fresh live
// frame is exactly what trips the STALE_DATA forced-reconnect branch, so a
// silent provider also manufactures reconnect churn (owner issue #1).
//
// This wrapper keeps the stream "alive" while the provider is silent:
//   * `onWait(elapsedMs)` ticks every intervalMs from CALL time — the ticker
//     is created in the factory, not inside the generator body, because an
//     `async function*` does not run until its first pull (measured: the
//     first implementation ticked 0 times while the consumer was not yet
//     pulling);
//   * when the consumer IS pulling and the provider stays silent, a synthetic
//     phantom beat is yielded into the stream — a transient AgentThinking
//     frame (`hidden: false` so it reaches the thinking rack and the
//     live-frame clock) that the route merges through the exact same
//     mergeProviderFrame path real thinking outputs already use;
//   * `isSubstantiveProviderOutput` treats phantom output as non-substantive,
//     so beats can never disable the mid-stream retry ladder;
//   * elapsed grows across consecutive silent beats (15s, 30s, 45s …): the
//     anchor resets only when a REAL output lands;
//   * the ticker dies in the generator's `finally` on settle, throw, or
//     consumer break, and is unref'd so it can never hold a process open.
//
// Cadence: 15s by default — three heartbeats fit inside the client's 45s
// STALE_DATA window with margin.

export const DEFAULT_WAIT_HEARTBEAT_MS = 15_000;

export function buildProviderWaitBeat({ elapsedMs = 0, id = null } = {}) {
  const seconds = Math.max(1, Math.round(Number(elapsedMs) / 1000) || 1);
  const text = `Still working… ${seconds}s`;
  return {
    type: 'AgentThinking',
    phantom: true,
    hidden: false,
    waitBeat: true,
    elapsedMs: Number(elapsedMs) || 0,
    ...(id ? { id } : {}),
    content: { text },
  };
}

function normalizeInterval(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

export function withProviderWaitHeartbeat(iterator, options = {}) {
  if (!iterator || typeof iterator.next !== 'function')
    throw new TypeError('withProviderWaitHeartbeat requires an async iterator');

  const intervalMs = normalizeInterval(options.intervalMs ?? DEFAULT_WAIT_HEARTBEAT_MS);
  const onWait = typeof options.onWait === 'function' ? options.onWait : null;

  if (intervalMs === 0)
    return passthrough(iterator);

  // Started HERE (factory scope) so the clock runs from call time even when
  // the consumer has not pulled yet.
  let anchor = Date.now();
  let settled = false;
  const ticker = setInterval(() => {
    if (settled)
      return;
    const elapsed = Date.now() - anchor;
    try {
      onWait?.(elapsed);
    } catch {
      // A reporting failure must never be able to kill a real turn.
    }
  }, intervalMs);
  ticker.unref?.();

  const stopTicker = () => {
    settled = true;
    clearInterval(ticker);
  };

  const gen = (async function* () {
    let pending = null;
    try {
      for (;;) {
        if (!pending)
          pending = iterator.next();

        // Race the in-flight next() against ONE beat window. The pending
        // promise survives a beat win (it is never abandoned, and a second
        // next() is never issued concurrently — the async-iterator protocol
        // forbids it).
        let beatTimer = null;
        const beatWindow = new Promise((resolve) => {
          beatTimer = setTimeout(() => resolve(true), intervalMs);
          beatTimer.unref?.();
        });

        let winner;
        try {
          winner = await Promise.race([
            pending.then(
              (result) => ({ kind: 'output', result }),
              // Errors travel as values so a losing race never strands an
              // unhandled rejection while the consumer is between pulls.
              (error) => ({ kind: 'error', error }),
            ),
            beatWindow.then(() => ({ kind: 'beat' })),
          ]);
        } finally {
          clearTimeout(beatTimer);
        }

        if (winner.kind === 'error') {
          pending = null;
          throw winner.error;
        }

        if (winner.kind === 'output') {
          pending = null;
          if (winner.result.done)
            return winner.result.value;
          // A real provider output just arrived: the wait clock restarts.
          anchor = Date.now();
          yield winner.result.value;
          continue;
        }

        // Beat window expired with no provider output: surface a phantom
        // busy frame, then immediately re-arm around the SAME pending next().
        // The anchor is NOT reset: elapsed must grow across consecutive
        // silent beats — it measures time since the last REAL output.
        yield buildProviderWaitBeat({ elapsedMs: Date.now() - anchor });
      }
    } finally {
      stopTicker();
      // Belt: if the consumer broke out mid-flight, keep a late rejection of
      // the abandoned next() from surfacing as an unhandled rejection.
      pending?.catch?.(() => {});
    }
  })();

  // Deliberately NOT primed: an eager gen.next() would resolve with (and
  // discard) the first yielded value — in the route's 15s-cadence tests that
  // swallowed the provider's first AgentThinking output. The ticker already
  // runs from factory time (the original bug this fixes), and the generator's
  // finally is armed the moment any consumer pulls or breaks — the route's
  // inline for-await always does. A caller that never iterates must call
  // .return() to stop the (unref'd) ticker; production never constructs the
  // wrapper outside a for-await.
  return gen;
}

async function* passthrough(iterator) {
  yield* iterator;
}
