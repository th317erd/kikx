'use strict';

import { EventEmitter } from 'node:events';

export const DEFAULT_TOKEN_USAGE_PATH = '/kikx/tokens.json';

export class TokenUsageTracker extends EventEmitter {
  constructor(options = {}) {
    super();

    this.aeordb = options.db || options.aeordb || null;
    this.db = this.aeordb;
    this.path = normalizePath(options.path || DEFAULT_TOKEN_USAGE_PATH);
    this.clock = options.clock || Date.now;
    this.flushOnAdd = options.flushOnAdd !== false;
    this._usage = normalizeTokenUsageSnapshot(options.usage || {});
    // Per-session attribution, keyed by sessionID then serviceKey — the one
    // dimension the workspace aggregate never carried, and the reason the
    // status bar could only ever show a global sum (owner, 2026-12-19).
    // Kept OUT of this._usage so the service-key snapshot contract (and its
    // spec) is untouched; persisted under `_bySession` alongside it.
    this._bySession = {};
  }

  normalizeBySession(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
      return {};

    let output = {};
    for (let [ sessionID, entry ] of Object.entries(input)) {
      if (!sessionID || !entry || typeof entry !== 'object' || Array.isArray(entry))
        continue;

      let normalized = normalizeTokenUsageSnapshot(entry);
      if (Object.keys(normalized).length > 0)
        output[sessionID] = normalized;
    }

    return output;
  }

  async load() {
    if (!this.aeordb || typeof this.aeordb.getFile !== 'function')
      return this.snapshot();

    try {
      let stored = await this.aeordb.getFile(this.path);
      this._bySession = this.normalizeBySession(stored?._bySession);
      this._usage = normalizeTokenUsageSnapshot(stored);
    } catch (error) {
      if (error?.status !== 404)
        throw error;

      this._usage = {};
      this._bySession = {};
    }

    return this.snapshot();
  }

  snapshot() {
    return cloneJSON(this._usage);
  }

  /** { sessionID: { serviceKey: { tokensUsed, ... } } } for the status bar. */
  bySessionSnapshot() {
    return cloneJSON(this._bySession);
  }

  totalTokensUsed() {
    let total = 0;
    for (let entry of Object.values(this._usage))
      total += normalizeNonNegativeInteger(entry?.tokensUsed);

    return total;
  }

  async addUsage(serviceKey, usage, options = {}) {
    return await this.addTokens(serviceKey, usage, options);
  }

  async addTokens(serviceKey, usage, options = {}) {
    let key = normalizeServiceKey(serviceKey);
    let tokensUsed = normalizeUsageTokens(usage);
    if (tokensUsed <= 0)
      return this.snapshot()[key] || null;

    let now = normalizeTimestamp(options.updatedAt || options.timestamp, this.clock());
    let existing = this._usage[key] || {};
    let entry = {
      tokensUsed: normalizeNonNegativeInteger(existing.tokensUsed) + tokensUsed,
      createdAt: normalizeTimestamp(existing.createdAt, now),
      updatedAt: now,
    };
    this._usage = {
      ...this._usage,
      [key]: entry,
    };

    // Session attribution when the caller knows which session spent the
    // tokens (the agent-route plugin passes frame.sessionID). Unattributed
    // usage stays out of _bySession rather than landing under a fake id.
    let sessionId = typeof options.sessionId === 'string' && options.sessionId.trim() !== ''
      ? options.sessionId.trim()
      : null;
    if (sessionId) {
      let sessionEntry = this._bySession[sessionId]?.[key] || {};
      this._bySession = {
        ...this._bySession,
        [sessionId]: {
          ...(this._bySession[sessionId] || {}),
          [key]: {
            ...sessionEntry,
            tokensUsed: normalizeNonNegativeInteger(sessionEntry.tokensUsed) + tokensUsed,
            createdAt: normalizeTimestamp(sessionEntry.createdAt, now),
            updatedAt: now,
          },
        },
      };
    }

    if (this.flushOnAdd && options.flush !== false)
      await this.flush({ [key]: entry });

    let event = {
      serviceKey: key,
      entry: cloneJSON(entry),
      tokenUsage: this.snapshot(),
      totalTokensUsed: this.totalTokensUsed(),
      ...(sessionId ? { sessionID: sessionId, sessionTokenUsage: this.bySessionSnapshot() } : {}),
    };
    this.emit('updated', event);

    return cloneJSON(entry);
  }

