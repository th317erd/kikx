'use strict';

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import { AppContext } from '../../../src/core/app/app-context.mjs';
import { AeorDBClient } from '../../../src/core/aeordb/aeordb-client.mjs';
import {
  parseMentionReferences,
  resolveMentionActors,
} from '../../../src/core/mentions/index.mjs';
import { createServer } from '../../../src/server/create-server.mjs';
import { openPropertiesStore } from '../../../src/core/properties/store.mjs';
import { CORE_TAG_DEFINITIONS } from '../../../src/core/tags/tag-definitions.mjs';
import { frameMatchesWindowFilters } from '../../../src/shared/frame-window-filters.mjs';

let cachedOpenAIAPIKey = null;

export async function loadStagehandOpenAIAPIKey(options = {}) {
  let envKey = firstNonEmpty(
    process.env.KIKX_STAGEHAND_OPENAI_API_KEY,
    process.env.OPENAI_API_KEY,
  );
  if (envKey)
    return envKey;

  // Ollama mode (owner, 2026-11-14: "Is it possible to use Ollama for
  // Stagehand?") — YES, natively: Stagehand routes `ollama/<model>` through
  // getAISDKLanguageModel and lists ollama in providersWithoutApiKey, so no
  // credential exists to fetch. An explicitly configured ollama model takes
  // the keyless path immediately (no AeorDB round-trip at all).
  if (String(process.env.KIKX_STAGEHAND_MODEL || '').trim().startsWith('ollama/')) {
    ensureOllamaHost();
    return 'ollama-keyless';
  }

  // Memoize across tests in one process: exchanging the AeorDB root key on every
  // test trips AeorDB auth rate limiting when many UI tests run together.
  if (cachedOpenAIAPIKey != null && !options.force)
    return cachedOpenAIAPIKey;

  // The AeorDB key source is DEAD by owner ruling (:6830 retired) — a dead
  // resolver must degrade, not take the whole lane down with ECONNREFUSED
  // (measured 2026-11-14: all 28 stagehand tests died at infra level).
  try {
    cachedOpenAIAPIKey = await resolveStagehandOpenAIAPIKey(options);
  } catch (error) {
    console.warn(`[stagehand] key source unreachable (${String(error?.message || error).slice(0, 120)}) — falling back to keyless Ollama`);
    cachedOpenAIAPIKey = '';
  }
  if (cachedOpenAIAPIKey)
    return cachedOpenAIAPIKey;

  // Keyless fallback — owner ruling (2026-11-14, supersedes the earlier MiMo
  // pick after side-by-side controls): "Let's stick with DeepSeek then.
  // Proceed with fixing all the tests on this model." DeepSeek measured
  // 11/28 vs MiMo 7/28 with ZERO empty responses in the lane, and it passes
  // the structured-JSON tests MiMo failed. Default set BEFORE any
  // `new Stagehand(...)` so every test's env-read picks it up, and its
  // empty-key skip guard sees a non-empty placeholder instead of skipping.
  if (!String(process.env.KIKX_STAGEHAND_MODEL || '').trim())
    process.env.KIKX_STAGEHAND_MODEL = 'ollama/deepseek-v4.1-flash:cloud';
  ensureOllamaHost();
  return 'ollama-keyless';
}

function ensureOllamaHost() {
  // The SDK's ollama provider reads OLLAMA_HOST; pin the IPv4 loopback —
  // `localhost` resolving to ::1 is a classic silent-refused against a v4-only
  // service.
  if (!String(process.env.OLLAMA_HOST || '').trim())
    process.env.OLLAMA_HOST = 'http://127.0.0.1:11434';
}

async function resolveStagehandOpenAIAPIKey(options = {}) {
  let env = await readEnvFile(options.envPath || '.env.dev');
  let rootKey = firstNonEmpty(process.env.AEORDB_ROOT_KEY, env.AEORDB_ROOT_KEY);
  if (!rootKey)
    return '';

  let baseURL = firstNonEmpty(process.env.AEORDB_URL, env.AEORDB_URL, 'http://127.0.0.1:6830');
  let agentName = firstNonEmpty(options.agentName, process.env.KIKX_STAGEHAND_AGENT_NAME, 'Test 1');
  // Reuse an existing JWT when one is provided (the test runner exchanges the
  // root key once and passes AEORDB_TOKEN to every child process). AeorDB JWTs
  // are valid for days, so re-exchanging per process is both wasteful and the
  // cause of auth-token rate limiting under parallel test runs.
  let token = firstNonEmpty(process.env.AEORDB_TOKEN);
  if (!token) {
    let bootstrapClient = new AeorDBClient({ baseURL, fetchImpl: globalThis.fetch });
    let tokenResult = await bootstrapClient.exchangeAPIKey(rootKey);
    token = tokenResult.token;
  }

  let aeordb = new AeorDBClient({
    baseURL,
    token,
    fetchImpl: globalThis.fetch,
  });

  let listing;
  try {
    listing = await aeordb.listDirectory('/kikx/agents', {
      depth: -1,
      glob: '**/agent.json',
      limit: 500,
    });
  } catch (error) {
    if (error?.status === 404)
      return '';

    throw error;
  }

  let paths = [];
  for (let item of listing?.items || []) {
    if (item?.path)
      paths.push(item.path);
  }

  if (paths.length === 0)
    return '';

  let files = await aeordb.fetchFiles(paths);
  let fallbackAPIKey = '';
  for (let path of paths) {
    let agent = parseAgentFile(files?.[path]);
    if (agent?.name === agentName)
      return firstNonEmpty(agent.secrets?.apiKey, agent.secrets?.openaiApiKey, agent.secrets?.openAIAPIKey);

    fallbackAPIKey ||= firstNonEmpty(agent?.secrets?.apiKey, agent?.secrets?.openaiApiKey, agent?.secrets?.openAIAPIKey);
  }

  return fallbackAPIKey;
}

