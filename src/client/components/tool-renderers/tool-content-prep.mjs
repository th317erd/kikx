'use strict';

// P2-B: async content-prep coordination for tool cards: bash token descriptors
// and large JSON stored-output formatting. Worker results are latest-wins per
// tool/label; stale/closed results are ignored; if a same-shape patch discarded
// the initially built node, the caller's rebuild hook re-renders from cache.

import { highlightBashDescriptorsInto } from '../syntax-highlight.mjs';
import {
  requestBashPreparation,
  requestToolOutputPreparation,
} from '../../lib/content-prep-client.mjs';

const toolPrepKeys = new WeakMap();
let nextToolPrepKey = 1;

function toolPrepKeyFor(instance) {
  let key = toolPrepKeys.get(instance);
  if (!key) {
    key = `tool:${instance?.outputID || instance?._frame?.id || 'item'}:${nextToolPrepKey++}`;
    toolPrepKeys.set(instance, key);
  }
  return key;
}

export function prepareToolOutputText(instance, rawJSON, codeNode, rebuild) {
  let revision = (instance._toolOutputPrepareRevision || 0) + 1;
  instance._toolOutputPrepareRevision = revision;
  requestToolOutputPreparation(rawJSON, 'json', {
    key: `${toolPrepKeyFor(instance)}:tool-output`,
    revision,
    priority: 1,
  }).then((result) => {
    if (!result || result.stale || instance._toolOutputPrepareRevision !== revision)
      return;
    if (codeNode && instance.contains?.(codeNode)) {
      codeNode.textContent = result.text;
      return;
    }
    rebuild?.();
  }).catch(() => {});
}

export function prepareBashTokens(instance, label, text, codeNode, rebuild) {
  if (!(instance._bashPrepRevisions instanceof Map))
    instance._bashPrepRevisions = new Map();
  let key = label || 'output';
  let revision = (instance._bashPrepRevisions.get(key) || 0) + 1;
  instance._bashPrepRevisions.set(key, revision);
  requestBashPreparation(text, {
    key: `${toolPrepKeyFor(instance)}:bash:${key}`,
    revision,
    priority: 1,
  }).then((result) => {
    if (!result || result.stale || instance._bashPrepRevisions?.get(key) !== revision)
      return;
    if (codeNode && instance.contains?.(codeNode)) {
      highlightBashDescriptorsInto(codeNode, result.tokens);
      return;
    }
    rebuild?.();
  }).catch(() => {});
}
