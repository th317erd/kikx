'use strict';

// P2-A content-preparation module worker: runs the pure markdown parser off the
// main thread. Main still applies the DOM allowlist sanitizer and owns all DOM.
import { handleContentPrepRequest } from '../lib/content-prep-service.mjs';

self.addEventListener('message', (event) => {
  let response = handleContentPrepRequest(event?.data);
  if (response)
    self.postMessage(response);
});
