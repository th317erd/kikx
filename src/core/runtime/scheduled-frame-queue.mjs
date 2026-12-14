'use strict';

import { framePriority } from '../../shared/frame-priority.mjs';

const DEFAULT_WORKER_INTERVAL_MS = 1000;
const SCHEDULER_AUTHOR_ID = 'internal:scheduled-frame-queue';

export class ScheduledFrameQueue {
  constructor(options = {}) {
    let {
      runtime,
      intervalMS = DEFAULT_WORKER_INTERVAL_MS,
      logger = console,
    } = options;

    if (!runtime)
      throw new TypeError('ScheduledFrameQueue requires runtime');

    this.runtime = runtime;
    this.intervalMS = normalizeWorkerInterval(intervalMS);
    this.logger = logger;
    this.entries = new Map();
    this._timer = null;
    this._started = false;
    this._loading = null;
    this._processing = false;
    this._nudgePending = false;
    this._loadFailed = false;
    this._loadRetrying = false;
  }

  async start() {
    if (this._started)
      return await this._loading;

    this._started = true;
    this._loading = this.load().catch((error) => {
      // Timers are durable state: never arm with a silently empty map. Record
      // the failure so the worker keeps retrying — a single corrupt read at
      // boot (e.g. a bad toast page) must not erase every persisted wake.
      this._loadFailed = true;
      this.logger?.error?.('Scheduled frame queue failed to load persisted frames', error);
      return [];
    });
    await this._loading;
    this._arm();
    this._nudge();
    return this;
  }

  stop() {
    this._started = false;
    if (this._timer)
      clearInterval(this._timer);

    this._timer = null;
    this._nudgePending = false;
  }

  async load() {
    let frames = [];
    if (typeof this.runtime.frameStore?.listScheduledFrames === 'function') {
      let offset = 0;
      let limit = 500;

      while (true) {
        let page = await this.runtime.frameStore.listScheduledFrames({ limit, offset });
        frames.push(...page);

        if (page.length < limit)
          break;

        offset += page.length;
      }
    }

    this.trackFrames(frames);
    return frames;
  }

  async retryLoad() {
    if (!this._loadFailed || this._loadRetrying)
      return false;

    this._loadRetrying = true;
    try {
      await this.load();
      this._loadFailed = false;
      this._nudge();
      return true;
    } catch (error) {
      this.logger?.error?.('Scheduled frame queue reload failed', error);
      return false;
    } finally {
      this._loadRetrying = false;
    }
  }

  trackFrames(frames = []) {
    for (let frame of frames)
      this.trackFrame(frame);
  }

  trackFrame(frame) {
    if (!frame?.id)
      return;

    if (!isPendingScheduledFrame(frame)) {
      this.entries.delete(frame.id);
      return;
    }

    this.entries.set(frame.id, {
      frame,
      frameID: frame.id,
      sessionID: frame.sessionID,
      scheduledAt: normalizeScheduledAt(frame.scheduledAt),
    });

    this._nudge();
  }

  // A process completion may arrive while another process wake for the same
  // agent is already queued or running. Coalesce them: one turn can inspect
  // every completion with exec-list/exec-status, and a wake per completion is
  // exactly how an agent can get stuck in a self-wake loop.
  findPendingProcessWake({ sessionID, agentID } = {}) {
    if (!sessionID || !agentID)
      return null;

    for (let entry of this.entries.values()) {
      let frame = entry.frame;
      if (entry.sessionID !== sessionID || frame?.targetAgentID !== agentID)
        continue;
      if (frame?.continuation?.kind !== 'exec-wake-on-completion')
        continue;
      if (frame?.scheduledStatus === 'fired' || frame?.scheduledStatus === 'cancelled')
        continue;
      return entry;
    }

    return null;
  }

