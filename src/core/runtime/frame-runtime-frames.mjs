'use strict';

import { installRuntimeMethods } from './frame-runtime-mixins.mjs';
import {
  normalizeFrameLimit,
  normalizeFrameOffset,
  normalizeFrameWindowLimit,
  normalizeRecoveryLimit,
} from './frame-runtime-normalize.mjs';
import {
  collectToolResultIDs,
  createRecoveredAgentResponseFrame,
  createRecoveredToolCallFrame,
  createRecoveredToolCallWakeFrame,
  isStaleAgentResponseFrame,
  isStaleToolCallFrame,
} from './frame-runtime-recovery.mjs';
import { projectFrameMessages } from '../../shared/frame-manager/frame-manager.mjs';

const frameMethods = {
  async listFrames(sessionID, options = {}) {
    let hasPagingOptions = options.limit != null || options.offset != null;
    let limit = normalizeFrameLimit(options.limit);
    let offset = normalizeFrameOffset(options.offset);
    let loadLimit = hasPagingOptions ? normalizeFrameWindowLimit(offset + limit) : limit;
    let entry = await this.ensureSessionEntry(sessionID, { frameLimit: loadLimit });
    let frames = projectFrameMessages(entry.frameEngine.toArray());

    if (hasPagingOptions)
      return frames.slice(offset, offset + limit);

    return frames;
  },

  async listFrameWindow(sessionID, options = {}) {
    return await this.frameStore.listFrameWindow(sessionID, options);
  },

  // Per-row frame counts for the whole session, not for the loaded page. The
  // filter popup shows these, so they must describe the session; the client
  // only holds a window and cannot compute them.
  async countSessionFrames(sessionID) {
    return await this.frameStore.countSessionFrames(sessionID);
  },

  async listRawFrameWindow(sessionID, options = {}) {
    return await this.frameStore.listFrameWindow(sessionID, { ...options, raw: true });
  },

  async listFramePageIndex(sessionID, options = {}) {
    return await this.frameStore.listFramePageIndex(sessionID, options);
  },

  async listFramePage(sessionID, options = {}) {
    return await this.frameStore.listFramePage(sessionID, options);
  },

  async listSessionPreviews(sessionIDs, options = {}) {
    return await this.frameStore.listSessionPreviews(sessionIDs, options);
  },

  async recoverStaleRuntimeFrames(options = {}) {
    let sessionLimit = options.sessionLimit == null
      ? Infinity
      : normalizeRecoveryLimit(options.sessionLimit, 500);
    let sessionsScanned = 0;
    let recoveredAgentResponses = 0;
    let recoveredToolCalls = 0;
    let recoveredTurns = 0;
    let failedSessions = 0;

    for await (let session of this.frameStore.iterateSessions({ pageSize: 200, includeDeleted: false })) {
      if (sessionsScanned >= sessionLimit)
        break;
      if (!session?.id)
        continue;

      sessionsScanned++;
      let entry;
      try {
        entry = await this.ensureSessionEntry(session.id, {
          ...(options.frameLimit != null ? { frameLimit: normalizeFrameLimit(options.frameLimit) } : {}),
        });
        let frames = entry.frameEngine.toArray();
        let toolResultIDs = collectToolResultIDs(frames);
        let updates = [];

        let retryTriggerIDs = new Set();
        let retryTriggerIDsByAgentID = new Map();
        let failedToolFramesByAgentID = new Map();
        for (let frame of frames) {
          if (isStaleAgentResponseFrame(frame)) {
            updates.push(createRecoveredAgentResponseFrame(frame, {
              clock: this.clock,
              message: options.agentMessage,
            }));
            if (frame.parentID) {
              retryTriggerIDs.add(frame.parentID);
              let agentID = typeof frame.authorID === 'string' ? frame.authorID.trim() : '';
              if (agentID) {
                let triggers = retryTriggerIDsByAgentID.get(agentID) || new Set();
                triggers.add(frame.parentID);
                retryTriggerIDsByAgentID.set(agentID, triggers);
              }
            }
            recoveredAgentResponses++;
            continue;
          }

          if (isStaleToolCallFrame(frame, toolResultIDs)) {
            updates.push(createRecoveredToolCallFrame(frame, {
              clock: this.clock,
              message: options.toolMessage,
            }));
            let agentID = typeof frame.authorID === 'string' ? frame.authorID.trim() : '';
            if (agentID) {
              let failed = failedToolFramesByAgentID.get(agentID) || [];
              failed.push(frame);
              failedToolFramesByAgentID.set(agentID, failed);
            }
            recoveredToolCalls++;
          }
        }

        if (updates.length > 0) {
          entry.frameEngine.merge(updates, {
            authorType: 'system',
            authorID: 'runtime-recovery',
            silent: true,
          });
          await this.frameStore.flush();
        }

        // Re-drive interrupted turns. A stale streaming response's `parentID` is the
        // frame that triggered the turn; mark that trigger as a durable scheduled
        // item (scheduledAt = now) so the scheduled-frame queue reloads and dispatches
        // it on boot — the turn resumes instead of dying. This merge is silent, so it
        // does not route immediately; the queue owns the (re)dispatch.
        // A failed command needs its command text in the recovery prompt. Tool
        // frames do not project a model turn, so re-driving the original trigger
        // alone would wake the agent without the failed command it must recover.
        // Agents with failed commands get a dedicated targeted wake; only agents
        // whose stream died without a failed command use the original trigger.
        for (let [ agentID, triggerIDs ] of retryTriggerIDsByAgentID) {
          if (failedToolFramesByAgentID.has(agentID))
            continue;

          for (let triggerID of triggerIDs) {
            let trigger = entry.frameEngine.get(triggerID);
            if (!trigger || trigger.deleted === true)
              continue;
            // Hidden User/Agent messages are normal scheduled triggers (session
            // wakes, continuations, pending-tool recovery, process completion).
            // A stream interrupted under one of them must be re-driven just like
            // a visible owner message; skipping hidden triggers is what left
            // active bots dead after a restart. Non-message hidden bookkeeping
            // frames remain excluded.
            if (trigger.hidden === true && trigger.type !== 'UserMessage' && trigger.type !== 'AgentMessage')
              continue;

            let merged = entry.frameEngine.merge([ {
              ...trigger,
              scheduledAt: this.clock(),
              scheduledStatus: 'pending',
            } ], {
              authorType: 'system',
              authorID: 'runtime-recovery',
              silent: true,
            });

            this.scheduledFrames?.trackFrame?.(merged?.[0] || entry.frameEngine.get(triggerID));
            recoveredTurns++;
          }
        }

        if (retryTriggerIDs.size > 0)
          await this.frameStore.flush();

        let wakeFrames = [];
        for (let [ agentID, failedFrames ] of failedToolFramesByAgentID) {
          let frameID = this.idGenerator?.();
          if (!frameID)
            continue;

          wakeFrames.push(createRecoveredToolCallWakeFrame({
            id: frameID,
            frame: failedFrames[0],
            frames: failedFrames,
            clock: this.clock,
            message: options.recoveryMessage,
          }));
        }

        if (wakeFrames.length > 0) {
          let merged = entry.frameEngine.merge(wakeFrames, {
            authorType: 'system',
            authorID: 'internal:runtime-recovery',
            silent: true,
          });
          this.scheduledFrames?.trackFrames?.(merged.length > 0 ? merged : wakeFrames);
          await this.frameStore.flush();
          recoveredTurns += wakeFrames.length;
        }
      } catch (error) {
        failedSessions++;
        this.logger?.warn?.('FrameRuntime recovery failed for session', session.id, error);
      } finally {
        // Recovery scans durable sessions one at a time; idle runtimes are not
        // kept in the cache afterwards. Startup on an ever-growing workspace costs
        // O(one session window) memory instead of retaining every recovered
        // session in `this.sessions`.
        if (options.keepSessions !== true && entry && (entry.activeRuns || 0) === 0)
          this.evictSession(session.id);
      }
    }

    return {
      sessionsScanned,
      recoveredAgentResponses,
      recoveredToolCalls,
      recoveredTurns,
      recovered: recoveredAgentResponses + recoveredToolCalls,
      failedSessions,
    };
  },
};

export function installFrameMethods(prototype) {
  installRuntimeMethods(prototype, frameMethods);
}
