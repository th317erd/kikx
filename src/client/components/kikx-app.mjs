'use strict';

import {
  getSelectedSession,
  kikxState,
} from '../state/kikx-state.mjs';
import { applyAgentConfigValues } from '../state/agent-state-utils.mjs';
import { createThinkingBuffer } from '../state/thinking-state.mjs';
import './kikx-frame-item.mjs';
import './kikx-chat-view.mjs';
import './kikx-session-grid.mjs';
import { installGlobalErrorCapture, uninstallGlobalErrorCapture } from '../lib/error-boundary.mjs';
import { cleanupBindings } from '../lib/aeor-ui.mjs';
import { installScrollDebugLogger } from '../lib/scroll-debug-logger.mjs';
import { hasSessionDeepLink } from './kikx-app-helpers.mjs';
import { toggleDebugMode } from '../lib/debug-mode.mjs';
import { loadServerVersion } from '../state/server-version.mjs';
import { loadAccountTheme } from '../lib/theme.mjs';
import { disposeSystemSettingsPluginsHooks } from '../state/system-settings-plugins.mjs';
import { startScrollTelemetry } from '../lib/scroll-telemetry.mjs';
import { toggleRawMarkdown } from '../lib/raw-markdown.mjs';
import { flushComposerDraft, flushLocalComposerDraft } from './composer-drafts.mjs';
import {
  buildAuthShell,
  buildBreadcrumb,
  buildBreadcrumbCrumb,
  buildEditableTitle,
  buildFrameThread,
  buildRunnerShell,
  buildSessionGrid,
  buildStatusBar,
  buildSessionSearch,
  buildFrameFilterPopup,
  buildThreadSection,
  buildWindow,
  buildWorkspaceGrid,
  createChatViewElement,
  createFrameItemElement,
  renderAppShell,
  scopeNoun,
} from './kikx-shell-builders.mjs';
import {
  dismissQuestion,
  dismissQuestionAnswer,
  markQuestionRead,
  submitQuestionAnswer,
  syncQuestionShell,
} from './kikx-inbox-view.mjs';
import {
  buildAccountEditor,
  buildAgentDeleteButton,
  buildAgentEditor,
  buildAgentManager,
  buildAgentManagerBody,
  buildSettingsDialog,
  buildSessionEditor,
  buildTeamEditor,
  buildTeamManager,
  agentProviderLabel,
  teamMemberSummary,
} from './kikx-modals.mjs';
import {
  apiHeaders,
  cancelAgents,
  deleteJSON,
  deleteSession,
  getJSON,
  loadDeletedSessions,
  restoreSession,
  patchJSON,
  putJSON,
  postJSON,
  applyPreviewToGrid,
  flushPreviewRefresh,
  getSessionPreviews,
  loadAccount,
  loadAgents,
  loadClientComponents,
  loadFrameCounts,
  loadFrames,
  loadFramePage,
  loadFramePageIndex,
  loadFramesAtMessage,
  loadNewerFrames,
  loadOlderFrames,
  loadSessions,
  loadSessionPreviews,
  resyncAfterRuntimeEventsReconnect,
  loadTeams,
  loadTokenUsage,
  schedulePreviewRefresh,
} from './kikx-data.mjs';
import { fetchQuestions } from './kikx-runtime-events.mjs';
import {
  connectRuntimeEventsViaWorker,
  disconnectRuntimeIngestWorker,
} from './runtime-ingest-client.mjs';
import {
  connectRuntimeEvents,
  disconnectRuntimeEvents,
  flushFrameRuntimeEvents,
  installFrameRuntimeVisibilityDrain,
  noteRuntimeEvent,
  onRuntimeEvent,
  onRuntimeEventsError,
  onRuntimeEventsOpen,
  queueFrameRuntimeEvent,
  uninstallFrameRuntimeVisibilityDrain,
} from './kikx-runtime-events.mjs';
import {
  afterRender,
  captureRenderSnapshot,
  connectFrameListObserver,
  disconnectFrameListObserver,
  fillOlderFramesFromSentinel,
  isFrameListNearBottom,
  lockScrollToLatest,
  onFrameContentResize,
  onFrameListScroll,
  requestRender,
  restoreFrameListScroll,
  scrollFramesToBottom,
  scrollFramesToBottomImmediate,
  syncFrameThread,
  syncSessionShell,
  toggleScrollLock,
} from './kikx-frame-scroll.mjs';
import { cancelFrameListScrollAnimation } from './kikx-frame-scroll-lock.mjs';
import {
  applySessionDeepLink,
  applyWindowQuery,
  beginSessionNameEdit,
  cancelSessionNameEdit,
  clearFrameFilters,
  clearHeroNames,
  commitSessionName,
  minimizeCurrent,
  navigateToDepth,
  onSessionNameKeydown,
  onSessionSearchInput,
  openSessionFromCard,
  pruneMissingSessionsFromStack,
  toggleShowDeleted,
  setHeroName,
  stackFromCurrentURL,
  syncFromURL,
  syncSelectedSessionToStack,
  syncURLFromStack,
  setFrameFilters,
  threadChatViewElement,
} from './kikx-navigation.mjs';
import {
  clearComposerDraft,
  onComposerKeydown,
  onComposerValueChange,
  onSubmit,
  applyUpdateAction,
  quoteFrameIntoComposer,
  restoreComposerDraftOnFailure,
  syncDraft,
} from './kikx-composer.mjs';
import {
  availableTeamActors,
  assignTeamToCurrentSession,
  closeAccountEditor,
  closeSessionEditor,
  closeTeamEditor,
  closeTeamManager,
  createSession,
  createTeam,
  deleteTeam,
  editTeam,
  onAccountSubmit,
  onSessionEditSubmit,
  onTeamFormSubmit,
  openAccountEditor,
  openSessionEditor,
  openSettings,
  closeSettings,
  openTeamManager,
  selectSession,
  signOut,
  syncAccountEmail,
  syncAccountName,
  syncAuthEmail,
  syncEditingSessionTitle,
  teamMemberChecked,
  teamMemberKey,
  teamMembersFromForm,
  toggleTeamMember,
  applyAuth,
} from './kikx-editors.mjs';
import {
  assignAgentToCurrentSession,
  closeAgentEditor,
  closeAgentManager,
  createAgent,
  deleteAgent,
  editAgent,
  onAgentFormSubmit,
  openAgentManager,
  reconcileCompactionBots,
  reconcileMasters,
  repaintAgentCompactionBots,
  repaintAgentCrowns,
  repaintAgentManagerBody,
  selectAgentProvider,
  selectAgentScriptTemplate,
  setAgentBehaviorScriptDraft,
  setAgentCompactionBotBusy,
  setAgentCrownBusy,
  setAgentFilter,
  syncAgentStatusText,
  toggleAgentCompactionBot,
  toggleAgentCoordinator,
  toggleAgentCrown,
  toggleAgentTagAction,
} from './kikx-agent-controller.mjs';
import { onMagicLinkSubmit, verifyMagicLink } from './kikx-auth.mjs';
import { renderOutcomes, renderStats } from './render-stats.mjs';
import { closeSidebarMenu } from './sidebar-menu.mjs';
import { clearParticipantFilters, setParticipantFilter } from '../state/participant-filters.mjs';

