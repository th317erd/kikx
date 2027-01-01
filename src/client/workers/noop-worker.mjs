'use strict';

// P1-A module-worker smoke fixture: a dependency-free echo worker proving the
// worker-client envelope round-trip and module-worker import path before real
// runtime/content workers land. Ignores control frames (cancel) and malformed
// messages; never touches DOM or app state.
self.addEventListener('message', (event) => {
  let message = event?.data;
  if (!message || typeof message !== 'object' || message.v !== 1 || message.kind !== 'request')
    return;

  self.postMessage({
    v: 1,
    kind: 'response',
    id: message.id ?? null,
    type: typeof message.type === 'string' ? message.type : '',
    key: typeof message.key === 'string' ? message.key : '',
    revision: Number.isFinite(message.revision) ? message.revision : 0,
    epoch: Number.isFinite(message.epoch) ? message.epoch : 0,
    priority: Number.isFinite(message.priority) ? message.priority : 0,
    payload: message.payload ?? null,
  });
});