  // Cancel sibling process wakes for the same agent/session. Run both before
  // and after dispatch: completions that land while the current turn is running
  // must not queue a second turn behind it.
  async cancelSiblingProcessWakes(entry, sessionEntry) {
    if (!entry?.frameID || !sessionEntry?.frameEngine)
      return 0;

    let current = sessionEntry.frameEngine.get(entry.frameID) || entry.frame || {};
    let isHumanMessage = current.type === 'UserMessage' && current.authorType === 'user';
    let targetAgentID = current.targetAgentID;
    if (!targetAgentID && !isHumanMessage)
      return 0;

    let cancelled = 0;
    let now = this.now();
    for (let candidate of [ ...this.entries.values() ]) {
      if (candidate.frameID === entry.frameID || candidate.sessionID !== entry.sessionID)
        continue;

      let frame = sessionEntry.frameEngine.get(candidate.frameID) || candidate.frame;
      if (!isHumanMessage && frame?.targetAgentID !== targetAgentID)
        continue;
      if (frame?.continuation?.kind !== 'exec-wake-on-completion')
        continue;
      if (frame?.scheduledStatus === 'firing' || frame?.scheduledStatus === 'cancelled' || frame?.scheduledStatus === 'fired')
        continue;

      await this.markFrameStatus({
        sessionEntry,
        frame,
        status: 'cancelled',
        extra: {
          scheduledCancelledAt: now,
          scheduledCancelReason: 'coalesced-process-wake',
        },
      });
      this.entries.delete(candidate.frameID);
      cancelled++;
    }

    return cancelled;
  }

  async processDue() {
    if (this._processing)
      return [];

    this._processing = true;
    try {
      let now = this.now();
      let dueEntries = Array.from(this.entries.values())
        .filter((entry) => entry.scheduledAt <= now)
        .sort(compareScheduledEntries);
      let dispatched = [];

      for (let entry of dueEntries) {
        let result = await this.dispatch(entry);
        if (result)
          dispatched.push(result);
      }

      return dispatched;
    } finally {
      this._processing = false;
    }
  }

  async dispatch(entry) {
    if (!entry?.sessionID || !entry.frameID) {
      this.entries.delete(entry?.frameID);
      return null;
    }

    let sessionEntry = await this.runtime.ensureSessionEntry(entry.sessionID);
    // The router flush yields, and ordinary LRU pressure could evict this
    // runtime while it is in flight. The final `fired` merge would then land in
    // a detached engine and the wake status would be lost. Pin the session for
    // the whole dispatch; release on every exit path.
    this.runtime.pinSession?.(entry.sessionID);
    try {
      let frame = sessionEntry.frameEngine.get(entry.frameID);

      if (!frame && entry.frame) {
        sessionEntry.frameEngine.hydrate(uniqueFrames([
          ...sessionEntry.frameEngine.toArray(),
          entry.frame,
        ]));
        frame = sessionEntry.frameEngine.get(entry.frameID);
      }

      if (!isPendingScheduledFrame(frame)) {
        this.entries.delete(entry.frameID);
        return null;
      }

      if (normalizeScheduledAt(frame.scheduledAt) > this.now())
        return null;

      let firingFrame = await this.markFrameStatus({
        sessionEntry,
        frame,
        status: 'firing',
      });

      // Completions that were already queued behind this wake can be handled
      // by this same turn.
      await this.cancelSiblingProcessWakes(entry, sessionEntry);

      let commit = {
        id: `scheduled:${firingFrame.id}:${firingFrame.scheduledFiringAt || this.now()}`,
        order: sessionEntry.frameEngine.getLatestCommit()?.order || firingFrame.commitOrder || firingFrame.order || 0,
        scheduledDispatch: true,
        authorType: 'system',
        authorID: SCHEDULER_AUTHOR_ID,
        silent: false,
        changes: [{
          frameID: firingFrame.id,
          operation: 'create',
        }],
      };

      try {
        this.runtime.frameRouter?.enqueue?.(sessionEntry.frameEngine, commit, sessionEntry.session, {
          services: this.runtime.routerServices(),
        });
        // Foreground flush: settle when this commit has routed, NOT when every
        // session's agent turns finish. A background flush (the default) joins
        // all open turns; while any turn runs the global _processing latch
        // stays held and every due wake behind this one starves — the
        // exec-completion wake loss the owner reported. The woken agent's turn
        // runs on the session chain on its own after the commit routes.
        await this.runtime.frameRouter?.flush?.({ background: false });
      } catch (error) {
        // A failed route must not leave a permanently `firing` frame that the
        // worker retries every tick (and wakes the agent every time). Cancel
        // it, preserve the error for diagnostics, and let the next real wake
        // proceed.
        await this.markFrameStatus({
          sessionEntry,
          frame: sessionEntry.frameEngine.get(firingFrame.id) || firingFrame,
          status: 'cancelled',
          extra: {
            scheduledCancelledAt: this.now(),
            scheduledError: error?.message || String(error),
          },
        });
        this.entries.delete(entry.frameID);
        this.runtime.emitRuntimeEvent?.('frame.scheduled.failed', {
          sessionID: sessionEntry.session.id,
          frame: firingFrame,
          error: error?.message || String(error),
        });
        this.logger?.error?.('Scheduled frame dispatch failed', error);
        return null;
      }

      // More completions may have arrived while the turn was running; fold them
      // into this turn instead of queuing one turn per completion.
      await this.cancelSiblingProcessWakes(entry, sessionEntry);

      let firedFrame = await this.markFrameStatus({
        sessionEntry,
        frame: sessionEntry.frameEngine.get(firingFrame.id) || firingFrame,
        status: 'fired',
      });

      this.entries.delete(entry.frameID);
      this.runtime.emitRuntimeEvent?.('frame.scheduled.fired', {
        sessionID: sessionEntry.session.id,
        frame: firedFrame,
      });

      return firedFrame;
    } finally {
      this.runtime.unpinSession?.(entry.sessionID);
    }
  }