export class KikxApp extends HTMLElement {
  constructor() {
    super();

    this._state = kikxState;
    this.classList.toggle('kikx-debug-mode', this._state.debugMode === true);
    this.classList.toggle('kikx-raw-mode', this._state.rawMarkdown === true);
    // The initial shell must not flash the project grid while a deep-linked
    // session is still fetching its frame window.
    this._deepLinkReady = !hasSessionDeepLink();
    // S3: shared, tiny full-rebuild counters. A browser probe can read
    // `document.querySelector('kikx-app')._renderStats` to confirm a streaming
    // burst did not cause a rebuild storm.
    this._renderStats = renderStats;
    this._renderOutcomes = renderOutcomes;
    this._renderReason = 'unspecified';
    this._eventSource = null;
    this._frameListResizeObserver = null;
    this._observedFrameList = null;
    this._frameListAnchoredToBottom = true;
    this._forceScrollToBottomAfterRender = false;
    this._focusComposerAfterRender = false;
    this._renderScheduled = false;
    this._pendingFrameRuntimeEvents = [];
    this._pendingFrameRuntimeEventKeys = new Map();
    this._frameRuntimeRefreshSessionIDs = new Set();
    this._frameRuntimeFlushScheduled = false;
    this._runtimeReconcileScheduled = false;
    this._thinking = createThinkingBuffer();
    this._pendingPreviewSessionIDs = new Set();
    this._previewRefreshScheduled = false;
    this._deletingSessionIDs = new Set();
    this._pendingCrownAgentIDs = new Set();
    this._pendingCompactionBotAgentIDs = new Set();
    this._installGlobalErrorCapture = () => installGlobalErrorCapture(this);
    this._uninstallGlobalErrorCapture = () => uninstallGlobalErrorCapture(this);

    this._buildAuthShell = () => buildAuthShell(this);
    this._buildBreadcrumb = () => buildBreadcrumb(this);
    this._buildBreadcrumbCrumb = (crumb) => buildBreadcrumbCrumb(this, crumb);
    this._buildEditableTitle = (title, sessionID) => buildEditableTitle(this, title, sessionID);
    this._beginSessionNameEdit = (sessionID, currentTitle) => beginSessionNameEdit(this, sessionID, currentTitle);
    this._onSessionNameKeydown = (event, sessionID) => onSessionNameKeydown(this, event, sessionID);
    this._onSessionSearchInput = (value) => onSessionSearchInput(this, value);
    this._applyWindowQuery = (value) => applyWindowQuery(this, value);
    this._clearFrameFilters = () => clearFrameFilters(this);
    this._cancelSessionNameEdit = () => cancelSessionNameEdit(this);
    this._commitSessionName = async (sessionID) => commitSessionName(this, sessionID);
    this._buildRunnerShell = () => buildRunnerShell(this);
    this._buildWindow = (entry) => buildWindow(this, entry);
    this._scopeNoun = () => scopeNoun(this);
    this._toggleDebugMode = () => {
      toggleDebugMode(this);
      this._render();
    };
    this._toggleRawMarkdown = () => {
      toggleRawMarkdown(this);
    };
    this._buildWorkspaceGrid = () => buildWorkspaceGrid(this);
    this._buildSessionGrid = (parentSessionID) => buildSessionGrid(this, parentSessionID);
    this._buildSessionSearch = () => buildSessionSearch(this);
    this._setFrameFilters = (next) => setFrameFilters(this, next);
    this._setParticipantFilter = (participantOrKey, nextState, sessionID) =>
      setParticipantFilter(this, participantOrKey, nextState, sessionID);
    this._clearParticipantFilters = (sessionID) => clearParticipantFilters(this, sessionID);
    this._toggleShowDeleted = () => toggleShowDeleted(this);
    this._loadDeletedSessions = async () => loadDeletedSessions(this);
    this._buildThreadSection = (sessionID) => buildThreadSection(this, sessionID);
    this._buildStatusBar = () => buildStatusBar(this);
    this._buildAccountEditor = () => buildAccountEditor(this);
    this._buildAgentManager = () => buildAgentManager(this);
    this._buildSettingsDialog = () => buildSettingsDialog(this);
    this._buildAgentManagerBody = () => buildAgentManagerBody(this);
    this._repaintAgentManagerBody = () => repaintAgentManagerBody(this);
    this._buildAgentEditor = () => buildAgentEditor(this);
    this._buildTeamManager = () => buildTeamManager(this);
    this._buildTeamEditor = () => buildTeamEditor(this);
    this._availableTeamActors = () => availableTeamActors(this);
    this._teamMemberKey = (actor) => teamMemberKey(actor);
    this._teamMemberChecked = (actor) => teamMemberChecked(this, actor);
    this._toggleTeamMember = (actor, checked) => toggleTeamMember(this, actor, checked);
    this._teamMembersFromForm = () => teamMembersFromForm(this);
    this._teamMemberSummary = (team) => teamMemberSummary(team);
    this._buildSessionEditor = () => buildSessionEditor(this);
    this._buildFrameThread = () => buildFrameThread(this);
    this._createChatViewElement = (frames, mode = 'full') => createChatViewElement(this, frames, mode);
    this._createFrameItemElement = (frame) => createFrameItemElement(this, frame);
    this._connectRuntimeEvents = () => {
      if (!connectRuntimeEventsViaWorker(this))
        connectRuntimeEvents(this);
    };
    this._disconnectRuntimeEvents = () => {
      disconnectRuntimeIngestWorker(this);
      disconnectRuntimeEvents(this);
    };
    this._onRuntimeEventsOpen = () => onRuntimeEventsOpen(this);
    this._onRuntimeEventsReconnect = () => resyncAfterRuntimeEventsReconnect(this);
    this._onRuntimeEventsError = (event) => onRuntimeEventsError(this, event);
    this._onRuntimeEvent = (event) => onRuntimeEvent(this, event);
    // Any event, handled or not, proves the stream is alive.
    this._runtimeEventsDispatch = (event) => {
      noteRuntimeEvent(this, event);
      onRuntimeEvent(this, event);
    };
    this._queueFrameRuntimeEvent = (data) => queueFrameRuntimeEvent(this, data);
    this._flushFrameRuntimeEvents = () => flushFrameRuntimeEvents(this);
    this._loadSessions = async () => loadSessions(this);
    this._loadAgents = async () => loadAgents(this);
    this._loadTeams = async () => loadTeams(this);
    // The in-flight descriptor load, so a consumer that DEPENDS on the view
    // vocabulary can wait for it instead of racing it. `applySessionDeepLink`
    // does exactly that: `?view=<plugin view>` is validated against the live
    // registry, and the descriptor is what puts the name there, so resolving the
    // deep link first silently dropped the view AND latched `_deepLinkApplied`,
    // so it was never retried. Null until the first load starts.
    this._clientComponentsPromise = null;
    this._loadClientComponents = async () => {
      let pending = loadClientComponents(this);
      this._clientComponentsPromise = pending;
      try {
        return await pending;
      } finally {
        if (this._clientComponentsPromise === pending)
          this._clientComponentsPromise = null;
      }
    };
    this._cancelAgents = (target = null) => cancelAgents(this, target);
    this._loadFrames = async (sessionID, options = {}) => loadFrames(this, sessionID, options);
    this._loadFramePage = async (sessionID, pageIndex, pageSize) => loadFramePage(this, sessionID, pageIndex, pageSize);
    this._loadFramePageIndex = async (sessionID, pageSize) => loadFramePageIndex(this, sessionID, pageSize);
    // Whole-session counts for the filter popup. Deliberately not derived from
    // `_state.framesBySessionID`, which only holds the loaded window.
    this._loadFrameCounts = async (sessionID, options = {}) => loadFrameCounts(this, sessionID, options);
    this._loadFramesAtMessage = async (sessionID, frameID, options = {}) => loadFramesAtMessage(this, sessionID, frameID, options);
    this._loadOlderFrames = async (sessionID = this._state.selectedSessionID) => loadOlderFrames(this, sessionID);
    this._loadNewerFrames = async (sessionID = this._state.selectedSessionID) => loadNewerFrames(this, sessionID);
    this._loadTokenUsage = async () => loadTokenUsage(this);
    this._loadQuestions = async (options = {}) => fetchQuestions(this, options);
    this._onMagicLinkSubmit = async (event) => onMagicLinkSubmit(this, event);
    this._verifyMagicLink = async (code) => verifyMagicLink(this, code);
    this._applyAuth = (auth) => applyAuth(this, auth);
    this._signOut = () => signOut(this);
    this._getJSON = async (url) => getJSON(this, url);
    this._postJSON = async (url, body) => postJSON(this, url, body);
    this._patchJSON = async (url, body) => patchJSON(this, url, body);
    this._putJSON = async (url, body, options) => putJSON(this, url, body, options);
    this._deleteJSON = async (url) => deleteJSON(this, url);
    this._apiHeaders = (headers = {}) => apiHeaders(this, headers);
    this._syncDraft = (event) => syncDraft(this, event);
    this._syncAuthEmail = (event) => syncAuthEmail(this, event);
    this._syncAccountName = (event) => syncAccountName(this, event);
    this._syncAccountEmail = (event) => syncAccountEmail(this, event);
    this._syncEditingSessionTitle = (event) => syncEditingSessionTitle(this, event);
    this._onSubmit = async (event) => onSubmit(this, event);
    this._onComposerKeydown = (event) => onComposerKeydown(this, event);
    this._onComposerValueChange = (event) => onComposerValueChange(this, event);
    this._loadAccount = async (options = {}) => loadAccount(this, options);
    this._openAccountEditor = async () => openAccountEditor(this);
    this._closeAccountEditor = () => closeAccountEditor(this);
    this._onAccountSubmit = async (event) => onAccountSubmit(this, event);
    this._openAgentManager = () => openAgentManager(this);
    this._closeAgentManager = () => closeAgentManager(this);
    this._closeAgentEditor = () => closeAgentEditor(this);
    this._createAgent = () => createAgent(this);
    this._assignAgentToSession = (agent) => assignAgentToCurrentSession(this, agent);
    this._editAgent = (agent) => editAgent(this, agent);
    this._openSettings = () => openSettings(this);
    this._closeSettings = () => closeSettings(this);
    this._openTeamManager = () => openTeamManager(this);
    this._closeTeamManager = () => closeTeamManager(this);
    this._closeTeamEditor = () => closeTeamEditor(this);
    this._createTeam = () => createTeam(this);
    this._assignTeamToSession = (team) => assignTeamToCurrentSession(this, team);
    this._editTeam = (team) => editTeam(this, team);
    this._onTeamFormSubmit = async (event) => onTeamFormSubmit(this, event);
    this._deleteTeam = async (teamID) => deleteTeam(this, teamID);
    this._selectAgentProvider = (pluginID) => selectAgentProvider(this, pluginID);
    this._selectAgentScriptTemplate = (optionID) => selectAgentScriptTemplate(this, optionID);
    this._setAgentFormBehaviorScript = (value) => setAgentBehaviorScriptDraft(this, value);
    this._toggleAgentCoordinator = (checked) => toggleAgentCoordinator(this, checked);
    this._applyAgentConfigValues = (values) => applyAgentConfigValues(this._state, values);
    this._onAgentFormSubmit = async (event) => onAgentFormSubmit(this, event);
    this._buildAgentDeleteButton = () => buildAgentDeleteButton(this);
    this._deleteAgent = async (agentID) => deleteAgent(this, agentID);
    this._toggleAgentCrown = async (agent) => toggleAgentCrown(this, agent);
    this._toggleAgentTagAction = async (agent, tagName) => toggleAgentTagAction(this, agent, tagName);
    this._reconcileMasters = (masters) => reconcileMasters(this, masters);
    this._setAgentCrownBusy = (agentID, busy) => setAgentCrownBusy(this, agentID, busy);
    this._repaintAgentCrowns = () => repaintAgentCrowns(this);
    this._toggleAgentCompactionBot = async (agent) => toggleAgentCompactionBot(this, agent);
    this._reconcileCompactionBots = (compactionBots) => reconcileCompactionBots(this, compactionBots);
    this._setAgentCompactionBotBusy = (agentID, busy) => setAgentCompactionBotBusy(this, agentID, busy);
    this._repaintAgentCompactionBots = () => repaintAgentCompactionBots(this);
    this._syncAgentStatusText = () => syncAgentStatusText(this);
    this._setAgentFilter = (filter) => setAgentFilter(this, filter);
    this._agentProviderLabel = (agent) => agentProviderLabel(this, agent);
    this._createSession = async () => createSession(this);
    this._openSessionEditor = (event, session) => openSessionEditor(this, event, session);
    this._closeSessionEditor = () => closeSessionEditor(this);
    this._onSessionEditSubmit = async (event) => onSessionEditSubmit(this, event);
    this._selectSession = async (sessionID) => selectSession(this, sessionID);
    this._selectedSession = () => getSelectedSession(this._state);
    this._minimizeCurrent = () => minimizeCurrent(this);
    this._syncSelectedSessionToStack = () => syncSelectedSessionToStack(this);
    this._navigateToDepth = (depth) => navigateToDepth(this, depth);
    this._openSessionFromCard = async (sessionID) => openSessionFromCard(this, sessionID);
    this._threadChatViewElement = () => threadChatViewElement(this);
    this._setHeroName = (element) => setHeroName(this, element);
    this._clearHeroNames = () => clearHeroNames(this);
    this._stackFromCurrentURL = () => stackFromCurrentURL(this);
    this._applySessionDeepLink = async () => applySessionDeepLink(this);
    this._syncURLFromStack = (options = {}) => syncURLFromStack(this, options);
    this._syncFromURL = async () => syncFromURL(this);
    this._loadSessionPreviews = async () => loadSessionPreviews(this);
    this._getSessionPreviews = async (sessionIDs, previewCount) => getSessionPreviews(this, sessionIDs, previewCount);
    this._applyPreviewToGrid = (sessionID, preview) => applyPreviewToGrid(this, sessionID, preview);
    this._schedulePreviewRefresh = (sessionIDs) => schedulePreviewRefresh(this, sessionIDs);
    this._flushPreviewRefresh = async () => flushPreviewRefresh(this);
    this._captureRenderSnapshot = () => captureRenderSnapshot(this);
    this._afterRender = (snapshot = {}) => afterRender(this, snapshot);
    this._requestRender = (reason = 'unspecified') => requestRender(this, reason);
    this._clearComposerDraft = () => clearComposerDraft(this);
    this._restoreComposerDraftOnFailure = (submittedDraft) => restoreComposerDraftOnFailure(this, submittedDraft);
    this._syncSessionShell = () => syncSessionShell(this);
    // Ask-user Inbox (plan §6). Delegates only — the behaviour lives in
    // kikx-inbox-view.mjs so this (oversized) file does not grow further.
    this._syncQuestionShell = () => syncQuestionShell(this);
    this._submitQuestionAnswer = (questionID, answerText, options) => submitQuestionAnswer(this, questionID, answerText, options);
    this._markQuestionRead = (questionID) => markQuestionRead(this, questionID);
    this._dismissQuestion = (questionID, reason) => dismissQuestion(this, questionID, reason);
    this._dismissQuestionAnswer = (questionID) => dismissQuestionAnswer(this, questionID);
    this._syncFrameThread = (sessionID = this._state.selectedSessionID, options = {}) => syncFrameThread(this, sessionID, options);
    this._cleanupReactiveBindings = (root = this) => cleanupBindings(root);
    this._connectFrameListObserver = () => connectFrameListObserver(this);
    this._disconnectFrameListObserver = () => disconnectFrameListObserver(this);
    this._isFrameListNearBottom = (frameList = this.querySelector('.kikx-frame-list')) => isFrameListNearBottom(this, frameList);
    this._scrollFramesToBottom = () => scrollFramesToBottom(this);
    this._scrollFramesToBottomImmediate = (frameList = this.querySelector('.kikx-frame-list')) => scrollFramesToBottomImmediate(this, frameList);
    this._fillOlderFrames = (frameList = this.querySelector('.kikx-frame-list')) => fillOlderFramesFromSentinel(this, frameList);
    this._toggleScrollLock = () => toggleScrollLock(this);
    this._toggleComposerHistory = () => this.querySelector('kikx-composer-history')?.toggle?.();
    this._lockScrollToLatest = () => lockScrollToLatest(this);
    this._restoreFrameListScroll = (snapshot = {}) => restoreFrameListScroll(this, snapshot);
    this._onFrameContentResize = () => onFrameContentResize(this);
    this._onFrameListScroll = (event) => onFrameListScroll(this, event);
  }