// Where a browser actually lives on this machine, in order: an explicit override,
// then PATH-installed builds, then the download caches.
//
// The caches were missing, and that made this resolver lie. Playwright and
// Puppeteer both install a working Chrome under `~/.cache`; neither puts it on
// PATH. So a machine that ran `npx playwright install` HAD a browser while this
// function reported none, and two specs (`aeor-framework-playwright.mjs`,
// `inbox-frame-visual-parity-playwright.mjs`) launched with no `executablePath`
// and hard-failed instead of running or skipping like the other ten. That is
// worse than a missing check: it turns a coverage gap into a red lane, and a red
// lane everybody knows is bogus is a red lane nobody reads.
function listCachedChromes() {
  let found = [];
  let seen = new Set();

  let probe = (dir) => {
    let entries;
    try {
      entries = fsSync.readdirSync(dir, { withFileTypes: true });
    } catch (_error) {
      return;
    }

    for (let entry of entries) {
      if (!entry.isDirectory())
        continue;

      // Puppeteer: chrome/linux-<version>/chrome-linux64/chrome
      // Playwright: chromium-<rev>/chrome-linux/chrome
      for (let relative of [
        'chrome-linux64/chrome',
        'chrome-linux/chrome',
        'chrome-linux/headless_shell',
      ]) {
        let candidate = path.join(dir, entry.name, relative);
        if (!seen.has(candidate) && fsSync.existsSync(candidate)) {
          seen.add(candidate);
          found.push({ candidate, version: entry.name });
        }
      }
    }
  };

  let home = process.env.HOME || "";
  if (home) {
    probe(path.join(home, '.cache', 'puppeteer', 'chrome'));
    probe(path.join(home, '.cache', 'ms-playwright'));
  }

  // Newest cache directory first, compared NUMERICALLY. A plain string sort is
  // wrong here and was visibly wrong on this machine: 'linux-146.0.7680.153'
  // sorts before 'linux-146.0.7680.76' because '1' < '7', so the resolver
  // returned the older browser while claiming to pick the newest.
  let versionKey = (name) => (name.match(/\d+/g) || []).map(Number);
  let compare = (left, right) => {
    let a = versionKey(left);
    let b = versionKey(right);
    for (let index = 0; index < Math.max(a.length, b.length); index++) {
      let delta = (a[index] ?? -1) - (b[index] ?? -1);
      if (delta !== 0)
        return delta;
    }
    return 0;
  };
  found.sort((left, right) => compare(right.version, left.version));
  return found.map((item) => item.candidate);
}

export function findChromeExecutable() {
  for (let candidate of [
    process.env.KIKX_STAGEHAND_CHROME_PATH,
    process.env.CHROME_PATH,
    '/opt/google/chrome/chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    ...listCachedChromes(),
  ]) {
    if (candidate && fsSync.existsSync(candidate))
      return candidate;
  }

  return '';
}

// Waits until the lazy scrollview has genuinely finished growing, before a spec
// samples geometry. Fixed sleeps were the source of the failures that kept the
// ui:puppeteer lane red under parallel load: the settle state they were guessing
// at arrives after a variable number of page loads, and under CPU contention
// (16 concurrent Chromes) it arrives much later than any fixed sleep allows for.
//
// Two measured facts shape this predicate:
//
// 1. The layout must be stable too, not just the scroll offset. A page load can
//    finish, re-mount items and change scrollHeight while scrollTop and the focal
//    frame id hold still, so id+scrollTop alone is not enough.
// 2. The stability window must OUTLAST the app's own settle timers. The
//    scrollview debounces page loads at 100ms (`page-load-debounce`), the adapter
//    holds a user-page anchor for 220ms after the last load, and the vendor
//    expires a pending scrollToPage() transaction at 1500ms
//    (aeor-scrollview.js:1081). A window shorter than those returns during a
//    lull BETWEEN two page loads.
//
// Fact 2 is not hypothetical. A traced 6-way run reported quiet after 3 samples
// of 100ms with itemCount 599; the list then collapsed to 119 and re-grew
// 238 -> 475 -> 713 -> 832 on its way to a settled 951. Sampling geometry on
// that plateau is what produced the lane's frame_601 -> frame_224 jump: 13724px
// of pages inserted above the viewport with scrollTop left uncompensated.
export async function waitForScrollviewSettled(page, options = {}) {
  let {
    timeout = 30000,
    interval = 100,
    // 1800ms > the vendor's 1500ms pendingPage expiry, so a quiet run cannot
    // straddle a transaction that is about to be force-cleared.
    settleWindowMs = 1800,
    label = '',
  } = options;
  let startedAt = Date.now();
  let deadline = startedAt + timeout;
  let previous = null;
  let quietSince = null;
  let trace = Boolean(process.env.KIKX_WAIT_TRACE);
  let history = [];

  while (Date.now() < deadline) {
    let sample = await page.evaluate(() => {
      let list = document.querySelector('.kikx-frame-list');
      if (!list)
        return null;
      let host = list.closest('aeor-scrollview');
      let listTop = list.getBoundingClientRect().top;
      let items = [ ...document.querySelectorAll('kikx-frame-item[data-frame-id]') ];
      let focal = items.find((candidate) => candidate.getBoundingClientRect().bottom > listTop);
      return {
        // In-flight lazy pages, per the vendor scrollview's own bookkeeping.
        loading: host?._loading?.size ?? 0,
        // A pending explicit scrollToPage() transaction has not placed the
        // viewport yet, so anything measured now is pre-jump geometry.
        pendingPage: host?._pendingPage ?? null,
        loadingMore: host?._loadState?.direction ?? 'idle',
        id: focal?.dataset?.frameId || null,
        scrollTop: Math.round(list.scrollTop),
        scrollHeight: Math.round(list.scrollHeight),
        itemCount: items.length,
      };
    }).catch(() => null);

    let now = Date.now();
    let quiet = Boolean(sample)
      && sample.loading === 0
      && (sample.pendingPage === null || sample.pendingPage === undefined)
      && previous !== null
      && sample.id === previous.id
      && sample.scrollTop === previous.scrollTop
      && sample.scrollHeight === previous.scrollHeight
      && sample.itemCount === previous.itemCount;

    if (!quiet)
      quietSince = null;
    else if (quietSince === null)
      quietSince = now;

    previous = sample;
    if (trace && history.length < 80)
      history.push({ t: now - startedAt, quiet, ...sample });

    if (quietSince !== null && now - quietSince >= settleWindowMs) {
      if (trace)
        console.error(`WAIT_OK${label ? `[${label}]` : ''} elapsed=${now - startedAt} window=${now - quietSince} history=${JSON.stringify(history)}`);
      return sample;
    }

    await new Promise((resolve) => setTimeout(resolve, interval));
  }

  // Throwing matters: returning the last partial sample made a timed-out wait
  // indistinguishable from a settled viewport, so a spec could assert against
  // half-loaded geometry and still report either a clean pass or a baffling
  // failure. A timeout is a fact about the run and must surface as one.
  if (trace)
    console.error(`WAIT_TIMEOUT${label ? `[${label}]` : ''} elapsed=${Date.now() - startedAt} history=${JSON.stringify(history)}`);
  throw new Error(
    `waitForScrollviewSettled${label ? ` (${label})` : ''} timed out after ${timeout}ms`
    + `; last sample: ${JSON.stringify(previous)}`,
  );
}

