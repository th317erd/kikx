'use strict';

import { resolveSessionCoordinatorFor } from './coordinator-resolution.mjs';

// Stop one mind, or stop the session — never silently widen a narrow request.
//
// Vision property 6 puts STOP on each brain: "Pressing it stops *that* agent and
// no one else. Stopping the **coordinator** stops every other agent
// automatically, because the coordinator is where the team's next step is
// decided: a team whose decider has been halted must not keep spending on work
// nobody can now direct."
//
// The cascade is therefore part of the contract, not a convenience: a targeted
// stop aimed at the coordinator resolves to the whole session. Two hazards are
// pinned below because both turn a precise stop into the wrong blast radius:
//
//   1. An unresolvable target used to fall through to `participantAgentIDs`,
//      i.e. a mistyped name stopped EVERY agent. A STOP that was meant for one
//      mind must fail closed instead.
//   2. A targeted stop never cascaded from the coordinator, so halting the
//      decider left the rest of the team spending against a plan nobody owned.
export async function suspendSessionAgents({ sessionID, target = null, frameRuntime, agentManager, processManager } = {}) {
  if (!sessionID)
    throw new TypeError('sessionID is required');

  if (!frameRuntime?.cancelAgentRuns)
    throw new Error('Agent cancellation requires a frame runtime');

  let reference = typeof target === 'string' ? target.trim() : '';
  let targetAgentID = null;
  if (reference !== '') {
    if (!agentManager?.resolveAgent)
      throw new Error('Targeted cancellation requires an agent manager');
    let agent = await agentManager.resolveAgent(reference);
    targetAgentID = agent?.id || null;
    // Fail closed. `reference` names a specific mind; if it does not resolve we
    // do not know which mind was meant, and the untargeted path means "stop
    // everything". Widening an uncertain narrow request is the one wrong answer,
    // so refuse and leave every agent running.
    if (!targetAgentID)
      throw targetNotFound(reference);
  }

  let entry = typeof frameRuntime.requireSessionEntry === 'function'
    ? frameRuntime.requireSessionEntry(sessionID)
    : await frameRuntime.ensureSessionEntry?.(sessionID, { loadFrames: false });
  let participantAgentIDs = Array.isArray(entry?.session?.participantAgentIDs)
    ? entry.session.participantAgentIDs
    : [];
  let coordinatorAgentID = null;
  try {
    let resolved = await resolveSessionCoordinatorFor({
      sessionID,
      session: entry?.session || null,
      runtime: frameRuntime,
      agentManager,
    });
    coordinatorAgentID = resolved?.coordinatorAgentID || null;
  } catch (_error) {
    coordinatorAgentID = null;
  }

  // Stopping the coordinator is stopping the team. The decider is where the next
  // step is chosen, so leaving the specialists running spends against a plan
  // nobody can now direct. The cascade is limited to THIS session: a sibling
  // session's agents are not this team.
  let cascadeToSession = Boolean(targetAgentID) && targetAgentID === coordinatorAgentID;
  let suspendedAgentIDs = !targetAgentID || cascadeToSession
    ? participantAgentIDs
    : [ targetAgentID ];

  // Per-agent suspension is what actually gates a later tool call; the
  // session-level flag alone does not. Do it for each agent we are freezing so a
  // cascade is as real per-agent as a direct stop.
  if (typeof frameRuntime.suspendAgent === 'function') {
    for (let agentID of suspendedAgentIDs)
      frameRuntime.suspendAgent(sessionID, agentID);
  }

  frameRuntime.suspendSession?.(sessionID, {
    agentIDs: suspendedAgentIDs,
    coordinatorAgentID,
    userID: null,
    reason: 'user-suspend',
  });

  // A cascade must cancel every frozen mind, not just the one that was clicked;
  // `cancelAgentRuns(sessionID, null)` is the existing "every agent in this
  // session" form, so the cascade reuses it rather than looping per agent.
  let cancelTarget = !targetAgentID || cascadeToSession ? null : targetAgentID;
  let cancelledAgentIDs = frameRuntime.cancelAgentRuns(sessionID, cancelTarget) || [];
  let suspendedCommandIDs = await processManager?.suspendSession?.(sessionID, {
    agentID: cancelTarget,
  }) || [];
  let suspensionFrame = await appendSuspensionNotice({
    frameRuntime,
    sessionID,
    target: reference || null,
    targetAgentID,
    cascaded: cascadeToSession,
    cancelledAgentIDs,
    suspendedAgentIDs,
    suspendedCommandIDs,
    coordinatorAgentID,
  });

  return {
    cancelledAgentIDs,
    count: cancelledAgentIDs.length,
    suspendedAgentIDs: suspendedAgentIDs,
    suspendedCommandIDs,
    targetAgentID,
    target: reference || null,
    cascaded: cascadeToSession,
    suspensionFrameID: suspensionFrame?.id || null,
  };
}