  // Soft-delete a session from its card. The pending set lives on the app, not
  // the rebuilt grid, so it survives a full re-render; a second hold/click for
  // the same id is ignored while the request is in flight, and the flag is
  // cleared on both success and failure.
  async _deleteSession(sessionID) {
    if (!sessionID || this._deletingSessionIDs.has(sessionID))
      return;

    this._deletingSessionIDs.add(sessionID);
    this._state.status = 'Deleting session...';
    this._state.statusKind = 'pending';
    // Paint the pending card (dimmed, toolbar locked, delete disabled) before the
    // request resolves; without this render the pending flag is set and cleared
    // within the same tick and the user never sees that state at all.
    this._render();

    try {
      await deleteSession(this, sessionID);
      // The session is gone from state, so drop it (and anything nested under
      // it) from the window stack and the URL before the final render.
      pruneMissingSessionsFromStack(this);
      this._state.status = 'Session deleted';
      this._state.statusKind = 'ready';
    } catch (error) {
      this._state.status = error.message;
      this._state.statusKind = 'error';
    } finally {
      this._deletingSessionIDs.delete(sessionID);
      this._render();
    }
  }

  // Restore (undelete) a soft-deleted session from its card's recycle action.
  // The id is guarded against a concurrent restore the same way delete guards
  // against a concurrent delete; the render happens in the data layer.
  async _restoreSession(sessionID) {
    if (!sessionID || this._restoringSessionIDs?.has(sessionID))
      return;

    this._restoringSessionIDs ||= new Set();
    this._restoringSessionIDs.add(sessionID);
    this._state.status = 'Restoring session...';
    this._state.statusKind = 'pending';

    try {
      await restoreSession(this, sessionID);
      this._state.status = 'Session restored';
      this._state.statusKind = 'ready';
    } catch (error) {
      this._state.status = error.message;
      this._state.statusKind = 'error';
      this._render();
    } finally {
      this._restoringSessionIDs.delete(sessionID);
    }
  }