  async flush(patch = this._usage) {
    if (!this.aeordb || typeof this.aeordb.patchFile !== 'function')
      return null;

    // `_bySession` rides along ONLY when it has content, so a workspace that
    // never attributes a token sees byte-identical patches to before.
    let withSessions = (patch === this._usage)
      ? patch
      : patch;
    if (Object.keys(this._bySession).length > 0)
      withSessions = { ...withSessions, _bySession: this._bySession };

    try {
      return await this.aeordb.patchFile(this.path, withSessions);
    } catch (error) {
      if (error?.status !== 404 || typeof this.aeordb.putFile !== 'function')
        throw error;

      let body = { ...this._usage };
      if (Object.keys(this._bySession).length > 0)
        body._bySession = this._bySession;

      return await this.aeordb.putFile(this.path, body);
    }
  }
}

export function normalizeProviderUsage(usage = {}) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage))
    return null;

  let inputTokens = firstNonNegativeInteger(
    usage.inputTokens,
    usage.input_tokens,
    usage.promptTokens,
    usage.prompt_tokens,
    usage.readTokens,
  );
  let outputTokens = firstNonNegativeInteger(
    usage.outputTokens,
    usage.output_tokens,
    usage.completionTokens,
    usage.completion_tokens,
    usage.writeTokens,
  );
  let totalTokens = firstNonNegativeInteger(
    usage.tokensUsed,
    usage.totalTokens,
    usage.total_tokens,
    usage.total,
  );

  if (totalTokens === 0)
    totalTokens = inputTokens + outputTokens;

  if (totalTokens <= 0)
    return null;

  return {
    inputTokens,
    outputTokens,
    readTokens: firstNonNegativeInteger(usage.readTokens, inputTokens),
    writeTokens: firstNonNegativeInteger(usage.writeTokens, outputTokens),
    tokensUsed: totalTokens,
    tracked: usage.tracked === true,
    serviceKey: typeof usage.serviceKey === 'string' ? usage.serviceKey.trim() : '',
  };
}

function normalizeUsageTokens(usage) {
  if (typeof usage === 'number')
    return normalizeNonNegativeInteger(usage);

  return normalizeProviderUsage(usage)?.tokensUsed || 0;
}

function normalizeTokenUsageSnapshot(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return {};

  let output = {};
  for (let [key, value] of Object.entries(input)) {
    if (!key || !value || typeof value !== 'object' || Array.isArray(value))
      continue;

    let tokensUsed = normalizeNonNegativeInteger(value.tokensUsed);
    if (tokensUsed <= 0)
      continue;

    let updatedAt = normalizeTimestamp(value.updatedAt, Date.now());
    output[key] = {
      tokensUsed,
      createdAt: normalizeTimestamp(value.createdAt, updatedAt),
      updatedAt,
    };
  }

  return output;
}

function normalizePath(path) {
  if (typeof path !== 'string' || path.trim() === '')
    throw new TypeError('token usage path must be a non-empty string');

  return path.startsWith('/') ? path : `/${path}`;
}

function normalizeServiceKey(value) {
  if (typeof value !== 'string' || value.trim() === '')
    throw new TypeError('serviceKey must be a non-empty string');

  return value.trim();
}

function firstNonNegativeInteger(...values) {
  for (let value of values) {
    let normalized = normalizeNonNegativeInteger(value);
    if (normalized > 0)
      return normalized;
  }

  return 0;
}

function normalizeNonNegativeInteger(value) {
  let number = Number(value);
  if (!Number.isFinite(number) || number <= 0)
    return 0;

  return Math.trunc(number);
}

function normalizeTimestamp(value, fallback) {
  if (typeof value === 'string' && value.trim() !== '')
    return value;

  if (typeof value === 'number' && Number.isFinite(value))
    return value;

  return fallback;
}

function cloneJSON(value) {
  return JSON.parse(JSON.stringify(value));
}
