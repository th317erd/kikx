'use strict';

import { fileURLToPath } from 'node:url';

// Live-browser verification of e5c8fd79 (SSE reconnect catch-up).
//
// WHAT THE COMMIT CLAIMS
//   "resyncAfterRuntimeEventsReconnect is now flag-tracked: success clears
//    _runtimeEventsResyncNeeded, FAILURE sets it ... noteRuntimeEvent retries a
//    flagged catch-up on the first proof of life."
//
// WHAT WOULD NOT BE EVIDENCE
//   "Drop the stream, does the UI catch up?" already passed before the fix: a
//   *successful* re-open resynced then too. The claim is narrow — it is about a
//   catch-up that FAILS. So the probe injects a transient failure into exactly
//   the fetch that can propagate one (the frames fetch; loadSessions swallows
//   its own errors and never reaches the resync's catch).
//
// HOW THE DROP IS PRODUCED (honest about the method)
//   page.setOfflineMode() was measured useless here: the SSE stream stays
//   readyState OPEN with no traffic, so nothing drops and no reopen happens.
//   Instead the probe closes the live EventSource and dispatches the `error`
//   event a real server-side close produces. That is the exact browser-observable
//   state the product's CLOSED branch is written for, and it is the branch this
//   commit touched. It is a simulated close, not a physical network cut.
//
// SEQUENCE (one cycle)
//   1. arm the frames fetch to fail once
//   2. close the stream; add a frame to the server with NO event emitted
//      (models an event the client missed while down — there is no replay buffer)
//   3. stream reconnects -> reopen -> catch-up runs -> fetch throws -> flag must stay set
//   4. one live event -> fixed tree retries the catch-up and the frame appears,
//      pre-fix tree does nothing and the frame stays missing
//   5. control cycle repeats with NO injected failure: both trees must catch up
//
// Usage:
//   node scripts/probes/sse-reconnect-live-probe.mjs            # this checkout
//   node scripts/probes/sse-reconnect-live-probe.mjs <repoRoot> # another tree
//
// Exit 0 = fix demonstrated, 1 = not demonstrated, 2 = probe error.
// Not part of any test lane: it asserts a specific behaviour that an owner may
// legitimately alter, so it is evidence to run on demand, not a gate. Run it
// against the commit before the fix to see the negative control.

const ROOT = process.argv[2]
  || fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/, '');

const STARTED_AT = Date.now();
const log = (...args) =>
  console.error(`[probe +${((Date.now() - STARTED_AT) / 1000).toFixed(1)}s]`, ...args);

const { startStagehandUIServer, findChromeExecutable } = await import(
  `${ROOT}/spec/ui/stagehand/stagehand-test-utils.mjs`
);
const { createRequire } = await import('node:module');
const puppeteer = createRequire(`${ROOT}/package.json`)('puppeteer-core');

const SESSION_ID = 'session_1';
const MISSED_FRAME_ID = 'frame_missed_during_outage';