  connectedCallback() {
    // Global capture is idempotent per app and is torn down on every disconnect,
    // so (re)install it before the mount guard: a disconnect -> reconnect cycle
    // must not lose `window.onerror` / `unhandledrejection` capture.
    this._installGlobalErrorCapture();
    // App-level listeners are managed separately from the one-time mount guard:
    // a reconnect must re-add them, and a disconnect must always remove them.
    this._installAppListeners();

    if (this._mounted)
      return;

    this._mounted = true;
    this._render();
    this._startupSettled = false;
    if (this._state.authToken) {
      this._connectRuntimeEvents();
      // The startup loaders each end in a full shell rebuild. Track when they
      // all settle (each swallows its own errors) so a browser probe can wait
      // for startup to finish before driving the UI, instead of racing a late
      // rebuild that would detach the focused search field mid-typing.
      // Debug mode can already be ON from persistence at boot (kikx.debug=1):
      // setDebugMode never runs then, so kick the version fetch here too — the
      // statusbar cell must appear either way (owner task, 2026-11-07).
      if (this._state.debugMode === true) {
        void loadServerVersion(this);
        // …and start the scrollview telemetry stream (owner's real-time
        // debugging channel), also only in debug sessions.
        startScrollTelemetry(this);
      }

      let startupLoads = [
        // Account theme (plan P4, hard cut from localStorage): fetch AFTER
        // auth, inside the startup set so browser probes wait for the accent
        // to land before driving the UI. Swallows its own errors like the
        // rest — default blue simply holds on any failure.
        loadAccountTheme(this),
        this._loadClientComponents(),
        this._loadAccount(),
        this._loadAgents(),
        this._loadSessions(),
        this._loadTokenUsage(),
        // Plan §6.6: the Inbox must fetch on load, not rely on the event stream.
        this._loadQuestions(),
      ];
      Promise.allSettled(startupLoads).then(() => {
        this._startupSettled = true;
        this.dispatchEvent(new CustomEvent('kikx-startup-settled', { bubbles: true, composed: true }));
      });
    } else if (this._state.magicCode) {
      this._verifyMagicLink(this._state.magicCode);
      this._startupSettled = true;
    }
  }

