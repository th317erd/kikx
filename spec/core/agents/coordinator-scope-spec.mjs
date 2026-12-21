'use strict';

// Owner Vision 2026-12-21 (§3.1.2): coordinator resolution is agent-level.
// Per session: agents.filter(isCoordinator).sort(agentRank).first, tie-break
// earliest createdAt; if none, walk up parents until the closest coordinator is
// found; none anywhere => none (no forced promotion of a non-coordinator).
// Authority flows DOWN the tree: a coordinator-flagged participant of a session
// may act on that session and its descendants.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ancestorSessionIDs,
  hasCoordinatorAuthority,
  nearestAncestorCoordinator,
  resolveCoordinatorCandidatesOnChain,
  resolveCoordinatorChain,
  resolveLocalCoordinatorAgentID,
  resolveSessionCoordinator,
} from '../../../src/core/agents/coordinator-scope.mjs';

function agent(id, options = {}) {
  return {
    id,
    name: id,
    isCoordinator: false,
    enabled: true,
    createdAt: 100,
    ...options,
  };
}

function session(id, { parentSessionID = null, participants = [] } = {}) {
  return {
    id,
    parentSessionID,
    participantAgentIDs: participants.slice(),
  };
}

function makeLookups(sessions, agents) {
  let sessionsByID = new Map(sessions.map((entry) => [ entry.id, entry ]));
  let agentsByID = new Map(agents.map((entry) => [ entry.id, entry ]));
  return {
    sessionsByID,
    agentsByID,
    getSession: (id) => sessionsByID.get(id) || null,
    getAgent: (id) => agentsByID.get(id) || null,
  };
}

// P (grandparent): z is coordinator, p2 is a worker.
// C (child): workers c1, c2.
// G (grandchild): workers x, y.
// C2 (sibling under P): worker q1.
// otherRoot: worker o1.
function makeTree() {
  let sessions = [
    session('P', { participants: [ 'z', 'p2' ] }),
    session('C', { parentSessionID: 'P', participants: [ 'c1', 'c2' ] }),
    session('G', { parentSessionID: 'C', participants: [ 'x', 'y' ] }),
    session('C2', { parentSessionID: 'P', participants: [ 'q1' ] }),
    session('otherRoot', { participants: [ 'o1' ] }),
  ];
  let agents = [
    agent('z', { isCoordinator: true, createdAt: 100 }),
    agent('p2', { createdAt: 90 }),
    agent('c1', { createdAt: 50 }),
    agent('c2', { createdAt: 60 }),
    agent('x', { createdAt: 10 }),
    agent('y', { createdAt: 20 }),
    agent('q1', { createdAt: 30 }),
    agent('o1', { createdAt: 40 }),
  ];
  return makeLookups(sessions, agents);
}

// ---------------------------------------------------------------------------
// Resolution: agent flag + rank + ancestor walk
// ---------------------------------------------------------------------------

test('coordinator of a grandchild is the grandparent coordinator, at depth 2', () => {
  let { getSession, getAgent } = makeTree();

  let atG = resolveSessionCoordinator({ sessionID: 'G', getSession, getAgent });
  assert.equal(atG.coordinatorAgentID, 'z');
  assert.equal(atG.source, 'inherited');
  assert.equal(atG.ownerSessionID, 'P');
  assert.deepEqual(atG.chain, [ 'G', 'C', 'P' ]);

  let atC = resolveSessionCoordinator({ sessionID: 'C', getSession, getAgent });
  assert.equal(atC.coordinatorAgentID, 'z');
  assert.equal(atC.source, 'inherited');
});

