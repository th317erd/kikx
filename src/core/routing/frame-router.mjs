'use strict';

import { FRAME_PRIORITY, framePriority, insertByFramePriority } from '../../shared/frame-priority.mjs';
import { SelectorCompiler } from './selector-compiler.mjs';

export class FrameRouter {
  constructor(options = {}) {
    this.logger = options.logger || console;
    this._registrations = [];
    this._queue = [];
    this._processing = false;
    this._backgroundTasks = new Set();
    this._flushWaiters = [];
    // Per-session serial chains for agent runs. Agent (LLM) work is kept off the
    // global commit queue so one slow agent does not block other sessions, while
    // still running one-at-a-time within a session (coordinator first, then
    // recipients). Each chain holds a priority queue, so a conversation message
    // queued behind a command wake runs first once the current turn yields.
    this._sessionChains = new Map();
    this._pendingMemoryPrunes = new Set();
  }

  registerSelector(selector, PluginClass, pluginName = null) {
    if (typeof PluginClass !== 'function')
      throw new TypeError('PluginClass must be a class/function');

    this._registrations.push({
      selector,
      matcher: SelectorCompiler.compile(selector),
      PluginClass,
      pluginName,
    });
  }

  loadFromRegistry(registry) {
    for (let entry of registry.getSelectors())
      this.registerSelector(entry.selector, entry.PluginClass, entry.pluginName);
  }

  connectTo(frameEngine, session = null, options = {}) {
    let handler = ({ commit, frames }) => {
      if (commit.silent)
        return;

      this.enqueue(frameEngine, commit, session, options, frames);
    };

    frameEngine.on('commit', handler);
    return () => frameEngine.off('commit', handler);
  }

  // Route a commit that has already been durably stored. This is the
  // persist-then-route entry point: the frame store calls it after the commit's
  // write resolves, so the router (and every agent turn it drives) only ever acts
  // on state that a reboot could reconstruct.
  enqueueCommit(frameEngine, commit, session = null, options = {}, frames = null) {
    if (!commit || commit.silent)
      return;

    this.enqueue(frameEngine, commit, session, options, frames);
  }

  enqueue(frameEngine, commit, session = null, options = {}, frames = null) {
    let priority = commitPriority(frameEngine, commit, frames);
    let frameIDs = commitFrameIDs(commit, frames);
    let minIndex = 0;
    for (let index = 0; index < this._queue.length; index++) {
      if (frameIDsOverlap(this._queue[index].frameIDs, frameIDs))
        minIndex = index + 1;
    }

    insertByFramePriority(this._queue, {
      frameEngine,
      commit,
      session,
      options,
      priority,
      frameIDs,
    }, { minIndex });

    if (!this._processing)
      this._processQueue();
  }

  runBackground(task) {
    let promise = Promise.resolve(task);
    this._backgroundTasks.add(promise);
    promise.catch((error) => {
      this.logger.error?.('FrameRouter background task failed', error);
    }).finally(() => {
      this._backgroundTasks.delete(promise);
      this._resolveFlushWaiters();
    });
    return promise;
  }

  // Run a task on the session's serial chain. Tasks are ordered by frame
  // priority, then FIFO: a queued user/agent message runs before a queued
  // command wake. The currently running turn is never preempted; at most one
  // command has to finish first.
  runSerial(sessionID, task, options = {}) {
    let key = sessionID || '';
    let state = this._sessionChains.get(key);
    if (!state) {
      state = { pumping: false, queue: [] };
      this._sessionChains.set(key, state);
    }

    let promise = new Promise((resolve, reject) => {
      insertByFramePriority(state.queue, {
        task,
        resolve,
        reject,
        priority: Number.isFinite(options.priority) ? options.priority : FRAME_PRIORITY.unknown,
      });
    });
    // The caller (agent routing) does not await each turn; observe rejection so
    // a failed turn is reported by runBackground without becoming unhandled.
    promise.catch(() => {});
    this._pumpSessionChain(key, state);
    return promise;
  }

  async _pumpSessionChain(key, state) {
    if (state.pumping)
      return;

    state.pumping = true;
    while (state.queue.length > 0) {
      let item = state.queue.shift();
      try {
        item.resolve(await this.runBackground(item.task()));
      } catch (error) {
        item.reject(error);
      }
      this._resolveFlushWaiters();
    }
    state.pumping = false;
    if (this._sessionChains.get(key) === state)
      this._sessionChains.delete(key);
    this._resolveFlushWaiters();
  }

  async flush(options = {}) {
    let waitForBackground = options.background !== false;
    if (this._isFlushReady(waitForBackground))
      return;

    return await new Promise((resolve) => {
      this._flushWaiters.push({ resolve, waitForBackground });
    });
  }

  async _processQueue() {
    this._processing = true;

    while (this._queue.length > 0) {
      let item = this._queue.shift();

      try {
        await this.routeCommit(item.frameEngine, item.commit, item.session, item.options);
      } catch (error) {
        this.logger.error?.('FrameRouter routeCommit failed', error);
      }
    }

    // Compaction-boundary memory pruning runs only after the queued commits
    // have routed, so an older commit cannot lose its version history mid-flight.
    if (this._pendingMemoryPrunes.size > 0) {
      let engines = [ ...this._pendingMemoryPrunes ];
      this._pendingMemoryPrunes.clear();
      for (let engine of engines)
        engine.pruneToLatestCompactionBoundary?.();
    }

    this._processing = false;
    this._resolveFlushWaiters();
  }

