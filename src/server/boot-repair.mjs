'use strict';

// Boot-time orchestration extracted from create-server.mjs (800-line hard
// cap, spec/architecture/source-file-size-spec.mjs): the question-index
// repair schedule is one cohesive seam — construct it, key it on context so
// readiness can await it, and never let a repair failure stop the boot.

import { repairQuestionIndex } from '../core/questions/question-index-repair.mjs';

// The open index and per-agent mirrors are derived caches, and nothing else
// in production rebuilt them: a lost entry was invisible forever because
// `listOpen()` reads the index only. Repair at startup, before the readiness
// gate is allowed to flip, so a probe never observes a half-repaired index.
// Best-effort: a repair failure must not stop the server booting.
export function scheduleQuestionIndexRepair(context, logger) {
  if (context.has('questionIndexRepairPromise'))
    return;

  let questionsStore = context.require('questionsStore');
  context.set('questionIndexRepairPromise', Promise.resolve(
    typeof questionsStore?.readOpenIndex === 'function' && typeof questionsStore?.writeIndexes === 'function'
      ? repairQuestionIndex(questionsStore, { logger })
      : { skipped: true },
  ).then((result) => {
    if (result?.skippedReason === 'scan-returned-nothing')
      logger.warn?.('Kikx skipped ask-user index repair: the scan found no question docs', result);
    else if (result?.repaired > 0)
      logger.warn?.('Kikx repaired the ask-user question index', result);

    return result;
  }).catch((error) => {
    logger.error?.('Kikx ask-user index repair failed', error);
    return { repaired: 0, error };
  }));
}


// Owner Vision 2026-12-21 (§3.1.2): the coordinator role moved from the session
// record (`session.coordinatorAgentID`) to the agent record (`isCoordinator`).
// Existing installations already had coordinators recorded on sessions; backfill
// the agent flag ONCE at boot so those sessions keep a coordinator after the
// session pointer is retired.
//
// Two hard lessons from the live Kikx2 incident (owner, 2026-12-21: "a very
// confused session where there are TWO coordinators"):
//   1. Crowned masters are NOT coordinators. Crown/leadership_score is the
//      ranking used to pick among coordinator-flagged agents — inferring the
//      role flag from a crown turned an ordinary master agent (Zav) into a
//      second coordinator next to the real one (Marie).
//   2. The migration must not re-run on every boot. Re-scanning stale legacy
//      session pointers would resurrect an agent the user (or a coordinator)
//      explicitly unticked. A completion marker (or an already-configured
//      coordinator flag on any agent) retires the migration for good.
//
// Existing agents' scripts are deliberately NOT backfilled (the owner will set
// scripts on them as needed). Best-effort: a failure never stops boot.
const COORDINATOR_FLAG_MIGRATION_MARKER = 'migrations/coordinator-flag-v1.json';

export function scheduleCoordinatorFlagMigration(context, logger) {
  if (context.has('coordinatorFlagMigrationPromise'))
    return;

  let promise = (async () => {
    let agentManager = context.has('agentManager') ? context.require('agentManager') : null;
    let frameRuntime = context.has('frameRuntime') ? context.require('frameRuntime') : null;
    if (!agentManager?.listAgents || typeof agentManager.updateAgent !== 'function')
      return { skipped: true, migrated: [] };

    let agentStore = agentManager.agentStore || null;
    let aeordb = agentStore?.aeordb || null;
    let markerPath = typeof agentStore?.rootPath === 'string' && agentStore.rootPath
      ? `${agentStore.rootPath}/${COORDINATOR_FLAG_MIGRATION_MARKER}`
      : '';
    let markerStore = markerPath
      && typeof aeordb?.getFile === 'function'
      && typeof aeordb?.putFile === 'function'
      ? aeordb
      : null;

    let writeMarker = async (summary) => {
      if (!markerStore)
        return;
      try {
        await markerStore.putFile(markerPath, {
          completed: true,
          completedAt: new Date().toISOString(),
          ...summary,
        });
      } catch (error) {
        logger?.warn?.('Kikx coordinator-flag migration marker write failed', error?.message || error);
      }
    };

    if (markerStore) {
      try {
        let marker = await markerStore.getFile(markerPath);
        if (marker?.completed === true)
          return { skipped: true, reason: 'already-migrated', migrated: [] };
      } catch (error) {
        if (error?.status !== 404) {
          // A marker read failure is treated like a migration failure: skip the
          // backfill this boot rather than risk re-flagging an explicit choice.
          return { skipped: true, reason: 'marker-unavailable', migrated: [] };
        }
      }
    }

    // Load the persisted sessions FIRST. If the session store is unavailable
    // (stub boot in specs, transient storage error), skip the migration without
    // touching the agent manager at all — a read-only probe must not mutate or
    // even call it. A real fresh store returns [] cleanly.
    let sessions;
    try {
      if (typeof frameRuntime?.frameStore?.listSessions !== 'function')
        return { skipped: true, reason: 'no-session-store', migrated: [] };
      sessions = await frameRuntime.frameStore.listSessions({ limit: 500, offset: 0 }) || [];
    } catch (_error) {
      return { skipped: true, reason: 'sessions-unavailable', migrated: [] };
    }

    let agents = await agentManager.listAgents({ limit: 500 });
    let byID = new Map((Array.isArray(agents) ? agents : []).map((agent) => [ agent.id, agent ]));

    // A deployment that already carries a coordinator flag was configured
    // before the marker existed (or by the owner directly): never backfill over
    // it, just record the marker so legacy pointers stay retired.
    if ([ ...byID.values() ].some((agent) => agent?.isCoordinator === true)) {
      await writeMarker({ reason: 'already-configured' });
      return { skipped: true, reason: 'already-configured', migrated: [], scannedAgents: byID.size, scannedSessions: sessions.length };
    }

    // ONLY legacy session coordinator pointers are migrated — never crowns.
    let candidateIDs = new Set();
    for (let session of Array.isArray(sessions) ? sessions : []) {
      let coordinatorID = typeof session?.coordinatorAgentID === 'string'
        ? session.coordinatorAgentID.trim()
        : '';
      if (coordinatorID && byID.has(coordinatorID))
        candidateIDs.add(coordinatorID);
    }

    let migrated = [];
    for (let agentID of candidateIDs) {
      let agent = byID.get(agentID);
      if (!agent || agent.isCoordinator === true)
        continue;
      try {
        await agentManager.updateAgent(agentID, { isCoordinator: true });
        migrated.push(agentID);
      } catch (error) {
        logger?.warn?.('Kikx coordinator-flag migration failed for agent', agentID, error?.message || error);
      }
    }

    if (migrated.length > 0)
      logger?.warn?.('Kikx migrated legacy coordinators to agent-level isCoordinator flags', { migrated });

    await writeMarker({ migrated });
    return { skipped: false, migrated, scannedAgents: byID.size, scannedSessions: sessions.length };
  })().catch((error) => {
    logger?.error?.('Kikx coordinator-flag migration failed', error);
    return { migrated: [], error: error?.message || String(error) };
  });

  context.set('coordinatorFlagMigrationPromise', promise);
}