test('rank picks the highest leadership_score coordinator participant; non-coordinators are ignored', () => {
  let sessions = [
    session('S', { participants: [ 'low', 'worker', 'high' ] }),
  ];
  let agents = [
    agent('low', { isCoordinator: true, tags: [ { name: 'leadership_score', value: 2 } ], createdAt: 100 }),
    agent('worker', { isCoordinator: false, tags: [ { name: 'leadership_score', value: 10 } ], createdAt: 1 }),
    agent('high', { isCoordinator: true, tags: [ { name: 'leadership_score', value: 9 } ], createdAt: 200 }),
  ];
  let { getSession, getAgent } = makeLookups(sessions, agents);

  let resolved = resolveSessionCoordinator({ sessionID: 'S', getSession, getAgent });
  assert.equal(resolved.coordinatorAgentID, 'high', 'highest-ranked COORDINATOR wins; worker score ignored');
  assert.equal(resolved.source, 'explicit');
});

test('equal rank tie-breaks by earliest creation time', () => {
  let sessions = [
    session('S', { participants: [ 'late', 'early' ] }),
  ];
  let agents = [
    agent('late', { isCoordinator: true, createdAt: 500 }),
    agent('early', { isCoordinator: true, createdAt: 100 }),
  ];
  let { getSession, getAgent } = makeLookups(sessions, agents);

  let resolved = resolveSessionCoordinator({ sessionID: 'S', getSession, getAgent });
  assert.equal(resolved.coordinatorAgentID, 'early', 'earliest created coordinator wins the tie');

  // Equal creation time also tie-breaks deterministically by id.
  let tieBreak = makeLookups(
    [ session('T', { participants: [ 'b', 'a' ] }) ],
    [ agent('b', { isCoordinator: true, createdAt: 100 }), agent('a', { isCoordinator: true, createdAt: 100 }) ],
  );
  assert.equal(
    resolveSessionCoordinator({ sessionID: 'T', ...tieBreak }).coordinatorAgentID,
    'a',
  );
});

test('crown recency breaks equal leadership_score ties before creation time', () => {
  let sessions = [ session('S', { participants: [ 'olderCrown', 'newerCrown' ] }) ];
  let agents = [
    agent('olderCrown', { isCoordinator: true, createdAt: 1, crownedAt: 10, crownedClock: '00000000010-0000-a' }),
    agent('newerCrown', { isCoordinator: true, createdAt: 2, crownedAt: 20, crownedClock: '00000000020-0000-b' }),
  ];
  let { getSession, getAgent } = makeLookups(sessions, agents);
  assert.equal(
    resolveSessionCoordinator({ sessionID: 'S', getSession, getAgent }).coordinatorAgentID,
    'newerCrown',
  );
});

test('selection follows the coordinator flag and rank only (enabled is not a selection filter)', () => {
  let { getSession, getAgent } = makeLookups(
    [ session('S', { participants: [ 'off', 'on' ] }) ],
    [
      agent('off', { isCoordinator: true, enabled: false, tags: [ { name: 'leadership_score', value: 10 } ] }),
      agent('on', { isCoordinator: true }),
    ],
  );
  // The disabled coordinator still resolves (routing then reports the agent is
  // disabled at run time — the existing error contract).
  assert.equal(
    resolveSessionCoordinator({ sessionID: 'S', getSession, getAgent }).coordinatorAgentID,
    'off',
  );
});

test('closest session wins: a child coordinator beats a higher-ranked ancestor coordinator', () => {
  let sessions = [
    session('P', { participants: [ 'z' ] }),
    session('C', { parentSessionID: 'P', participants: [ 'c1' ] }),
    session('G', { parentSessionID: 'C', participants: [ 'x' ] }),
  ];
  let agents = [
    agent('z', { isCoordinator: true, tags: [ { name: 'leadership_score', value: 10 } ] }),
    agent('c1', { isCoordinator: true, tags: [ { name: 'leadership_score', value: 1 } ] }),
    agent('x'),
  ];
  let { getSession, getAgent } = makeLookups(sessions, agents);

  let atC = resolveSessionCoordinator({ sessionID: 'C', getSession, getAgent });
  assert.equal(atC.coordinatorAgentID, 'c1');
  assert.equal(atC.source, 'explicit');
  assert.equal(atC.ownerSessionID, 'C');

  // Grandchild inherits the CLOSEST ancestor's coordinator (C, not P).
  let atG = resolveSessionCoordinator({ sessionID: 'G', getSession, getAgent });
  assert.equal(atG.coordinatorAgentID, 'c1');
  assert.equal(atG.source, 'inherited');
  assert.equal(atG.ownerSessionID, 'C');
});

