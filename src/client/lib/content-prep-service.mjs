'use strict';

// P2-A: pure content-prep request handler shared by the module worker and Node
// parity tests. Returns a response/error envelope for a validated request, or
// null for frames the worker should ignore (malformed/control/response kinds).

import { markdownToHTML } from './markdown-parser.mjs';
import { tokenizeBash } from './bash-tokenizer.mjs';
import { createWorkerEnvelope, isWorkerEnvelope } from './worker-protocol.mjs';

export const CONTENT_PREP_MARKDOWN_TYPE = 'content.markdown';
export const CONTENT_PREP_BASH_TYPE = 'content.bash';
export const CONTENT_PREP_TOOL_OUTPUT_TYPE = 'content.tool-output';

// Mirrors the GenericToolUse json path: parse, then pretty-format values (a JSON
// string scalar is shown as its decoded string), falling back to raw content
// when parsing fails. Pure string result so the main thread only writes text.
export function formatToolOutputText(content, format = 'json') {
  let raw = String(content ?? '');
  if (format !== 'json')
    return raw;

  let parsed;
  try {
    parsed = JSON.parse(raw || 'null');
  } catch {
    return raw;
  }
  if (typeof parsed === 'string')
    return parsed;
  try {
    return JSON.stringify(parsed ?? {}, null, 2);
  } catch {
    return String(parsed);
  }
}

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

  if (message.type === CONTENT_PREP_BASH_TYPE) {
    let payload = message.payload && typeof message.payload === 'object' ? message.payload : {};
    let text = typeof payload.text === 'string' ? payload.text : String(payload.text ?? '');
    return createWorkerEnvelope('response', message.type, {
      tokens: tokenizeBash(text),
    }, fields);
  }

  if (message.type === CONTENT_PREP_TOOL_OUTPUT_TYPE) {
    let payload = message.payload && typeof message.payload === 'object' ? message.payload : {};
    let content = typeof payload.content === 'string' ? payload.content : String(payload.content ?? '');
    let format = typeof payload.format === 'string' ? payload.format : 'json';
    return createWorkerEnvelope('response', message.type, {
      text: formatToolOutputText(content, format),
    }, fields);
  }

  return createWorkerEnvelope('error', typeof message.type === 'string' ? message.type : 'unknown', {
    code: 'unsupported_type',
    message: `Unsupported content-prep request: ${message.type}`,
  }, fields);
}