  async routeCommit(frameEngine, commit, session = null, options = {}) {
    if (!commit?.changes?.length || commit.silent)
      return;

    let terminalCompaction = false;
    for (let change of commit.changes) {
      let history = frameEngine.getVersionHistory(change.frameID);
      let { frame, previousFrame } = resolveCommitFrame(history, commit);
      if (!frame)
        continue;

      if (frame.type === 'CompactionFrame'
        && frame.content?.status !== 'started'
        && frame.content?.status !== 'running')
        terminalCompaction = true;

      if (shouldDeferScheduledFrame(frame, commit))
        continue;

      let registrations = this._matchingRegistrations(frame);
      if (registrations.length === 0)
        continue;

      let context = this.createContext({
        frameEngine,
        commit,
        change,
        frame,
        previousFrame,
        session,
        options,
      });
      await this.executeChain(registrations, context);
    }

    // The compaction boundary is now routed; queue memory pruning after the
    // current router queue drains (owner memory contract 2026-12-27).
    if (terminalCompaction)
      this._pendingMemoryPrunes.add(frameEngine);
  }

  createContext({ frameEngine, commit, change, frame, previousFrame = null, session, options }) {
    return {
      frames: frameEngine,
      engine: frameEngine,
      commit,
      change,
      session,
      previousFrame,
      newFrame: frame,
      changes: computeChanges(previousFrame, frame),
      logger: this.logger,
      services: options.services || null,
    };
  }

  async executeChain(registrations, context) {
    let index = 0;
    let stopped = false;

    let next = async (nextContext = context) => {
      if (stopped)
        return;

      let registration = registrations[index++];
      if (!registration)
        return;

      let plugin = new registration.PluginClass(nextContext);
      let called = false;

      let wrappedNext = async (ctx = nextContext) => {
        called = true;
        await next(ctx);
      };

      let done = () => {
        called = true;
        stopped = true;
      };

      try {
        await plugin.process(wrappedNext, done);
      } catch (error) {
        this.logger.error?.(`FrameRouter plugin "${registration.pluginName || registration.PluginClass.name}" failed`, error);
      }

      if (!called && !stopped)
        await next(nextContext);
    };

    await next(context);
  }

  _matchingRegistrations(frame) {
    let matches = [];

    for (let registration of this._registrations) {
      try {
        if (registration.matcher(frame))
          matches.push(registration);
      } catch (error) {
        this.logger.error?.('FrameRouter selector failed', error);
      }
    }

    return matches;
  }

  _resolveFlushWaiters() {
    if (this._flushWaiters.length === 0)
      return;

    let remaining = [];
    for (let waiter of this._flushWaiters) {
      if (!this._isFlushReady(waiter.waitForBackground)) {
        remaining.push(waiter);
        continue;
      }

      waiter.resolve();
    }

    this._flushWaiters = remaining;
  }

  _isFlushReady(waitForBackground) {
    return !this._processing
      && this._queue.length === 0
      && (!waitForBackground || (this._backgroundTasks.size === 0 && !this._hasQueuedSessionTasks()));
  }

  _hasQueuedSessionTasks() {
    for (let state of this._sessionChains.values()) {
      if (state.queue.length > 0)
        return true;
    }
    return false;
  }
}

export class BaseFramePlugin {
  constructor(context = {}) {
    this.context = context;
    this.logger = context.logger || console;
  }

  async process(next) {
    await next(this.context);
  }
}

function commitPriority(frameEngine, commit, frames = null) {
  let list = Array.isArray(frames) && frames.length > 0 ? frames : null;
  if (list) {
    let priority = FRAME_PRIORITY.unknown;
    for (let frame of list)
      priority = Math.min(priority, framePriority(frame));
    return priority;
  }

  let priority = FRAME_PRIORITY.unknown;
  for (let change of commit?.changes || []) {
    try {
      let history = frameEngine.getVersionHistory(change.frameID);
      let { frame } = resolveCommitFrame(history, commit);
      if (frame)
        priority = Math.min(priority, framePriority(frame));
    } catch (_error) {}
  }
  return priority;
}

function commitFrameIDs(commit, frames = null) {
  if (Array.isArray(frames) && frames.length > 0)
    return new Set(frames.map((frame) => frame?.id).filter(Boolean));
  return new Set((commit?.changes || []).map((change) => change?.frameID).filter(Boolean));
}

function frameIDsOverlap(left, right) {
  if (!left?.size || !right?.size)
    return false;
  for (let id of right) {
    if (left.has(id))
      return true;
  }
  return false;
}

function resolveCommitFrame(history, commit) {
  let versions = Array.isArray(history) ? history : [];
  let index = versions.findIndex((frame) => frame?.commitOrder === commit.order);
  if (index < 0)
    index = versions.length - 1;

  return {
    frame: index >= 0 ? versions[index] : null,
    previousFrame: index > 0 ? versions[index - 1] : null,
  };
}

function computeChanges(previousFrame, newFrame) {
  if (!previousFrame)
    return [];

  let keys = new Set([
    ...Object.keys(previousFrame),
    ...Object.keys(newFrame),
  ]);

  let changes = [];
  for (let key of keys) {
    if (previousFrame[key] !== newFrame[key]) {
      changes.push({
        propName: key,
        previousValue: previousFrame[key],
        newValue: newFrame[key],
      });
    }
  }

  return changes;
}

function shouldDeferScheduledFrame(frame, commit) {
  if (commit?.scheduledDispatch === true)
    return false;

  let scheduledAt = normalizeScheduledAt(frame?.scheduledAt);
  if (!Number.isFinite(scheduledAt) || scheduledAt <= 0)
    return false;

  if (frame.scheduledStatus === 'fired' || frame.scheduledStatus === 'cancelled')
    return false;

  return scheduledAt > 0;
}

function normalizeScheduledAt(value) {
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