test('a session with only workers has NO coordinator — no forced promotion', () => {
  let { getSession, getAgent } = makeLookups(
    [ session('root', { participants: [ 'w1', 'w2' ] }) ],
    [ agent('w1'), agent('w2') ],
  );
  let resolved = resolveSessionCoordinator({ sessionID: 'root', getSession, getAgent });
  assert.equal(resolved.coordinatorAgentID, null);
  assert.equal(resolved.source, 'none');
  assert.equal(resolved.ownerSessionID, null);
});

test('a child with no participants at all inherits an ancestor coordinator', () => {
  let { getSession, getAgent } = makeLookups(
    [
      session('P', { participants: [ 'z' ] }),
      session('empty', { parentSessionID: 'P', participants: [] }),
    ],
    [ agent('z', { isCoordinator: true }) ],
  );
  let resolved = resolveSessionCoordinator({ sessionID: 'empty', getSession, getAgent });
  assert.equal(resolved.coordinatorAgentID, 'z');
  assert.equal(resolved.source, 'inherited');
  assert.equal(resolved.ownerSessionID, 'P');
});

test('a chain with no participants or coordinators anywhere resolves to none', () => {
  let { getSession, getAgent } = makeLookups(
    [ session('lonely', { participants: [] }) ],
    [],
  );
  let resolution = resolveSessionCoordinator({ sessionID: 'lonely', getSession, getAgent });
  assert.equal(resolution.coordinatorAgentID, null);
  assert.equal(resolution.source, 'none');
});

// ---------------------------------------------------------------------------
// Authority: flows DOWN, requires the coordinator flag + participation
// ---------------------------------------------------------------------------

test('a coordinator participating in an ancestor may command the child and grandchild', () => {
  let { getSession, getAgent } = makeTree();

  let atC = hasCoordinatorAuthority({ agentID: 'z', targetSessionID: 'C', getSession, getAgent });
  assert.equal(atC.allowed, true);
  assert.equal(atC.reason, 'ancestor');
  assert.equal(atC.ownerSessionID, 'P');

  let atG = hasCoordinatorAuthority({ agentID: 'z', targetSessionID: 'G', getSession, getAgent });
  assert.equal(atG.allowed, true);
  assert.equal(atG.reason, 'ancestor');
  assert.equal(atG.ownerSessionID, 'P');

  let atP = hasCoordinatorAuthority({ agentID: 'z', targetSessionID: 'P', getSession, getAgent });
  assert.equal(atP.allowed, true);
  assert.equal(atP.reason, 'self');
});

test('authority does not flow UP or SIDEWAYS', () => {
  let agents = [
    agent('z', { isCoordinator: true }),
    agent('c1', { isCoordinator: true }),
    agent('q1', { isCoordinator: true }),
    agent('p2'),
    agent('x'),
  ];
  let sessions = [
    session('P', { participants: [ 'z', 'p2' ] }),
    session('C', { parentSessionID: 'P', participants: [ 'c1', 'x' ] }),
    session('G', { parentSessionID: 'C', participants: [ 'x' ] }),
    session('C2', { parentSessionID: 'P', participants: [ 'q1' ] }),
  ];
  let { getSession, getAgent } = makeLookups(sessions, agents);

  // c1 coordinates C, not P.
  let up = hasCoordinatorAuthority({ agentID: 'c1', targetSessionID: 'P', getSession, getAgent });
  assert.equal(up.allowed, false);
  assert.equal(up.reason, 'not-coordinator');

  // q1 coordinates C2 — a sibling branch, not G.
  let side = hasCoordinatorAuthority({ agentID: 'q1', targetSessionID: 'G', getSession, getAgent });
  assert.equal(side.allowed, false);

  // c1 still commands its own descendants though (C -> G).
  let down = hasCoordinatorAuthority({ agentID: 'c1', targetSessionID: 'G', getSession, getAgent });
  assert.equal(down.allowed, true);
  assert.equal(down.reason, 'ancestor');
});

