'use strict';

// P6 instrumentation (owner request): ONE greppable channel for everything
// the script-execution layer decides, so the behavior is verifiable in
// real time:
//
//   journalctl --user -u kikx-dev2-run.service -f | grep script-exec
//
// Line shape: [script-exec] <event> <compact json>. Deliberately console-
// based (lands in the service journal where every other [kikx] signal
// already goes) and best-effort — logging must never break execution.

export function logScriptExec(event, detail = {}) {
  try {
    console.log(`[script-exec] ${event} ${JSON.stringify(detail)}`);
  } catch (_error) {
    // Instrumentation is advisory by contract.
  }
}
