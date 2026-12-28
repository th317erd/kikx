'use strict';

import { pathsFromItems, readJSONFiles } from './aeordb-file-utils.mjs';
import { writeIndexConfigs } from '../database/index-configs.mjs';
import { buildGlobalIndexConfigs, buildSessionIndexConfigs } from './frame-store-indexes.mjs';
import {
  normalizeLimit,
  normalizeOffset,
  resolveSessionID,
  shouldFallbackToShallowSessionList,
  uniqueStrings,
} from './frame-store-normalizers.mjs';
import { compareSessionOrder } from './frame-store-ordering.mjs';
import {
  commitPath,
  framePath,
  normalizeRoot,
  pathSegmentAfter,
  refPath,
  sessionPath,
  shouldIgnoreSessionDirectory,
} from './frame-store-paths.mjs';
import { DEFAULT_ROOT_PATH } from './frame-store-constants.mjs';

export class FrameStoreSessionBase {
  constructor(options = {}) {
    let db = options.db || options.aeordb;
    let { rootPath = DEFAULT_ROOT_PATH, extraSessionIndexes = null } = options;

    if (!db)
      throw new TypeError('FrameStore requires db (or the aeordb alias)');

    this.aeordb = db;
    this.db = db;
    this.rootPath = normalizeRoot(rootPath);
    this.extraSessionIndexes = typeof extraSessionIndexes === 'function' ? extraSessionIndexes : null;
    this._writeChain = Promise.resolve();
  }

  connect(frameEngine, options = {}) {
    if (!frameEngine || typeof frameEngine.on !== 'function')
      throw new TypeError('connect() requires a FrameEngine-compatible event emitter');

    let handler = ({ commit, frames }) => {
      let sessionID = options.sessionID || resolveSessionID(frames);
      // Persist-then-route: downstream work (the router) only runs once the write
      // chain has durably stored the commit, and flush() includes it.
      let onCommitted = typeof options.onCommitted === 'function'
        ? () => options.onCommitted({ commit, frames })
        : null;
      this.enqueueSaveCommit(sessionID, commit, frames, frameEngine, onCommitted);
    };

    frameEngine.on('commit', handler);
    return () => frameEngine.off('commit', handler);
  }

  enqueueSaveCommit(sessionID, commit, frames, frameEngine, onCommitted = null) {
    let save = this._writeChain.then(() => this.saveCommit(sessionID, commit, frames, frameEngine));
    // Persist-then-route: post-persist work runs only after a successful save, and
    // is part of the write chain so flush() is a true "stored and dispatched" barrier.
    let settled = typeof onCommitted === 'function'
      ? save.then(() => onCommitted())
      : save;
    this._writeChain = settled.catch(() => {});
    return settled;
  }

  async flush() {
    return await this._writeChain;
  }

  async ensureIndexConfigs() {
    await writeIndexConfigs(this.db, this.indexConfigs());
  }

  indexConfigs() {
    return buildGlobalIndexConfigs(this.rootPath);
  }

  async ensureSessionIndexConfigs(sessionID) {
    if (!sessionID)
      throw new TypeError('ensureSessionIndexConfigs() requires sessionID');

    await writeIndexConfigs(this.db, this.sessionIndexConfigs(sessionID));
  }

  sessionIndexConfigs(sessionID) {
    let driverID = this.aeordb?.driverID || this.aeordb?.constructor?.driverID || null;
    let extras = this.extraSessionIndexes?.() || [];
    if (driverID)
      extras = extras.filter((index) => !Array.isArray(index?.drivers) || index.drivers.length === 0 || index.drivers.includes(driverID));
    return buildSessionIndexConfigs(this.rootPath, sessionID, extras);
  }

  async saveSession(session) {
    if (!session?.id)
      throw new TypeError('saveSession() requires session.id');

    await this.ensureSessionIndexConfigs(session.id);
    await this.saveSessionManifest(session);
  }