  _installAppListeners() {
    if (this._appListenersInstalled)
      return;

    this._appListenersInstalled = true;
    installScrollDebugLogger();
    // Reload scroll is restored by the frame anchor/pin logic below. Letting the
    // browser restore it too makes the list open at the old bottom and then
    // animate away from it.
    this._previousScrollRestoration = null;
    if (globalThis.history && 'scrollRestoration' in globalThis.history) {
      this._previousScrollRestoration = globalThis.history.scrollRestoration;
      globalThis.history.scrollRestoration = 'manual';
    }
    // Sub-session cards bubble "enter" events; handle them once at the root.
    this._onSessionEnter = (event) => {
      if (event.detail?.sessionID)
        this._openSessionFromCard(event.detail.sessionID);
    };
    this.addEventListener('kikx-session-enter', this._onSessionEnter);
    this._onQuoteFrame = (event) => {
      if (event.detail?.frameID)
        quoteFrameIntoComposer(this, event.detail);
    };
    this.addEventListener('kikx-quote-frame', this._onQuoteFrame);
    // Update card intents (filter-system §1): both acknowledge the frame's
    // origin session; Respond additionally quotes through the origin override.
    this._onUpdateAction = (event) => {
      if (event.detail?.frameID)
        applyUpdateAction(this, event.detail);
    };
    this.addEventListener('kikx-update-action', this._onUpdateAction);
    // Browser back/forward navigates the window stack.
    this._onPopState = () => this._syncFromURL();
    (globalThis.window || globalThis).addEventListener?.('popstate', this._onPopState);
    this._onAppKeydown = (event) => {
      // Escape closes the mobile workspace drawer before anything else. This
      // handler is capture-phase, so while the menu is open Escape gets one
      // unambiguous job: shut the menu. (It still propagates; a second open
      // surface may also react, which is harmless next to swallowing Escape.)
      if (event.key === 'Escape' && !event.ctrlKey && !event.metaKey && !event.altKey && this._state.sidebarMenuOpen === true) {
        closeSidebarMenu(this);
        return;
      }

      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'l') {
        event.preventDefault();
        globalThis.kikxScrollLog?.enable?.();
        let copied = globalThis.kikxScrollLog?.copyToClipboard?.();
        this._state.status = 'Copying scroll log...';
        this._state.statusKind = 'pending';
        Promise.resolve(copied).then((length) => {
          announceStatus(`Scroll log copied, ${length || 0} characters`);
        }).catch(() => {
          announceStatus('Could not copy scroll log');
        });
        return;
      }

      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'r') {
        if (!this._state.selectedSessionID)
          return;
        event.preventDefault();
        this._toggleComposerHistory?.();
        return;
      }

