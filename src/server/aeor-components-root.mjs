'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CHECKOUT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

// AEOR framework checkout lookup. Never hardcode a /home/<user> path: try
// checkout-local vendor/node_modules first, then sibling checkouts (workspace
// layout <root>/kikx-workspace/kikx + <root>/aeor-web-components). The env /
// config override AEOR_WEB_COMPONENTS_DIR still wins in createServer.
export function aeorWebComponentsRootCandidates(checkoutRoot = CHECKOUT_ROOT) {
  return [
    path.join(checkoutRoot, 'vendor', 'aeor-web-components'),
    path.join(checkoutRoot, 'node_modules', 'aeor-web-components'),
    path.resolve(checkoutRoot, '..', 'aeor-web-components'),
    path.resolve(checkoutRoot, '..', '..', 'aeor-web-components'),
  ];
}

export function resolveDefaultAeorWebComponentsRoot({ checkoutRoot = CHECKOUT_ROOT, exists = fs.existsSync } = {}) {
  let candidates = aeorWebComponentsRootCandidates(checkoutRoot);
  for (let candidate of candidates) {
    try {
      if (exists(candidate))
        return candidate;
    } catch (_error) { /* try the next candidate */ }
  }
  return candidates[0];
}