  async saveSessionManifest(session) {
    if (!session?.id)
      throw new TypeError('saveSessionManifest() requires session.id');

    await this.aeordb.putFile(this.sessionPath(session.id), session);
  }

  async loadSession(sessionID) {
    if (!sessionID)
      throw new TypeError('loadSession() requires sessionID');

    return await this.aeordb.getFile(this.sessionPath(sessionID));
  }

  async listSessions(options = {}) {
    let limit = normalizeLimit(options.limit, 50);
    let offset = normalizeOffset(options.offset);
    let result;
    let sessionPaths;

    try {
      result = await this.aeordb.listDirectory(`${this.rootPath}/sessions`, {
        depth: -1,
        glob: '**/session.json',
        limit,
        offset,
      });
      sessionPaths = pathsFromItems(result?.items);
    } catch (error) {
      if (error?.status === 404)
        return [];

      if (!shouldFallbackToShallowSessionList(error))
        throw error;

      sessionPaths = await this.listSessionManifestPathsShallow({ limit, offset });
    }

    let sessions = [];
    let reads = await readJSONFiles(this.aeordb, sessionPaths, {
      fallbackOnBatchError: true,
      continueOnError: true,
    });

    for (let read of reads) {
      if (read.error)
        continue;

      let session = read.value;
      if (session?.id)
        sessions.push(session);
    }

    return sessions.sort(compareSessionOrder);
  }

  // Page through every session manifest without a hard 500-session ceiling.
  // Callers that walk all sessions (startup recovery, scheduled-frame fallback)
  // must keep working as the workspace grows; a store that ignores paging is
  // safe because duplicate ids terminate the walk.
  async *iterateSessions({ pageSize = 200, includeDeleted = true } = {}) {
    let size = Number.isInteger(pageSize) && pageSize > 0 ? Math.min(pageSize, 500) : 200;
    let offset = 0;
    let seen = new Set();

    while (true) {
      let page = await this.listSessions({ limit: size, offset });
      if (!Array.isArray(page) || page.length === 0)
        break;

      let fresh = 0;
      for (let session of page) {
        if (!session?.id || seen.has(session.id))
          continue;

        seen.add(session.id);
        fresh++;
        if (!includeDeleted && session.deletedAt)
          continue;
        yield session;
      }

      offset += page.length;
      if (page.length < size || fresh === 0)
        break;
    }
  }

  async listSessionManifestPathsShallow(options = {}) {
    let result;
    try {
      result = await this.aeordb.listDirectory(`${this.rootPath}/sessions`, {
        depth: 1,
        limit: options.limit,
        offset: options.offset,
      });
    } catch (error) {
      if (error?.status === 404)
        return [];

      throw error;
    }
    let paths = [];

    for (let item of result?.items || []) {
      let itemPath = item.path || item['@path'];
      if (!itemPath || shouldIgnoreSessionDirectory(itemPath))
        continue;

      let sessionID = pathSegmentAfter(`${this.rootPath}/sessions`, itemPath);
      if (!sessionID)
        continue;

      paths.push(this.sessionPath(decodeURIComponent(sessionID)));
    }

    return uniqueStrings(paths);
  }

  async loadSessionManifests(sessionIDs) {
    let paths = sessionIDs.map((sessionID) => this.sessionPath(sessionID));
    let reads = await readJSONFiles(this.aeordb, paths, {
      fallbackOnBatchError: true,
      continueOnError: true,
    });
    let sessions = new Map();

    for (let read of reads) {
      if (read.error || !read.value?.id)
        continue;

      sessions.set(read.value.id, read.value);
    }

    return sessions;
  }

  sessionPath(sessionID) {
    return sessionPath(this.rootPath, sessionID);
  }

  commitPath(sessionID, commit) {
    return commitPath(this.rootPath, sessionID, commit);
  }

  framePath(sessionID, frame) {
    return framePath(this.rootPath, sessionID, frame);
  }

  refPath(sessionID, refName) {
    return refPath(this.rootPath, sessionID, refName);
  }
}