test('a coordinator flag without participation on the chain grants no authority', () => {
  let { getSession, getAgent } = makeTree();
  // z is a coordinator but not a participant of G (only of P). C2 is under P;
  // otherRoot is a separate tree z never participates in.
  let elsewhere = hasCoordinatorAuthority({ agentID: 'z', targetSessionID: 'otherRoot', getSession, getAgent });
  assert.equal(elsewhere.allowed, false);
  assert.equal(elsewhere.reason, 'not-coordinator');
});

test('a participant without the coordinator flag has no authority', () => {
  let { getSession, getAgent } = makeTree();
  let worker = hasCoordinatorAuthority({ agentID: 'p2', targetSessionID: 'P', getSession, getAgent });
  assert.equal(worker.allowed, false);
  assert.equal(worker.reason, 'not-coordinator');

  let outsider = hasCoordinatorAuthority({ agentID: 'ghost', targetSessionID: 'P', getSession, getAgent });
  assert.equal(outsider.allowed, false);
});

// ---------------------------------------------------------------------------
// Termination: cycles, dangling parents, unknown session, depth cap
// ---------------------------------------------------------------------------

test('a parent cycle terminates with a defined result and does not hang', () => {
  let sessions = [
    session('P', { parentSessionID: 'Q', participants: [ 'p1' ] }),
    session('Q', { parentSessionID: 'P', participants: [ 'q1' ] }),
  ];
  let agents = [
    agent('p1', { isCoordinator: true }),
    agent('q1', { isCoordinator: true }),
    agent('outsider', { isCoordinator: true }),
  ];
  let { getSession, getAgent } = makeLookups(sessions, agents);

  let walked = resolveSessionCoordinator({ sessionID: 'P', getSession, getAgent });
  assert.equal(walked.cycleDetected, true);
  assert.equal(walked.stopped, 'cycle');
  assert.deepEqual(walked.chain, [ 'P', 'Q' ]);
  assert.equal(walked.coordinatorAgentID, 'p1');
  assert.equal(walked.source, 'explicit');

  assert.equal(hasCoordinatorAuthority({ agentID: 'p1', targetSessionID: 'P', getSession, getAgent }).allowed, true);
  assert.equal(hasCoordinatorAuthority({ agentID: 'q1', targetSessionID: 'P', getSession, getAgent }).allowed, true);
  assert.equal(hasCoordinatorAuthority({ agentID: 'outsider', targetSessionID: 'P', getSession, getAgent }).allowed, false);
});

test('a dangling parentSessionID terminates and reports the missing session', () => {
  let sessions = [
    session('orphan', { parentSessionID: 'deletedSession', participants: [ 'a1' ] }),
  ];
  let agents = [ agent('a1', { isCoordinator: true }) ];
  let { getSession, getAgent } = makeLookups(sessions, agents);

  let walked = resolveSessionCoordinator({ sessionID: 'orphan', getSession, getAgent });
  assert.equal(walked.stopped, 'missing');
  assert.equal(walked.missingSessionID, 'deletedSession');
  assert.deepEqual(walked.chain, [ 'orphan' ]);
  assert.equal(walked.coordinatorAgentID, 'a1');
  assert.equal(walked.source, 'explicit');
});

test('an unknown session id resolves to null with the walk reported, not a throw', () => {
  let { getSession, getAgent } = makeTree();
  let walked = resolveSessionCoordinator({ sessionID: 'doesNotExist', getSession, getAgent });
  assert.equal(walked.coordinatorAgentID, null);
  assert.equal(walked.source, 'none');
  assert.deepEqual(walked.chain, []);
  assert.equal(walked.stopped, 'missing');
  assert.equal(walked.missingSessionID, 'doesNotExist');
});