function makeFrame(id, order, text) {
  let stamp = 1781035260000000 + (order * 1000000);
  return {
    id,
    type: 'UserMessage',
    sessionID: SESSION_ID,
    interactionID: `interaction_${id}`,
    authorType: 'user',
    authorID: 'probe-user',
    authorDisplayName: 'User',
    hidden: false,
    deleted: false,
    order,
    createdAt: stamp,
    updatedAt: stamp,
    timestamp: stamp,
    content: { text },
  };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function readState(page) {
  return await page.evaluate(() => {
    let app = document.querySelector('kikx-app');
    return {
      connectionStatus: app?._state?.connectionStatus ?? null,
      resyncNeeded: app?._runtimeEventsResyncNeeded === true,
      resyncInFlight: app?._runtimeEventsResyncInFlight === true,
      openedOnce: app?._runtimeEventsOpenedOnce === true,
      attemptedRung: app?._runtimeEventsAttemptedRung ?? null,
      esReadyState: app?._eventSource?.readyState ?? null,
      esInstanceCount: (window.__esInstances || []).length,
      domFrameIDs: Array.from(document.querySelectorAll('kikx-frame-item'))
        .map((node) => node.getAttribute('data-frame-id')),
      hasMissedFrame: !!document.querySelector(
        'kikx-frame-item[data-frame-id="frame_missed_during_outage"]',
      ),
    };
  });
}

async function waitFor(page, predicateFn, arg, timeout, label) {
  try {
    await page.waitForFunction(predicateFn, { timeout, polling: 100 }, arg);
    return true;
  } catch {
    log(`  (timed out waiting for: ${label})`);
    return false;
  }
}

async function main() {
  let chromePath = findChromeExecutable();
  if (!chromePath)
    throw new Error('no Chrome executable found');

  let fixture = await startStagehandUIServer({
    sessions: [ { id: SESSION_ID, title: 'Reconnect Probe', messageCount: 3 } ],
    agents: [ { id: 'agent_probe', name: 'Probe Agent', pluginID: 'test-agent', enabled: true } ],
  });

  let runtime = fixture.frameRuntime;
  runtime.framesBySessionID.set(SESSION_ID, [
    makeFrame('frame_1', 1, 'First frame.'),
    makeFrame('frame_2', 2, 'Second frame.'),
    makeFrame('frame_3', 3, 'Third frame.'),
  ]);

  let browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: 'new',
    args: [ '--no-sandbox', '--disable-setuid-sandbox' ],
  });

  // Instrument every EventSource the app creates, so a reconnect can be *seen*
  // (a new instance) instead of inferred from a status label that may never move.
  const instrument = () => {
    window.__esInstances = [];
    let Native = window.EventSource;
    function Tracked(...args) {
      let source = new Native(...args);
      window.__esInstances.push(source);
      window.__currentES = source;
      return source;
    }
    Tracked.prototype = Native.prototype;
    Object.setPrototypeOf(Tracked, Native);
    window.EventSource = Tracked;
  };

  try {
    let page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.evaluateOnNewDocument(() => {
      sessionStorage.setItem('kikx.auth.session', JSON.stringify({
        token: 'puppeteer-test-token',
        refresh_token: 'puppeteer-test-refresh',
      }));
    });
    await page.evaluateOnNewDocument(instrument);

    await page.goto(`${fixture.baseURL}/?view=thread`, {
      waitUntil: 'domcontentloaded',
      timeout: 20000,
    });
    await waitFor(
      page,
      () => document.querySelector('kikx-app')?._state?.connectionStatus === 'Connected',
      null, 20000, 'initial Connected',
    );
    await waitFor(
      page,
      (id) => !!document.querySelector(`kikx-frame-item[data-frame-id="${id}"]`),
      'frame_3', 10000, 'initial frame_3 render',
    );

    let initial = await readState(page);
    log('initial:', JSON.stringify({
      conn: initial.connectionStatus,
      frames: initial.domFrameIDs,
      es: initial.esReadyState,
      instances: initial.esInstanceCount,
    }));
    if (!initial.domFrameIDs.includes('frame_3'))
      throw new Error(`initial render did not show frame_3: ${JSON.stringify(initial.domFrameIDs)}`);
    if (initial.esReadyState !== 1)
      throw new Error(`SSE stream is not OPEN at baseline: readyState=${initial.esReadyState}`);

    async function cycle({ label, injectFailure }) {
      let out = { label, injectFailure };
      log(`${label}: starting`);

      let originalListFrameWindow = runtime.listFrameWindow.bind(runtime);
      let injected = 0;
      let fetchCalls = 0;
      runtime.listFrameWindow = async (...args) => {
        fetchCalls++;
        if (injectFailure && injected === 0) {
          injected++;
          let error = new Error(`Injected transient catch-up failure (${label})`);
          error.status = 500;
          throw error;
        }
        return await originalListFrameWindow(...args);
      };

      try {
        let before = await readState(page);
        let previousInstances = before.esInstanceCount;

        // A frame that appears while the client is down. No SSE emit: the server
        // keeps no replay buffer, so a missed frame is exactly this.
        let existing = runtime.framesBySessionID.get(SESSION_ID) || [];
        runtime.framesBySessionID.set(SESSION_ID, [
          ...existing.filter((frame) => frame.id !== MISSED_FRAME_ID),
          makeFrame(MISSED_FRAME_ID, existing.length + 1, 'Missed while the stream was down.'),
        ]);

        // Drop the stream the way a server-side close does: readyState CLOSED,
        // then the `error` the browser fires for that state.
        await page.evaluate(() => {
          try { window.__currentES?.close(); } catch { /* already closed */ }
          try { window.__currentES?.dispatchEvent(new Event('error')); } catch { /* no listeners */ }
        });
        out.afterDrop = await readState(page);
        log(`${label}: dropped -> readyState=${out.afterDrop.esReadyState} ` +
            `needed=${out.afterDrop.resyncNeeded} rung=${out.afterDrop.attemptedRung} ` +
            `conn=${out.afterDrop.connectionStatus}`);

        // Reconnect is scheduled on the ladder (~1s rung), so wait for a NEW
        // EventSource instance to be OPEN — proof the stream really came back.
        out.reconnected = await waitFor(
          page,
          (prev) => (window.__esInstances || []).length > prev
            && window.__currentES?.readyState === 1
            && document.querySelector('kikx-app')?._state?.connectionStatus === 'Connected',
          previousInstances, 25000, `${label} reconnect open`,
        );
        log(`${label}: reconnected=${out.reconnected}`);

        // Let the catch-up run (and fail, when armed).
        await delay(2500);
        out.afterReopen = await readState(page);
        out.injectedFailures = injected;
        out.catchUpFetchCalls = fetchCalls;
        log(`${label}: after catch-up -> needed=${out.afterReopen.resyncNeeded} ` +
            `hidden=${!out.afterReopen.hasMissedFrame} injected=${injected} ` +
            `fetchCalls=${fetchCalls}`);

        // The moment the fix claims to retry on: one live event.
        runtime.emitEvent('commit', {
          sessionID: SESSION_ID,
          commit: { id: `probe_commit_${label}`, order: 900 },
          frames: [],
        });
        out.appearedAfterLiveEvent = await waitFor(
          page,
          (id) => !!document.querySelector(`kikx-frame-item[data-frame-id="${id}"]`),
          MISSED_FRAME_ID, 10000, `${label} missed frame after live event`,
        );
        out.afterLiveEvent = await readState(page);
        log(`${label}: missed frame appeared after live event = ${out.appearedAfterLiveEvent}`);
        return out;
      } finally {
        runtime.listFrameWindow = originalListFrameWindow;
      }
    }

    let withFailure = await cycle({ label: 'catchup-fails', injectFailure: true });

    // Reset the missed frame so the control measures a fresh one.
    let frames = runtime.framesBySessionID.get(SESSION_ID) || [];
    runtime.framesBySessionID.set(
      SESSION_ID,
      frames.filter((frame) => frame.id !== MISSED_FRAME_ID),
    );
    await page.evaluate((id) => {
      document.querySelector(`kikx-frame-item[data-frame-id="${id}"]`)?.remove();
    }, MISSED_FRAME_ID);

    let control = await cycle({ label: 'catchup-succeeds', injectFailure: false });

    let verdict = {
      controlCatchesUp: control.appearedAfterLiveEvent === true,
      failureInjected: withFailure.injectedFailures === 1,
      failureLeftFlagSet: withFailure.afterReopen?.resyncNeeded === true,
      missedFrameHiddenAfterFailedCatchUp: withFailure.afterReopen?.hasMissedFrame === false,
      recoversOnNextLiveEvent: withFailure.appearedAfterLiveEvent === true,
    };

    let report = {
      repoRoot: ROOT,
      chromePath,
      baseURL: fixture.baseURL,
      dropMethod: 'EventSource.close() + synthetic error event (server-close semantics)',
      initial,
      withFailure,
      control,
      verdict,
    };
    console.log(JSON.stringify(report, null, 2));

    console.log('\n=== VERDICT ===');
    let row = (name, ok) => console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
    row('control: a clean reconnect catches up (harness can detect a missed frame)',
      verdict.controlCatchesUp);
    row('the injected catch-up failure actually fired', verdict.failureInjected);
    row('after that failure the resync stays flagged', verdict.failureLeftFlagSet);
    row('the missed frame is still missing right after the failed catch-up',
      verdict.missedFrameHiddenAfterFailedCatchUp);
    row('the next live event retries and recovers it', verdict.recoversOnNextLiveEvent);

    let fixed = verdict.controlCatchesUp && verdict.failureInjected && verdict.recoversOnNextLiveEvent;
    console.log(`\nFIX ${fixed ? 'DEMONSTRATED' : 'NOT DEMONSTRATED'} on ${ROOT}`);
    process.exitCode = fixed ? 0 : 1;
  } finally {
    await browser.close().catch(() => {});
    await fixture.close().catch(() => {});
  }
}

main().catch((error) => {
  console.error('PROBE ERROR:', error?.stack || error);
  process.exitCode = 2;
});
