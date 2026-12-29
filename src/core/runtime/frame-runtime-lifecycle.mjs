'use strict';

import { installRuntimeMethods } from './frame-runtime-mixins.mjs';

const lifecycleMethods = {
  // Move a session to the most-recently-used end of the LRU order. Eviction
  // relies on Map insertion order, so every access must touch.
  touchSession(sessionID) {
    let entry = this.sessions.get(sessionID);
    if (!entry)
      return null;

    this.sessions.delete(sessionID);
    this.sessions.set(sessionID, entry);
    return entry;
  },

  // Pin a session while long-running work holds a captured FrameEngine. Without
  // a pin, an unrelated session load could evict the entry mid-run and the work's
  // later commits would never reach the store (the engine would be detached).
  pinSession(sessionID) {
    let entry = this.sessions.get(sessionID);
    if (!entry)
      return null;

    entry.activeRuns = (entry.activeRuns || 0) + 1;
    return this.touchSession(sessionID);
  },

  unpinSession(sessionID) {
    let entry = this.sessions.get(sessionID);
    if (!entry)
      return null;

    entry.activeRuns = Math.max(0, (entry.activeRuns || 0) - 1);
    this.evictOverflowSessionRuntimes();
    return entry;
  },

  // Evict a live runtime without touching persisted state: disconnect listeners
  // and the store, then drop the cache entry. The session and its frames remain
  // in the durable store and rehydrate on the next access.
  evictSession(sessionID) {
    let entry = this.sessions.get(sessionID);
    if (!entry)
      return false;

    this.sessions.delete(sessionID);
    try {
      entry.disconnectStore?.();
    } catch (error) {
      this.logger?.warn?.('FrameRuntime failed to disconnect an evicted session runtime', error);
    }

    return true;
  },

  // Enforce the live-runtime cap. Iteration follows Map insertion order, which is
  // the LRU order because every access touches. Pinned entries are skipped; if
  // every over-cap entry is pinned the cap is temporarily exceeded rather than
  // breaking an in-flight run.
  evictOverflowSessionRuntimes() {
    let limit = this.sessionRuntimeLimit;
    if (!Number.isFinite(limit) || limit <= 0)
      return;

    while (this.sessions.size > limit) {
      let victim = null;
      for (let [sessionID, entry] of this.sessions) {
        if ((entry.activeRuns || 0) > 0)
          continue;

        victim = sessionID;
        break;
      }

      if (victim == null)
        return;

      this.evictSession(victim);
    }
  },

  connectFrameEngine(frameEngine, session) {
    let sessionID = session.id;
    let phantomHandler = ({ frame }) => {
      this.emitRuntimeEvent('frame.phantom', { sessionID, frame });
    };
    let commitHandler = ({ commit, frames }) => {
      this.scheduledFrames.trackFrames(frames);
      let entry = this.sessions.get(sessionID);
      if (entry)
        this.syncSessionManifestFromEngine(entry, { frames, persist: true });

      for (let frame of frames || []) {
        let eventType = commit.changes?.find((change) => change.frameID === frame.id)?.operation === 'update'
          ? 'frame.updated'
          : 'frame.added';
        this.emitRuntimeEvent(eventType, { sessionID, frame, commit });
      }
      this.emitRuntimeEvent('commit', { sessionID, commit, frames: Array.isArray(frames) ? frames.slice() : [] });
      // Runtime events and the store's commit listener hold the original
      // frames array for persistence; the in-memory map/history can now drop
      // duplicate tool results and finished tool args/previews.
      if (Array.isArray(frames) && frames.length > 0)
        frameEngine.flushFrameMemoryPayloads?.(frames.map((frame) => frame?.id).filter(Boolean), { preserveThinking: true });
    };

    frameEngine.on('frame:phantom', phantomHandler);
    frameEngine.on('commit', commitHandler);

    let routerOptions = { services: this.routerServices() };
    let disconnects = [
      () => {
        frameEngine.off('frame:phantom', phantomHandler);
        frameEngine.off('commit', commitHandler);
      },
      this.frameStore.connect(frameEngine, {
        sessionID: session.id,
        // Persist-then-route: the router is driven only after the store confirms
        // the committed frames are durable, so no turn acts on unpersisted state.
        onCommitted: ({ commit, frames }) => {
          this.frameRouter?.enqueueCommit?.(frameEngine, commit, session, routerOptions, frames);
        },
      }),
    ];

    return () => {
      for (let disconnect of disconnects)
        disconnect?.();
    };
  },

  connectTokenUsage(tokenUsage) {
    if (!tokenUsage || typeof tokenUsage.on !== 'function')
      return null;

    let handler = (event) => {
      this.emitRuntimeEvent('tokens.updated', event || {
        tokenUsage: typeof tokenUsage.snapshot === 'function' ? tokenUsage.snapshot() : {},
        sessionTokenUsage: typeof tokenUsage.bySessionSnapshot === 'function' ? tokenUsage.bySessionSnapshot() : {},
      });
    };
    tokenUsage.on('updated', handler);
    return () => tokenUsage.off?.('updated', handler);
  }
};

export function installLifecycleMethods(prototype) {
  installRuntimeMethods(prototype, lifecycleMethods);
}