export async function startStagehandUIServer(options = {}) {
  // Fixture plugins on disk are unsigned by design. The production default is
  // `required`, which fails closed with no configured keys and therefore refuses
  // every one of them, so the surface under test never registers and the spec
  // times out waiting for it (plugin-view-focus hit exactly this). Loader-driven
  // test servers run under the development mode, as .env.dev does; a spec that
  // pins an explicit mode — plugin-signature-required-playwright does — stays
  // authoritative because this only fills an unset value.
  if (options.pluginPaths && !process.env.KIKX_PLUGIN_SIGNATURE_MODE)
    process.env.KIKX_PLUGIN_SIGNATURE_MODE = 'unsafe';

  let agents = Array.isArray(options.agents) ? options.agents : [];
  let teams = Array.isArray(options.teams) ? options.teams : [];
  let providers = Array.isArray(options.providers) ? options.providers : [];
  let tokenUsage = options.tokenUsage || createTokenUsageStub(
    options.tokenUsageSnapshot || {},
    options.tokenUsageBySessionSnapshot || {},
  );
  let frameRuntime = options.frameRuntime || new StagehandFrameRuntime({
    sessions: options.sessions || [],
    agents,
  });
  let agentManager = createAgentManagerStub(agents, providers);
  let context = new AppContext({
    // The stub below is an auth-SERVICE double (requestMagicLink /
    // verifyMagicLink / exchangeAPIKey / refreshToken), not a database. It must
    // be injected under `authService`, otherwise create-server builds the real
    // auth service on top of it, `magicLinks.consume()` throws, and every spec
    // dies on a 401 sign-in screen instead of reaching an authenticated session.
    // It stays under `aeordb` as well so the legacy db alias keeps resolving.
    authService: createAuthStub(),
    aeordb: createAuthStub(),
    agentManager,
    teamManager: createTeamManagerStub(teams),
    frameRuntime,
    tokenUsage,
    ...(options.toolOutputStore ? { toolOutputStore: options.toolOutputStore } : {}),
    ...(options.compactionService ? { compactionService: options.compactionService } : {}),
    ...(options.pluginPaths ? {} : { pluginLoadPromise: Promise.resolve() }),
  });
  // Isolated properties (option): a per-fixture :memory: sqlite store injected
  // via createServer's options.propertiesStore seam (properties-boot: injected
  // store skips the open entirely). Needed by specs that WRITE theme/values:
  // with the lane's .env.dev the default store is the SHARED dev Postgres and
  // fixture accounts share the id stagehand-test-user — one spec's purple/green
  // PUT shifted a LATER spec's accent-dependent contrast (measured: your
  // settings-select saw 2.86:1 against a baseline of 4.06:1, 2026-11-14).
  let isolatedProperties = options.isolatedProperties
    ? await openPropertiesStore({ driver: 'sqlite' })
    : null;
  let server = await createServer({
    context,
    ...(options.pluginPaths ? { pluginPaths: options.pluginPaths } : {}),
    ...(isolatedProperties ? { propertiesStore: isolatedProperties } : {}),
  });
  let baseURL = await listen(server);

  return {
    baseURL,
    context,
    frameRuntime,
    tokenUsage,
    agentManager,
    async close() {
      await closeServer(server);
      if (isolatedProperties) {
        try { await isolatedProperties.close(); } catch (_error) { /* already closed with the server cycle */ }
      }
    },
  };
}

class StagehandFrameRuntime extends EventEmitter {
  constructor(options = {}) {
    super();
    let sessions = Array.isArray(options) ? options : options.sessions || [];
    this.agents = Array.isArray(options.agents) ? options.agents : [];
    this.sessions = sessions.length > 0
      ? sessions.map((session) => normalizeSession(session))
      : [ normalizeSession({ id: 'session_1', title: 'Session 1' }) ];
    this.framesBySessionID = new Map();
    this.nextSessionNumber = this.sessions.length + 1;
    // Live run state, mirroring production's session entries. Without these the
    // cancel route throws "Agent cancellation requires a frame runtime" and a
    // browser test that asserts "a POST was sent" passes while the server did
    // nothing at all (measured 2026-12-05: every cancel shape answered 500).
    this.entriesBySessionID = new Map();
    for (let session of this.sessions)
      this._entryFor(session.id);
  }

  // Tests need a way to say "this agent is mid-turn"; production fills
  // activeAgentRuns when a turn starts. Exposed deliberately so a browser spec
  // can distinguish "the STOP reached a running mind" from "it reached nobody".
  startAgentRun(sessionID, agentID) {
    let entry = this._entryFor(sessionID);
    entry.activeAgentRuns.set(agentID, { agentID, startedAt: Date.now() });
    return agentID;
  }

  _entryFor(sessionID) {
    let entry = this.entriesBySessionID.get(sessionID);
    if (entry)
      return entry;
    entry = {
      activeAgentRuns: new Map(),
      cancelledAgents: new Set(),
      sessionSuspension: null,
    };
    this.entriesBySessionID.set(sessionID, entry);
    return entry;
  }

  // Production contract (src/core/runtime/frame-runtime-sessions.mjs): returns
  // the ids actually cancelled, or [] when nothing was running. A null target
  // means "every running agent in this session".
  cancelAgentRuns(sessionID, targetAgentID = null) {
    let entry = this.entriesBySessionID.get(sessionID);
    if (!entry?.activeAgentRuns)
      return [];
    let target = targetAgentID ? String(targetAgentID) : null;
    let cancelled = [];
    for (let agentID of [ ...entry.activeAgentRuns.keys() ]) {
      if (target && agentID !== target)
        continue;
      entry.cancelledAgents.add(agentID);
      cancelled.push(agentID);
    }
    return cancelled;
  }

