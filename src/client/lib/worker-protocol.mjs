'use strict';

// P1-A: shared worker protocol primitives (envelope contract, feature/query
// detection, structured client error). Kept separate from the client lifecycle
// so worker entry points and tests can import the envelope without pulling in
// request/queue/fallback machinery.

export const WORKER_PROTOCOL_VERSION = 1;
export const DEFAULT_WORKER_MAX_PENDING = 64;

export class WorkerClientError extends Error {
  constructor(message, code = 'worker_error', cause = null) {
    super(message);
    this.name = 'WorkerClientError';
    this.code = code;
    if (cause)
      this.cause = cause;
  }
}

export function isWorkerSupported(scope = globalThis) {
  return typeof scope?.Worker === 'function';
}

// `?workers=off` (or 0/false/no) is the A/B and fallback-diagnosis switch.
export function workersEnabledByQuery(search = globalThis.location?.search || '') {
  let flag = null;
  try {
    flag = new URLSearchParams(search || '').get('workers');
  } catch {
    flag = null;
  }
  if (flag == null)
    return true;

  let value = String(flag).toLowerCase();
  return !(value === 'off' || value === '0' || value === 'false' || value === 'no');
}

// Versioned envelope from the WebWorker plan §5.2.
//   { v: 1, kind, id, type, key, revision, epoch, priority, payload }
export function createWorkerEnvelope(kind, type, payload = {}, fields = {}) {
  return {
    v: WORKER_PROTOCOL_VERSION,
    kind,
    id: fields.id ?? null,
    type,
    key: typeof fields.key === 'string' ? fields.key : '',
    revision: Number.isFinite(fields.revision) ? fields.revision : 0,
    epoch: Number.isFinite(fields.epoch) ? fields.epoch : 0,
    priority: Number.isFinite(fields.priority) ? fields.priority : 0,
    payload,
  };
}

export function isWorkerEnvelope(message) {
  return Boolean(message)
    && typeof message === 'object'
    && message.v === WORKER_PROTOCOL_VERSION
    && typeof message.kind === 'string'
    && typeof message.type === 'string';
}
