# SSE reconnect catch-up (`e5c8fd79`) — live-browser verification

**Status:** completed verification record (current evidence for `e5c8fd79`)
**Date:** 2026-12-01
**Subject commit:** `e5c8fd79` fix(sse): reliable reconnect catch-up + release the reconnect rung
**Verified at:** `da43dd43` (worktree clean)
**Probe:** `scripts/probes/sse-reconnect-live-probe.mjs`
**Verdict:** the fix's claim is **demonstrated in a real browser**. Its negative
control fails, which is what makes that a measurement rather than a pass.

## Why this probe exists

`e5c8fd79` already carried 12 passing simulated unit tests. Those tests drive
`resyncAfterRuntimeEventsReconnect` and `noteRuntimeEvent` as plain functions
with a fake `app`; they cannot show that a *browser* recovers a frame it missed
while the stream was down. That is the gap this probes.

## What the commit claims, narrowed

The commit message makes three claims. Only the first two are behaviourally
distinguishable from the parent commit in a browser:

1. **Catch-up is flag-tracked.** A *successful* resync clears
   `_runtimeEventsResyncNeeded`; a **failed** resync sets it (it was one-shot
   before).
2. **Retry on proof of life.** `noteRuntimeEvent` retries a flagged catch-up on
   the first live event, because liveness is exactly when a backfill can work.
3. **Rung release.** `onRuntimeEventsOpen` clears `_runtimeEventsAttemptedRung`
   so the next outage can restart the ladder. Observable, but not part of the
   "did the user get their missed frames" question; recorded below only as a
   side observation.

The naive test — "drop the stream, does the UI catch up?" — **would not have
been evidence**, because a successful re-open already resynced before this
commit. The claim is specifically about a catch-up that *fails*. So the probe
injects one transient failure into the only fetch that can propagate one.

## Method

Fixture: the project's own `startStagehandUIServer` plus real Chrome
(`/opt/google/chrome/chrome`) via `puppeteer-core`, both already used by the
`spec/ui/puppeteer` lane. The page is a real `kikx-app` with a live
`/api/v1/events` stream, seeded with three frames.

The probe runs the **same script** against two trees:

* **current** — `/home/wyatt/Projects/kikx-workspace/kikx2` at `da43dd43`
* **parent** — `git archive 1fda8226 | tar -x` into `/tmp/zav-sse/prefix`
  (confirmed to contain no `_runtimeEventsResyncNeeded` at all)

### Two measurement corrections made while building it

Both were my own probe defects, fixed before any verdict was trusted:

* **`page.setOfflineMode()` does not drop an idle SSE stream.** Measured: the
  stream stayed `readyState: 1` (OPEN) with no traffic for 8s offline, so no
  drop, no reopen, no catch-up. Any verdict from that setup would have been
  measuring nothing. The probe instead closes the live `EventSource` and
  dispatches the `error` a server-side close produces — the exact
  browser-observable state the `CLOSED` branch is written for. This is a
  simulated close, not a physical network cut; the limitation is stated rather
  than papered over.
* **`loadSessions()` swallows its own errors.** It try/catches internally and
  only sets a status string, so a session-list failure never reaches the
  resync's `catch` and could never drive the failure branch. Only `loadFrames()`
  rethrows. The injection was moved there, and `catchUpFetchCalls` in the output
  proves the fetch ran.

### Sequence per cycle

1. arm the frames fetch to throw once
2. close the stream; add a frame server-side with **no** event emitted (the
   server keeps no replay buffer, so this is exactly a missed frame)
3. wait for a **new** `EventSource` instance to reach OPEN — proof of reconnect
4. observe whether the missed frame appeared
5. emit one live `commit` and observe again

## Results

### Current tree — `da43dd43`

```
drop      -> readyState=2 needed=true  conn=Disconnected
reconnect -> new EventSource OPEN (instances 1 -> 2)
catch-up  -> fetch threw (injected=1, fetchCalls=1); needed stays true; frame absent
live event-> frame_missed_during_outage appears; needed clears
```

```
PASS  control: a clean reconnect catches up (harness can detect a missed frame)
PASS  the injected catch-up failure actually fired
PASS  after that failure the resync stays flagged
PASS  the missed frame is still missing right after the failed catch-up
PASS  the next live event retries and recovers it
FIX DEMONSTRATED
```

### Parent tree — `1fda8226` (negative control)

```
drop      -> readyState=2 needed=false (no such flag exists)
reconnect -> new EventSource OPEN
catch-up  -> fetch threw (injected=1, fetchCalls=1); no flag to set; frame absent
live event-> frame NEVER appears (waited the full 10s)
```

```
PASS  control: a clean reconnect catches up
PASS  the injected catch-up failure actually fired
FAIL  after that failure the resync stays flagged   (no flag exists pre-fix)
PASS  the missed frame is still missing right after the failed catch-up
FAIL  the next live event retries and recovers it
FIX NOT DEMONSTRATED
```

**The discriminating pair:** with a failed catch-up, the parent tree never
recovers the missed frame and the fixed tree always does. Both trees pass the
control cycle (clean reconnect catches up), which proves the harness can see a
missed frame and that the difference is the fix, not the fixture.

### Side observation on claim 3 (not gated)

`afterReopen.attemptedRung` was `null` on the fixed tree and `0` on the parent —
consistent with the rung claim, but **not** exercised to a second outage, so the
"does manual reconnect work a second time" part is **unverified**, not confirmed.

## Honest limits

* The drop is a simulated `EventSource.close()` + `error`, not a physical
  network cut, proxy 502, or laptop sleep. The half-open-`OPEN` case — the
  commit itself says this is *not* claimed fixed and self-heals only at the 90s
  stale window — was not measured.
* Chrome only. The client is an `EventSource` consumer, so this is low risk, but
  it is a single-browser measurement.
* The catch-up failure was injected, not earned from a real transient network
  error. This is the only way to hit that branch deterministically.
* Not run: the full unit lane this turn (last full run 3780 executed / 3812
  registered / 32 skipped / 0 fail at an earlier HEAD).

## Re-running

```
node scripts/probes/sse-reconnect-live-probe.mjs            # this checkout
node scripts/probes/sse-reconnect-live-probe.mjs <repoRoot> # another tree
```

Exit `0` = fix demonstrated, `1` = not demonstrated, `2` = probe error. It is
**not registered in any test lane**: it asserts a specific behaviour an owner may
legitimately change, so it is on-demand evidence, not a gate. To reproduce the
negative control, point it at a checkout or archive of `e5c8fd79^`.