  hasAgentCancellation(sessionID, agentID) {
    return Boolean(this.entriesBySessionID.get(sessionID)?.cancelledAgents?.has(agentID));
  }

  listActiveAgentRuns(sessionID) {
    return [ ...(this.entriesBySessionID.get(sessionID)?.activeAgentRuns?.keys() || []) ];
  }

  // Production contract (src/core/runtime/frame-runtime-session-suspension.mjs).
  suspendSession(sessionID, options = {}) {
    let entry = this.entriesBySessionID.get(sessionID);
    if (!entry)
      return false;
    let agentIDs = Array.isArray(options.agentIDs) ? options.agentIDs : [];
    let prior = entry.sessionSuspension?.active ? entry.sessionSuspension : null;
    let suspended = new Set(prior?.suspendedAgentIDs || []);
    for (let agentID of agentIDs)
      suspended.add(agentID);
    entry.sessionSuspension = {
      active: true,
      suspendedAt: options.suspendedAt || prior?.suspendedAt || Date.now(),
      suspendedByUserID: options.userID || null,
      coordinatorAgentID: options.coordinatorAgentID || entry.session?.coordinatorAgentID || null,
      reason: options.reason || 'user-suspend',
      suspendedAgentIDs: suspended,
    };
    for (let agentID of suspended)
      entry.cancelledAgents.add(agentID);
    return true;
  }

  getSessionSuspension(sessionID) {
    let suspend = this.entriesBySessionID.get(sessionID)?.sessionSuspension;
    if (!suspend?.active)
      return null;
    return {
      active: true,
      suspendedAt: suspend.suspendedAt,
      suspendedByUserID: suspend.suspendedByUserID,
      coordinatorAgentID: suspend.coordinatorAgentID,
      reason: suspend.reason,
      suspendedAgentIDs: [ ...suspend.suspendedAgentIDs ],
    };
  }

  isSessionSuspended(sessionID) {
    return Boolean(this.entriesBySessionID.get(sessionID)?.sessionSuspension?.active);
  }

  isAgentSuspended(sessionID, agentID) {
    let suspend = this.entriesBySessionID.get(sessionID)?.sessionSuspension;
    return Boolean(suspend?.active && agentID && suspend.suspendedAgentIDs?.has(agentID));
  }

  suspendAgent(sessionID, agentID) {
    let entry = this.entriesBySessionID.get(sessionID);
    if (!entry || !agentID)
      return false;
    entry.sessionSuspension ||= {
      active: true,
      suspendedAt: Date.now(),
      suspendedByUserID: null,
      coordinatorAgentID: entry.session?.coordinatorAgentID || null,
      reason: 'agent-suspend',
      suspendedAgentIDs: new Set(),
    };
    entry.sessionSuspension.active = true;
    entry.sessionSuspension.suspendedAgentIDs.add(agentID);
    entry.cancelledAgents.add(agentID);
    return true;
  }

  // In-memory fixture: there is no store to flush to, so persisting is a no-op
  // that exists so the production path can call it without a TypeError.
  async persistSessionSuspension() {
    return true;
  }

  async listSessions(options = {}) {
    let offset = options.offset || 0;
    let limit = options.limit || this.sessions.length;
    let listed = options.includeDeleted === true
      ? this.sessions.slice()
      : this.sessions.filter((session) => !session.deletedAt);
    return listed.slice(offset, offset + limit);
  }

  async createSession(input = {}) {
    let session = normalizeSession({
      id: `session_${this.nextSessionNumber}`,
      title: input.title || `Session ${this.nextSessionNumber}`,
      parentSessionID: input.parentSessionID || null,
      generation: input.generation,
    });
    this.nextSessionNumber++;
    this.sessions.push(session);
    this.emitEvent('session.saved', {
      sessionID: session.id,
      session,
    });
    return session;
  }

  // Production contract: the server page index counts raw frames from the
  // OLDEST frame (order ASC), and window bounds read oldest-first. The
  // in-memory fixture stored arrays exactly as fixtures set them — an
  // unsorted set inverted the bounds (measured 2026-11-14: oldestOrder 2 /
  // newestOrder 1 → the page-source window filter required order>=2 AND
  // order<=1, dropped every head, and rendered an empty thread over a full
  // store).
  _sortedFrames(sessionID) {
    return [ ...(this.framesBySessionID.get(sessionID) || []) ]
      .sort((a, b) => (Number(a?.order) || 0) - (Number(b?.order) || 0));
  }

  async listFrames(sessionID) {
    return this._sortedFrames(sessionID);
  }

  // Minimal live-entry access for the compaction retry route: it resolves the
  // session and a frame-engine-like reader over the in-memory frames so an
  // unknown frame is a 404 just like production.
  requireSessionEntry(sessionID) {
    let session = this.sessions.find((candidate) => candidate.id === sessionID) || null;
    if (!session) {
      let error = new Error(`Unknown session: ${sessionID}`);
      error.status = 404;
      throw error;
    }

    // MUST be the same array instance the store holds. `|| []` here created a
    // detached array whenever the session had no frames yet, so a merged
    // suspension notice was written into an orphan and the transcript stayed
    // empty while every other assertion passed (measured 2026-12-05).
    let frames = this.framesBySessionID.get(sessionID);
    if (!frames) {
      frames = [];
      this.framesBySessionID.set(sessionID, frames);
    }
    let runtime = this;
    return {
      session,
      frameEngine: {
        get: (frameID) => frames.find((frame) => frame.id === frameID) || null,
        idGenerator: () => `frame_${frames.length + 1}_${Math.random().toString(36).slice(2, 8)}`,
        // Production merge appends committed frames and notifies listeners. The
        // suspension notice travels this path, so a fixture without merge could
        // never show that a stop had happened.
        merge(committed) {
          let added = [];
          for (let frame of committed || []) {
            frame.order = frames.length + 1;
            frames.push(frame);
            added.push(frame);
            runtime.emitEvent('frame.added', { sessionID, frame });
          }
          if (added.length > 0) {
            session.messageCount = frames.length;
            runtime.emitEvent('session.saved', { sessionID, session });
          }
          return added;
        },
      },
    };
  }