test('the ancestor walk is depth-capped', () => {
  let sessions = [];
  for (let index = 0; index < 80; index += 1)
    sessions.push(session(`s${index}`, { parentSessionID: index === 0 ? null : `s${index - 1}` }));

  let { getSession, getAgent } = makeLookups(sessions, []);
  let walked = resolveSessionCoordinator({ sessionID: 's79', getSession, getAgent, maxDepth: 10 });
  assert.equal(walked.stopped, 'depth');
  assert.equal(walked.chain.length, 10);
  assert.equal(walked.chain[0], 's79');
});

// ---------------------------------------------------------------------------
// Chain reporting
// ---------------------------------------------------------------------------

test('resolveCoordinatorChain lists distinct coordinators nearest first, ranked within a session', () => {
  let sessions = [
    session('P', { participants: [ 'z' ] }),
    session('C', { parentSessionID: 'P', participants: [ 'c1', 'c2', 'w' ] }),
    session('G', { parentSessionID: 'C', participants: [ 'x', 'y' ] }),
  ];
  let agents = [
    agent('z', { isCoordinator: true }),
    agent('c1', { isCoordinator: true, tags: [ { name: 'leadership_score', value: 2 } ] }),
    agent('c2', { isCoordinator: true, tags: [ { name: 'leadership_score', value: 8 } ] }),
    agent('w'),
    agent('x'),
    agent('y'),
  ];
  let { getSession, getAgent } = makeLookups(sessions, agents);

  let chain = resolveCoordinatorChain({ sessionID: 'G', getSession, getAgent });
  assert.deepEqual(chain.chain.map((entry) => entry.agentID), [ 'c2', 'c1', 'z' ]);
  assert.deepEqual(chain.chain.map((entry) => entry.sessionID), [ 'C', 'C', 'P' ]);

  // Excluding the bot ending its turn finds the next coordinator (same session first).
  let next = resolveCoordinatorCandidatesOnChain({
    sessionID: 'G',
    getSession,
    getAgent,
    excludeAgentID: 'c2',
  });
  assert.deepEqual(next.chain.map((entry) => entry.agentID), [ 'c1', 'z' ]);
});

test('nearestAncestorCoordinator names the session that grants authority, for refusal text', () => {
  let { getSession, getAgent } = makeTree();

  let found = nearestAncestorCoordinator({ sessionID: 'G', agentID: 'z', getSession, getAgent });
  assert.equal(found.found, true);
  assert.equal(found.sessionID, 'P');

  let missing = nearestAncestorCoordinator({ sessionID: 'G', agentID: 'nobody', getSession, getAgent });
  assert.equal(missing.found, false);
  assert.equal(missing.sessionID, null);
});

test('resolveLocalCoordinatorAgentID picks the local ranked coordinator or null', () => {
  let agents = new Map([
    [ 'a', agent('a', { isCoordinator: true, tags: [ { name: 'leadership_score', value: 3 } ] }) ],
    [ 'b', agent('b', { isCoordinator: true, tags: [ { name: 'leadership_score', value: 7 } ] }) ],
    [ 'w', agent('w') ],
  ]);
  let sessionRecord = { participantAgentIDs: [ 'a', 'b', 'w' ] };
  assert.equal(resolveLocalCoordinatorAgentID(sessionRecord, sessionRecord.participantAgentIDs, agents), 'b');

  let workersOnly = { participantAgentIDs: [ 'w' ] };
  assert.equal(resolveLocalCoordinatorAgentID(workersOnly, workersOnly.participantAgentIDs, agents), null);
});

test('ancestorSessionIDs returns the chain ids nearest first', () => {
  let { getSession } = makeTree();
  assert.deepEqual(ancestorSessionIDs('G', getSession), [ 'G', 'C', 'P' ]);
});

// ---------------------------------------------------------------------------
// Guard: this module must not import anything
// ---------------------------------------------------------------------------

test('coordinator-scope.mjs is pure: it imports nothing', async () => {
  let fs = await import('node:fs/promises');
  let source = await fs.readFile(new URL('../../../src/core/agents/coordinator-scope.mjs', import.meta.url), 'utf8');
  assert.equal(/^\s*import\s/m.test(source), false, 'coordinator-scope.mjs gained an import; it must stay pure');
});