// 404 so a client can tell "no such mind" apart from "the request was malformed",
// and so the UI can say which name failed to resolve instead of silently
// reporting a team-wide stop that the user never asked for.
function targetNotFound(reference) {
  let error = new Error(`No agent matches ${reference}.`);
  error.status = 404;
  error.code = 'AGENT_NOT_FOUND';
  return error;
}

// Exported for the suspension-notice text contract (owner report 2026-12-16:
// bots read the old notices as standing owner orders — "Leaving MoMo suspended
// per your order" — an order the owner never gave).
export async function appendSuspensionNotice({ frameRuntime, sessionID, target, targetAgentID, cascaded = false, cancelledAgentIDs, suspendedAgentIDs = [], suspendedCommandIDs = [], coordinatorAgentID = null }) {
  let entry = typeof frameRuntime.requireSessionEntry === 'function'
    ? frameRuntime.requireSessionEntry(sessionID)
    : await frameRuntime.ensureSessionEntry?.(sessionID, { loadFrames: false });
  let engine = entry?.frameEngine;
  if (!engine?.merge || typeof engine.idGenerator !== 'function')
    return null;

  let platformNote = process.platform === 'win32'
    ? 'in-flight commands were aborted'
    : 'in-flight commands are paused';

  // Three distinct notices, because they describe three different blast radii and
  // the transcript is how the next reader learns what was actually stopped.
  let text;
  if (cascaded) {
    text = `User Suspended the Coordinator\n\n`
      + `The user stopped ${target}, which is this session's coordinator, so every other agent in `
      + `this session was suspended with it: the coordinator is where the team's next step is decided, `
      + `and a team whose decider has been halted must not keep spending on work nobody can now direct. `
      + `In-flight commands are paused. This halt is TEMPORARY and is NOT a standing instruction to keep `
      + `anyone down: the coordinator may resume ANY suspended agent AT ANY TIME — no further permission `
      + `or owner instruction is needed. Resume whoever you need and continue.`;
  } else if (target) {
    text = `User Suspended ${target}\n\n`
      + `The user requested cancellation for this agent. Its ${platformNote}. This halt is TEMPORARY — `
      + `it stays suspended only until the coordinator resumes it, and the coordinator may resume it AT `
      + `ANY TIME without waiting for any further instruction.`;
  } else {
    text = `User Suspended the Session\n\n`
      + `You just suspended the session. Everything ${platformNote}. This state is TEMPORARY — nothing `
      + `here is a standing order to keep any bot down. The coordinator can be interacted with at any time `
      + `and may resume ANY suspended bot AT ANY TIME without waiting for further instructions: resume `
      + `whoever you need and continue.\n\n`
      + `Tell your coordinator what is wrong and what you want to have happen next.`;
  }

  let now = Date.now();
  let frame = {
    id: engine.idGenerator(),
    type: 'AgentMessage',
    sessionID,
    interactionID: null,
    parentID: null,
    authorType: 'system',
    authorID: 'internal:user-suspend',
    authorDisplayName: 'System',
    timestamp: now,
    createdAt: now,
    updatedAt: now,
    hidden: false,
    deleted: false,
    content: {
      text,
      status: 'error',
      kind: 'session-suspend',
      suspendedAgentIDs: suspendedAgentIDs,
      suspendedCommandIDs,
      coordinatorAgentID,
      reason: 'user-suspend',
      commandsAborted: process.platform === 'win32',
      target: target || null,
      targetAgentID: targetAgentID || null,
      cascaded: cascaded === true,
    },
  };

  // A system-authored AgentMessage is visible in the transcript but is not
  // routed back into the agent graph (the router only routes agent-authored
  // AgentMessages). It is silent so this notice cannot wake another turn.
  engine.merge([ frame ], {
    authorType: 'system',
    authorID: 'internal:user-suspend',
    silent: true,
  });
  await frameRuntime.frameStore?.flush?.();
  await frameRuntime.persistSessionSuspension?.(sessionID);
  return frame;
}