  async listFrameWindow(sessionID, options = {}) {
    let limit = Number.isInteger(options.limit) ? options.limit : 100;
    let before = options.before;
    // Use the production predicate, including the Hidden gate. A hand-copied
    // `hidden !== true` filter is how this fixture drifted from the server
    // before; the browser lane must exercise the same visibility policy.
    let filters = options.filters ?? null;
    // Query matching remains covered by the production/store specs; this
    // fixture models the visibility gate without reimplementing fuzzy search.
    let frames = this._sortedFrames(sessionID)
      .filter((frame) => frameMatchesWindowFilters(frame, filters, ''));
    let eligible = before == null
      ? frames
      : frames.filter((frame) => frame.order == null || frame.order < before);
    let windowFrames = eligible.slice(-limit);
    return {
      frames: windowFrames,
      total: frames.length,
      hasMore: eligible.length > windowFrames.length,
      oldestOrder: windowFrames[0]?.order ?? null,
      newestOrder: windowFrames[windowFrames.length - 1]?.order ?? null,
    };
  }

  async listFramePageIndex(sessionID, options = {}) {
    let pageSize = Math.max(1, Number(options.pageSize) || 120);
    let frames = this._sortedFrames(sessionID);
    return {
      pageSize,
      totalRawFrames: frames.length,
      totalPages: frames.length > 0 ? Math.ceil(frames.length / pageSize) : 0,
      oldestOrder: frames[0]?.order ?? null,
      newestOrder: frames[frames.length - 1]?.order ?? null,
    };
  }

  async listFramePage(sessionID, options = {}) {
    let pageIndex = Math.max(0, Math.trunc(Number(options.pageIndex) || 0));
    let index = await this.listFramePageIndex(sessionID, options);
    let start = pageIndex * index.pageSize;
    let frames = this._sortedFrames(sessionID).slice(start, start + index.pageSize);
    return {
      ...index,
      pageIndex,
      frames,
      hasMoreBefore: pageIndex > 0,
      hasMoreAfter: pageIndex + 1 < index.totalPages,
      oldestOrder: frames[0]?.order ?? null,
      newestOrder: frames[frames.length - 1]?.order ?? null,
    };
  }

  // Whole-session frame counts, the server answer behind the filter popup's
  // badges. The real runtime derives these from frame PATHS without reading
  // bodies; the fixture has the frames in memory, so it can tally them
  // directly. It must exist here at all: without it the route 500s and the
  // client renders a null badge for every row, which looks identical to "the
  // counts are broken" rather than "the fixture is incomplete".
  //
  // Deleted is deliberately null: in production it is a body field, and the
  // popup renders no badge rather than a confidently wrong one. The fixture
  // mirrors that shape so the popup's null handling is exercised.
  async countSessionFrames(sessionID) {
    let frames = this.framesBySessionID.get(sessionID) || [];
    let counts = { user: 0, agent: 0, question: 0, session: 0, tools: 0, commands: 0, compaction: 0, deleted: null };
    for (let frame of frames) {
      if (!frame || frame.hidden === true || frame.phantom === true)
        continue;

      let type = typeof frame.type === 'string' ? frame.type : '';
      if (type === 'UserMessage' || type === 'UserDraft')
        counts.user += 1;
      else if (type === 'AgentMessage' || type === 'AgentProgress')
        counts.agent += 1;
      else if (type === 'Question')
        counts.question += 1;
      else if (type === 'CompactionFrame')
        counts.compaction += 1;
      else if (type === 'SessionFrame' || type === 'SessionCreatedFrame')
        counts.session += 1;

      // Tools by shape, matching the shared taxonomy: any *ToolFrame plus the
      // two generic names. Commands are a subset of tools.
      let isTool = type === 'ToolCall' || type === 'ToolResult' || type.endsWith('ToolFrame');
      if (isTool)
        counts.tools += 1;
      if (type === 'ShellToolFrame' || type === 'CommandResult')
        counts.commands += 1;
    }

    return { counts, total: frames.length, scanned: frames.length, truncated: false };
  }

  async listSessionPreviews(sessionIDs = [], options = {}) {
    let previewCount = Number.isInteger(options.previewCount) ? options.previewCount : 5;
    return sessionIDs.map((sessionID) => {
      let session = this.sessions.find((candidate) => candidate.id === sessionID) || null;
      let frames = (this.framesBySessionID.get(sessionID) || [])
        .filter((frame) => frame && frame.hidden !== true && frame.deleted !== true && frame.phantom !== true);
      let heads = frames.slice(-previewCount);
      return {
        sessionID,
        session,
        heads,
        truncated: frames.length > previewCount,
        error: session ? null : 'session not found',
      };
    });
  }

  async updateSession(sessionID, input = {}) {
    let session = this.sessions.find((candidate) => candidate.id === sessionID);
    if (!session) {
      let error = new Error(`Unknown session: ${sessionID}`);
      error.status = 404;
      throw error;
    }

    if (Object.hasOwn(input, 'title'))
      session.title = input.title || session.title;
    if (Object.hasOwn(input, 'deletedAt'))
      session.deletedAt = input.deletedAt || null;
    if (Object.hasOwn(input, 'participantAgentIDs'))
      session.participantAgentIDs = Array.isArray(input.participantAgentIDs) ? input.participantAgentIDs : [];
    if (Object.hasOwn(input, 'teamIDs'))
      session.teamIDs = Array.isArray(input.teamIDs) ? input.teamIDs : [];
    session.updatedAt = Date.now();
    this.emitEvent('session.saved', {
      sessionID: session.id,
      session,
    });
    return session;
  }

  // Composer drafts route (GET .../composer/drafts): the real method landed in
  // frame-runtime-composer and this fixture stub never grew it — the route 500s
  // (measured 2026-11-14). An empty, honest fixture answer.
  async listComposerDrafts() {
    return { entries: [], drafts: [], hasMore: false };
  }

  // Soft delete: stamp deletedAt, emit session.saved. Mirrors FrameRuntime so
  // the restore flow is exercised end to end.
  async deleteSession(sessionID) {
    let session = this.sessions.find((candidate) => candidate.id === sessionID);
    if (!session) {
      let error = new Error(`Unknown session: ${sessionID}`);
      error.status = 404;
      throw error;
    }

    let stamp = Date.now();
    session.deletedAt = stamp;
    session.title = session.title || session.id;
    session.updatedAt = stamp;
    this.emitEvent('session.saved', {
      sessionID: session.id,
      session,
    });
    return session;
  }