  async markFrameStatus({ sessionEntry, frame, status, extra = {} }) {
    let now = this.now();
    let updated = {
      ...frame,
      ...extra,
      scheduledStatus: status,
      updatedAt: now,
    };

    if (status === 'firing')
      updated.scheduledFiringAt = now;
    else if (status === 'fired')
      updated.scheduledFiredAt = now;

    let merged = sessionEntry.frameEngine.merge([ updated ], {
      authorType: 'system',
      authorID: SCHEDULER_AUTHOR_ID,
      silent: true,
    });
    await this.runtime.frameStore.flush();
    return merged[0] || sessionEntry.frameEngine.get(frame.id) || updated;
  }

  now() {
    return Number(this.runtime.clock?.() || Date.now());
  }

  _arm() {
    if (this._timer || !this._started)
      return;

    this._timer = setInterval(() => {
      let retried = this._loadFailed
        ? this.retryLoad().catch(() => {})
        : null;
      Promise.resolve(retried).then(() => this.processDue()).catch((error) => {
        this.logger?.error?.('Scheduled frame queue worker failed', error);
      });
    }, this.intervalMS);
    this._timer.unref?.();
  }

  _nudge() {
    if (!this._started || this._nudgePending)
      return;

    let now = this.now();
    if (![ ...this.entries.values() ].some((entry) => entry.scheduledAt <= now))
      return;

    this._nudgePending = true;
    queueMicrotask(() => {
      this._nudgePending = false;
      this.processDue().catch((error) => {
        this.logger?.error?.('Scheduled frame queue nudge failed', error);
      });
    });
  }
}

export function isPendingScheduledFrame(frame) {
  if (!frame?.id || !frame.type || frame.deleted === true)
    return false;

  let scheduledAt = normalizeScheduledAt(frame.scheduledAt);
  if (!Number.isFinite(scheduledAt) || scheduledAt <= 0)
    return false;

  return frame.scheduledStatus !== 'fired' && frame.scheduledStatus !== 'cancelled';
}

export function normalizeScheduledAt(value) {
  if (value instanceof Date)
    return value.getTime() * 1000;

  if (typeof value === 'string' && value.trim() !== '') {
    let number = Number(value);
    if (Number.isFinite(number))
      return number;

    let parsed = Date.parse(value);
    if (Number.isFinite(parsed))
      return parsed * 1000;
  }

  return Number(value);
}

function normalizeWorkerInterval(value) {
  let number = Number(value);
  if (!Number.isFinite(number) || number <= 0)
    return DEFAULT_WORKER_INTERVAL_MS;

  return Math.trunc(number);
}

function compareScheduledEntries(a, b) {
  // The same frame priority language as the router queue: conversation
  // messages outrank commands, and a steering prompt never sits behind a wake
  // for work the old turn already finished.
  return framePriority(a.frame) - framePriority(b.frame)
    || compareEntries(a, b);
}

function compareEntries(a, b) {
  return a.scheduledAt - b.scheduledAt
    || String(a.frameID).localeCompare(String(b.frameID));
}

function uniqueFrames(frames) {
  let byID = new Map();
  for (let frame of frames) {
    if (frame?.id)
      byID.set(frame.id, frame);
  }

  return Array.from(byID.values());
}