      if (!(event.ctrlKey || event.metaKey) && [ 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ' ].includes(event.key)) {
        this._frameListUserGestureUntil = Date.now() + 2000;
        this._ignoreFrameScrollUntil = 0;
        cancelFrameListScrollAnimation(this);
      }

      if (!(event.ctrlKey || event.metaKey) || event.key !== 'End')
        return;
      if (!this._state.selectedSessionID)
        return;

      event.preventDefault();
      this._lockScrollToLatest();
    };
    (globalThis.window || globalThis).addEventListener?.('keydown', this._onAppKeydown, true);
    this._onPageHide = () => {
      let sessionID = this._activeComposerDraftSessionID || this._state.selectedSessionID;
      if (!sessionID)
        return;
      flushLocalComposerDraft(this, sessionID);
      flushComposerDraft(this, sessionID, { keepalive: true }).catch(() => false);
    };
    this._onRuntimeVisibilityChange = (visibility) => {
      if (visibility !== 'hidden')
        return;
      let sessionID = this._activeComposerDraftSessionID || this._state.selectedSessionID;
      if (sessionID)
        flushLocalComposerDraft(this, sessionID);
    };
    (globalThis.window || globalThis).addEventListener?.('pagehide', this._onPageHide);
    installFrameRuntimeVisibilityDrain(this);
  }

  _uninstallAppListeners() {
    if (!this._appListenersInstalled)
      return;

    this._appListenersInstalled = false;
    if (this._onSessionEnter)
      this.removeEventListener('kikx-session-enter', this._onSessionEnter);
    if (this._onQuoteFrame)
      this.removeEventListener('kikx-quote-frame', this._onQuoteFrame);
    if (this._onUpdateAction)
      this.removeEventListener('kikx-update-action', this._onUpdateAction);
    if (this._onPopState)
      (globalThis.window || globalThis).removeEventListener?.('popstate', this._onPopState);
    if (this._onAppKeydown)
      (globalThis.window || globalThis).removeEventListener?.('keydown', this._onAppKeydown, true);
    if (this._onPageHide)
      (globalThis.window || globalThis).removeEventListener?.('pagehide', this._onPageHide);
    this._onRuntimeVisibilityChange = null;
    this._onSessionEnter = null;
    this._onQuoteFrame = null;
    this._onPopState = null;
    this._onAppKeydown = null;
    this._onPageHide = null;
    if (this._previousScrollRestoration && globalThis.history && 'scrollRestoration' in globalThis.history)
      globalThis.history.scrollRestoration = this._previousScrollRestoration;
    this._previousScrollRestoration = null;
    uninstallFrameRuntimeVisibilityDrain(this);
  }

  _render(reason = 'unspecified') {
    this._renderReason = reason;
    try {
      renderAppShell(this);
    } finally {
      this._renderReason = 'unspecified';
    }
  }

  disconnectedCallback() {
    this._uninstallAppListeners();
    this._uninstallGlobalErrorCapture();
    this._disconnectRuntimeEvents();
    this._disconnectFrameListObserver();
    disposeSystemSettingsPluginsHooks(this);
    this._cleanupReactiveBindings();
  }
}

if (!customElements.get('kikx-app'))
  customElements.define('kikx-app', KikxApp);

function announceStatus(message) {
  let node = document.createElement('div');
  node.setAttribute('role', 'status');
  node.setAttribute('aria-live', 'assertive');
  node.style.cssText = 'position:fixed;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;';
  node.textContent = message;
  document.body.appendChild(node);
  setTimeout(() => node.remove(), 2000);
}