  async appendUserMessage(sessionID, input = {}) {
    let session = this.sessions.find((candidate) => candidate.id === sessionID);
    if (!session) {
      let error = new Error(`Unknown session: ${sessionID}`);
      error.status = 404;
      throw error;
    }

    let frames = this.framesBySessionID.get(sessionID) || [];
    let frame = {
      id: `frame_${frames.length + 1}`,
      type: 'UserMessage',
      sessionID,
      interactionID: `interaction_${frames.length + 1}`,
      authorType: 'user',
      authorID: input.userID || input.authorID || 'stagehand-test',
      authorDisplayName: input.authorDisplayName || null,
      order: frames.length + 1,
      timestamp: Date.now(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      hidden: false,
      deleted: false,
      content: { text: input.text },
    };
    let mentions = await this.resolveMentions(input.text);
    if (Object.keys(mentions).length > 0)
      frame.mentions = mentions;

    frames.push(frame);
    this.framesBySessionID.set(sessionID, frames);
    session.messageCount = frames.length;
    this.emitEvent('frame.added', {
      sessionID,
      frame,
    });
    this.emitEvent('session.saved', {
      sessionID,
      session,
    });

    return {
      session,
      frame,
      commit: { id: `commit_${frames.length}`, order: frames.length },
    };
  }

  emitEvent(type, payload) {
    let event = { type, ...payload };
    this.emit(type, event);
    this.emit('event', event);
  }

  async resolveMentions(text) {
    let references = parseMentionReferences(text);
    if (references.length === 0)
      return {};

    return await resolveMentionActors(references, {
      agentManager: createAgentManagerStub(this.agents),
    });
  }
}

function createTokenUsageStub(initialSnapshot = {}, initialBySession = {}) {
  // Mirrors production `TokenUsageTracker` (src/core/tokens/token-usage-tracker.mjs):
  // the workspace snapshot AND the per-session attribution (`bySessionSnapshot`).
  // The attribution is not decoration. `GET /api/v1/tokens` and every
  // `tokens.updated` event publish `sessionTokenUsage`, and the status bar's
  // token cell renders the SESSION-SCOPED sum whenever a session sits on the
  // navigation stack (src/client/components/kikx-statusbar.mjs ->
  // statusbar-stats.mjs `statusbarTokensUsed`). A stub without it left the cell
  // at `0` forever, which is exactly how token-status-stagehand timed out at
  // "5,678" (root-caused 2026-12-21: the harness was the liar, not the product).
  let emitter = new EventEmitter();
  let snapshot = initialSnapshot;
  let bySession = initialBySession;
  emitter.snapshot = () => snapshot;
  emitter.bySessionSnapshot = () => bySession;
  emitter.totalTokensUsed = () => totalTokensUsed(snapshot);
  emitter.load = async () => snapshot;
  emitter.setSnapshot = (nextSnapshot, nextBySession = null) => {
    snapshot = nextSnapshot || {};
    // An omitted map keeps the previous attribution rather than silently
    // emptying it: production never un-attributes tokens it already charged.
    if (nextBySession)
      bySession = nextBySession;
    emitter.emit('updated', {
      tokenUsage: snapshot,
      totalTokensUsed: totalTokensUsed(snapshot),
      sessionTokenUsage: bySession,
    });
  };
  return emitter;
}

function totalTokensUsed(snapshot) {
  let total = 0;
  for (let entry of Object.values(snapshot || {})) {
    let value = Number(entry?.tokensUsed);
    if (Number.isFinite(value) && value > 0)
      total += Math.trunc(value);
  }

  return total;
}

function normalizeSession(input = {}) {
  return {
    id: input.id,
    title: input.title || input.id,
    organizationID: input.organizationID || null,
    createdByUserID: input.createdByUserID || null,
    parentSessionID: input.parentSessionID || null,
    generation: Number.isInteger(input.generation) ? input.generation : (input.parentSessionID ? 1 : 0),
    messageCount: input.messageCount || 0,
    participantAgentIDs: Array.isArray(input.participantAgentIDs) ? input.participantAgentIDs : [],
    coordinatorAgentID: input.coordinatorAgentID || null,
    teamIDs: Array.isArray(input.teamIDs) ? input.teamIDs : [],
    createdAt: input.createdAt || Date.now(),
    updatedAt: input.updatedAt || input.createdAt || Date.now(),
    createdClock: input.createdClock || null,
    updatedClock: input.updatedClock || input.createdClock || null,
    deletedAt: input.deletedAt || null,
  };
}

function createAuthStub() {
  let files = new Map();
  let missing = (path) => {
    let error = new Error(`Not found: ${path}`);
    error.status = 404;
    return error;
  };
  let clone = (value) => JSON.parse(JSON.stringify(value));
  // Mutable account: PATCH /api/v1/account goes accountStore -> this.updateUser,
  // and getUser/verifyAccessToken read through it — without this the Save 500s
  // (measured 2026-11-14) and the chip never changes, which is exactly the
  // page predicate the account stagehand test waits on.
  let accountState = {
    id: 'stagehand-test-user',
    name: 'Stagehand Test User',
    email: 'stagehand@test.invalid',
  };
  return {
    files,
    async list() {
      // aeordb.list (questions store): this stub doubles as the aeordb alias,
      // and an empty listing is the honest fixture answer — no questions here.
      return { items: [] };
    },
    async updateUser(id, patch) {
      if (patch && typeof patch === 'object') {
        if (typeof patch.name === 'string' && patch.name.trim())
          accountState.name = patch.name;
        if (typeof patch.email === 'string' && patch.email.trim())
          accountState.email = patch.email;
      }
      return { ...accountState, id: id || accountState.id };
    },
    eventsURL() {
      return 'http://127.0.0.1/system/events';
    },
    async get(path) {
      if (!files.has(path))
        throw missing(path);
      return clone(files.get(path));
    },
    async put(path, body) {
      files.set(path, clone(body));
      return { path };
    },
    async getFile(path) {
      return await this.get(path);
    },
    async putFile(path, body) {
      return await this.put(path, body);
    },
    async listDirectory() {
      return { items: [] };
    },
    async searchFiles() {
      return { results: [], total: 0 };
    },
    async requestMagicLink() {
      return { message: 'sent' };
    },
    async verifyMagicLink() {
      return {
        token: 'stagehand-test-token',
        refresh_token: 'stagehand-test-refresh',
      };
    },
    async verifyAccessToken(token) {
      return {
        id: accountState.id,
        token: token || 'stagehand-test-token',
        email: accountState.email,
        name: accountState.name,
      };
    },
    async getUser(userID) {
      return {
        id: userID || accountState.id,
        email: accountState.email,
        name: accountState.name,
      };
    },
    async ensureAdmin({ email, name = '' } = {}) {
      // create-server boot calls this when an admin email is configured (it
      // became reachable once lanes source .env.dev). Mirror the real
      // signature: { user, created }.
      if (email)
        accountState.email = email;
      if (name)
        accountState.name = name;
      return { user: { ...accountState }, created: false };
    },
    async exchangeAPIKey() {
      return {
        token: 'stagehand-test-token',
        refresh_token: 'stagehand-test-refresh',
      };
    },
    async refreshToken() {
      return {
        token: 'stagehand-test-token',
        refresh_token: 'stagehand-test-refresh',
      };
    },
  };
}

function createAgentManagerStub(agents = [], providers = []) {
  let crownTick = 1_000_000;
  let nextAgentNumber = agents.length + 1;
  return {
    listProviders() {
      return Promise.resolve(providers.slice());
    },
    listTagDefinitions() {
      return CORE_TAG_DEFINITIONS.map((definition) => ({ ...definition }));
    },
    async listAgents() {
      return agents.slice();
    },
    async setAgentCrowned(agentID, crowned) {
      let agent = agents.find((candidate) => candidate.id === agentID);
      if (!agent) {
        let error = new Error(`Unknown agent: ${agentID}`);
        error.status = 404;
        throw error;
      }

      if (crowned === true && !agent.crownedClock) {
        crownTick++;
        agent.crownedAt = crownTick;
        agent.crownedClock = `${String(crownTick).padStart(16, '0')}-000000-test`;
      } else if (crowned === false) {
        agent.crownedAt = null;
        agent.crownedClock = null;
      }

      // Mirror the server: the master set is a rolling top-3.
      let masters = agents
        .filter((candidate) => candidate.crownedClock)
        .sort((a, b) => String(b.crownedClock).localeCompare(String(a.crownedClock)));
      for (let overflow of masters.slice(3)) {
        overflow.crownedAt = null;
        overflow.crownedClock = null;
      }

      return agent;
    },
    async listMasterAgents() {
      return agents
        .filter((candidate) => candidate.crownedClock)
        .sort((a, b) => String(b.crownedClock).localeCompare(String(a.crownedClock)))
        .slice(0, 3);
    },
    async setAgentCompactionBotCrowned(agentID, crowned) {
      let agent = agents.find((candidate) => candidate.id === agentID);
      if (!agent) {
        let error = new Error(`Unknown agent: ${agentID}`);
        error.status = 404;
        throw error;
      }

      if (crowned === true && !agent.compactionCrownedClock) {
        crownTick++;
        agent.compactionCrownedAt = crownTick;
        agent.compactionCrownedClock = `${String(crownTick).padStart(16, '0')}-000000-test`;
      } else if (crowned === false) {
        agent.compactionCrownedAt = null;
        agent.compactionCrownedClock = null;
      }

      // Mirror the server: the compaction-bot set is a rolling top-3, fully
      // independent of the crown list.
      let bots = agents
        .filter((candidate) => candidate.compactionCrownedClock)
        .sort((a, b) => String(b.compactionCrownedClock).localeCompare(String(a.compactionCrownedClock)));
      for (let overflow of bots.slice(3)) {
        overflow.compactionCrownedAt = null;
        overflow.compactionCrownedClock = null;
      }

      return agent;
    },
    // Synchronous snapshot, just like the real manager.
    listCompactionBots() {
      return agents
        .filter((candidate) => candidate.compactionCrownedClock)
        .sort((a, b) => String(b.compactionCrownedClock).localeCompare(String(a.compactionCrownedClock)))
        .slice(0, 3);
    },
    async refreshCompactionBots() {
      return this.listCompactionBots();
    },
    async getAgent(agentID) {
      let agent = agents.find((candidate) => candidate.id === agentID);
      if (agent)
        return agent;

      let error = new Error(`Unknown agent: ${agentID}`);
      error.status = 404;
      throw error;
    },
    async resolveAgent(reference) {
      let lowered = String(reference || '').trim().toLowerCase();
      let agent = agents.find((candidate) => (
        candidate.id === reference
        || candidate.name === reference
        || candidate.name?.toLowerCase() === lowered
      ));
      if (agent)
        return agent;

      let error = new Error(`Agent not found: ${reference}`);
      error.status = 404;
      throw error;
    },
    // Real create/update so the wrapper's POST/PATCH is observable end to end.
    // Validation mirrors the server: unknown provider/fields reject, and a
    // provider's static validateCreateAgent hook runs when present.
    async createAgent(input = {}) {
      let provider = providers.find((candidate) => candidate.pluginID === input.pluginID);
      if (!provider) {
        let error = new Error(`Unknown agent provider: ${input.pluginID || ''}`);
        error.status = 400;
        throw error;
      }

      await validateAgentInput(provider, input, true);

      let agent = {
        id: `agent_${nextAgentNumber++}`,
        name: input.name,
        pluginID: input.pluginID,
        enabled: input.enabled ?? true,
        character: input.character || '',
        config: { ...(input.config || {}) },
        secrets: { ...(input.secrets || {}) },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      agents.unshift(agent);
      return agent;
    },
    async updateAgent(agentID, input = {}) {
      let agent = agents.find((candidate) => candidate.id === agentID);
      if (!agent) {
        let error = new Error(`Unknown agent: ${agentID}`);
        error.status = 404;
        throw error;
      }

      let provider = providers.find((candidate) => candidate.pluginID === (input.pluginID || agent.pluginID));
      await validateAgentInput(provider, { ...input, pluginID: input.pluginID || agent.pluginID }, false);
      Object.assign(agent, {
        name: input.name ?? agent.name,
        config: input.config != null ? { ...agent.config, ...input.config } : agent.config,
        secrets: input.secrets != null ? { ...agent.secrets, ...input.secrets } : agent.secrets,
        updatedAt: Date.now(),
      });
      return agent;
    },
    async deleteAgent() {},
  };
}

// Mirror AgentManager.normalizeInput's validation closely enough for UI tests:
// reject unknown config/secret fields and enforce static `required` flags.
async function validateAgentInput(provider, input, creating) {
  let fields = provider?.configFields || [];
  let configFields = new Set(fields.filter((field) => !field.secret).map((field) => field.name));
  let secretFields = new Set(fields.filter((field) => field.secret).map((field) => field.name));
  let config = input.config || {};
  let secrets = input.secrets || {};

  for (let key of Object.keys(config)) {
    if (!configFields.has(key))
      throw badRequest(`Unknown config field for ${input.pluginID}: ${key}`);
  }

  for (let key of Object.keys(secrets)) {
    if (!secretFields.has(key))
      throw badRequest(`Unknown secret field for ${input.pluginID}: ${key}`);
  }

  if (!creating)
    return;

  for (let field of fields) {
    if (!field.required)
      continue;

    let source = field.secret ? secrets : config;
    if (source[field.name] == null || source[field.name] === '')
      throw badRequest(`${field.name} is required`);
  }

  if (typeof provider?.validateCreateAgent === 'function')
    await provider.validateCreateAgent({ config, secrets, pluginID: input.pluginID });
}

function badRequest(message) {
  let error = new Error(message);
  error.status = 400;
  return error;
}

function createTeamManagerStub(initialTeams = []) {
  let teams = initialTeams.map((team, index) => normalizeTeam(team, index + 1));
  let nextID = teams.length + 1;

  return {
    async listTeams({ limit = teams.length, offset = 0 } = {}) {
      return teams.slice(offset, offset + limit);
    },
    async createTeam(input = {}) {
      let team = normalizeTeam({
        id: `team_${nextID++}`,
        name: input.name,
        members: input.members || [],
      }, nextID);
      teams.unshift(team);
      return team;
    },
    async getTeam(teamID) {
      let team = findTeam(teamID);
      if (team)
        return team;

      throwTeamNotFound(teamID);
    },
    async resolveTeam(reference) {
      let lowered = String(reference || '').trim().toLowerCase();
      let team = teams.find((candidate) => (
        candidate.id === reference
        || candidate.name === reference
        || candidate.name?.toLowerCase() === lowered
      ));
      if (team)
        return team;

      throwTeamNotFound(reference);
    },
    async updateTeam(teamID, input = {}) {
      let index = teams.findIndex((candidate) => candidate.id === teamID);
      if (index < 0)
        throwTeamNotFound(teamID);

      teams[index] = normalizeTeam({
        ...teams[index],
        ...input,
        id: teamID,
        members: input.members ?? teams[index].members,
        updatedAt: Date.now(),
      }, index + 1);
      return teams[index];
    },
    async addMember(teamID, input = {}) {
      let team = await this.getTeam(teamID);
      let member = typeof input === 'string'
        ? { type: 'agent', actorID: input, name: input }
        : normalizeTeamMember(input);
      let members = team.members.filter((candidate) => candidate.type !== member.type || candidate.actorID !== member.actorID);
      members.push(member);
      return await this.updateTeam(teamID, { members });
    },
    async removeMember(teamID, input = {}) {
      let team = await this.getTeam(teamID);
      let actorID = input.actorID || input.id || input.agentID || input.userID;
      let type = input.type || '';
      return await this.updateTeam(teamID, {
        members: team.members.filter((member) => {
          if (member.actorID !== actorID)
            return true;

          return type && member.type !== type;
        }),
      });
    },
    async deleteTeam(teamID) {
      teams = teams.filter((team) => team.id !== teamID);
    },
  };

  function findTeam(teamID) {
    return teams.find((team) => team.id === teamID) || null;
  }
}

function normalizeTeam(input = {}, fallbackIndex = 1) {
  return {
    id: input.id || `team_${fallbackIndex}`,
    name: input.name || `Team ${fallbackIndex}`,
    members: Array.isArray(input.members) ? input.members.map(normalizeTeamMember) : [],
    createdAt: input.createdAt || Date.now(),
    updatedAt: input.updatedAt || input.createdAt || Date.now(),
  };
}

function normalizeTeamMember(input = {}) {
  return {
    type: input.type || 'agent',
    actorID: input.actorID || input.id || input.agentID || input.userID,
    name: input.name || input.username || input.fullName || input.actorID || input.id || input.agentID || input.userID,
    ...(input.username ? { username: input.username } : {}),
    ...(input.fullName ? { fullName: input.fullName } : {}),
    ...(input.email ? { email: input.email } : {}),
  };
}

function throwTeamNotFound(reference) {
  let error = new Error(`Team not found: ${reference}`);
  error.status = 404;
  throw error;
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  let address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Unable to determine Stagehand UI server address');

  return `http://127.0.0.1:${address.port}`;
}

// `server.close()` stops accepting new connections but waits for existing ones
// to end. A browser holds keep-alive sockets open, so the callback never fired
// and every spec's `finally { await fixture.close() }` blocked forever: the test
// body finished, the teardown hung, and node:test reported the opaque
// 'Promise resolution is still pending' / '(45005ms)' instead of the assertion
// that actually failed. Dropping idle sockets first makes close() settle.
async function closeServer(server) {
  await new Promise((resolve, reject) => {
    if (typeof server.closeAllConnections === 'function')
      server.closeAllConnections();
    else if (typeof server.closeIdleConnections === 'function')
      server.closeIdleConnections();

    server.close((error) => error ? reject(error) : resolve());

    // Belt and braces: if a socket is still mid-request, close() stays pending.
    // A test fixture must never outlive its test, so settle anyway and let a
    // leaked handle surface as node:test's own diagnosis rather than a hang.
    setTimeout(() => resolve(), 5000).unref?.();
  });
}

async function readEnvFile(filePath) {
  let text;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT')
      return {};

    throw error;
  }

  let output = {};
  for (let line of text.split(/\r?\n/g)) {
    line = line.trim();
    if (!line || line.startsWith('#'))
      continue;

    let index = line.indexOf('=');
    if (index < 1)
      continue;

    output[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }

  return output;
}

function parseAgentFile(entry) {
  if (!entry)
    return null;

  let content = entry.content ?? entry;
  if (typeof content !== 'string')
    return content;

  return JSON.parse(content);
}

function firstNonEmpty(...values) {
  for (let value of values) {
    if (typeof value === 'string' && value.trim() !== '')
      return value.trim();
  }

  return '';
}
