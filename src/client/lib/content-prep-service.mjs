'use strict';

// P2-A: pure content-prep request handler shared by the module worker and Node
// parity tests. Returns a response/error envelope for a validated request, or
// null for frames the worker should ignore (malformed/control/response kinds).

import { markdownToHTML } from './markdown-parser.mjs';
import { createWorkerEnvelope, isWorkerEnvelope } from './worker-protocol.mjs';

export const CONTENT_PREP_MARKDOWN_TYPE = 'content.markdown';

export function handleContentPrepRequest(message) {
  if (!isWorkerEnvelope(message) || message.kind !== 'request')
    return null;

  let fields = {
    id: message.id,
    key: message.key,
    revision: message.revision,
    epoch: message.epoch,
    priority: message.priority,
  };

  if (message.type === CONTENT_PREP_MARKDOWN_TYPE) {
    let payload = message.payload && typeof message.payload === 'object' ? message.payload : {};
    let text = typeof payload.text === 'string' ? payload.text : String(payload.text ?? '');
    if (payload.mode === 'raw') {
      return createWorkerEnvelope('response', message.type, {
        html: text,
        mode: 'raw',
      }, fields);
    }
    return createWorkerEnvelope('response', message.type, {
      html: markdownToHTML(text),
      mode: 'rendered',
    }, fields);
  }

  return createWorkerEnvelope('error', typeof message.type === 'string' ? message.type : 'unknown', {
    code: 'unsupported_type',
    message: `Unsupported content-prep request: ${message.type}`,
  }, fields);
}
