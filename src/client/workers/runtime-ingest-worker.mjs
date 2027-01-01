'use strict';

// P1-B runtime-ingest module worker: owns EventSource + SSE parse/route/coalesce
// and posts bounded batches/status to main. Main keeps state, scope gate,
// typing deferral, and DOM apply.
import { createRuntimeIngestService } from '../lib/runtime-ingest-service.mjs';

const service = createRuntimeIngestService({
  post: (envelope) => self.postMessage(envelope),
  scheduler: (callback) => setTimeout(callback, 16),
  cancelScheduler: (handle) => clearTimeout(handle),
});

self.addEventListener('message', (event) => {
  let response = service.handleRequest(event?.data);
  if (response)
    self.postMessage(response);
});
