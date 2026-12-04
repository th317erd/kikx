'use strict';

// P6 slice (f) (plan section 7 P6, section 12.4): the accepted-items stall
// guard. Progress = proof-passing ACCEPTED todos (status 'complete') counted
// at every script advance; N consecutive advances with zero acceptances =>
// stalled, with a visible notice and an owner question — no matter how much
// todo churn happened. The guard state rides the agent record and resets on
// every fresh script-set (a new run starts a new guard).

// P6 defect 3 (docs/reports/2026-12-01-agentic-scripts-p6-defect-report.md):
// acceptCount arrives as the CUMULATIVE completed-todo total, so "count > 0"
// was true forever after the first acceptance and the streak could never rise
// again — the guard went permanently inert. The measure is the DELTA since the
// previous advance; the stored total is the baseline for the next comparison.

export const STALL_LAP_LIMIT = 3;
export const SCRIPT_STALL_GUARD_FIELD = 'scriptStallGuard';

export function nextStallGuardState(previous, { lap, acceptCount, limit = STALL_LAP_LIMIT } = {}) {
  const count = Number.isFinite(acceptCount) && acceptCount > 0 ? Math.trunc(acceptCount) : 0;
  const priorStreak = previous && Number.isFinite(previous.zeroAcceptStreak) && previous.zeroAcceptStreak > 0
    ? Math.trunc(previous.zeroAcceptStreak)
    : 0;
  // Progress is the DELTA since the previous advance, so a first observation
  // has no previous total to compare against. Two cases:
  //   count === 0 — nothing was ever accepted, so this advance genuinely had
  //                 zero acceptances and the streak starts counting now;
  //   count  > 0 — the work may predate this run, so it cannot vouch for
  //                 progress here; record the baseline and start the streak at
  //                 0 (a fresh script-set clears the guard, so a new run must
  //                 not stall on work an earlier run accepted).
  const hasBaseline = previous != null && Number.isFinite(previous.acceptCount);
  const priorTotal = hasBaseline ? Math.max(0, Math.trunc(previous.acceptCount)) : null;
  const delta = hasBaseline ? Math.max(0, count - priorTotal) : count;
  const streak = delta > 0 ? 0 : priorStreak + 1;
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.trunc(limit) : STALL_LAP_LIMIT;
  const safeLap = Number.isFinite(lap) && lap >= 1 ? Math.trunc(lap) : 1;
  return {
    lap: safeLap,
    acceptCount: count,
    acceptedSinceLastAdvance: delta,
    zeroAcceptStreak: streak,
    stalled: streak >= safeLimit,
  };
}

export function buildStallNotice(streak) {
  const n = Number.isFinite(streak) && streak > 0 ? Math.trunc(streak) : STALL_LAP_LIMIT;
  return `Stall guard: ${n} consecutive script advances with zero accepted todos. `
    + 'Post a visible notice and ask the owner this question: '
    + `"No accepted work across ${n} advances — should I re-plan, broaden the Mission, or do you want to redirect?"`;
}

export function normalizeStallGuardFieldValue(value) {
  if (value == null || typeof value !== 'object' || Array.isArray(value))
    return null;
  const lap = Number.isFinite(value.lap) && value.lap >= 1 ? Math.trunc(value.lap) : 1;
  const acceptCount = Number.isFinite(value.acceptCount) && value.acceptCount >= 0 ? Math.trunc(value.acceptCount) : 0;
  const zeroAcceptStreak = Number.isFinite(value.zeroAcceptStreak) && value.zeroAcceptStreak >= 0
    ? Math.trunc(value.zeroAcceptStreak)
    : 0;
  const acceptedSinceLastAdvance =
    Number.isFinite(value.acceptedSinceLastAdvance) && value.acceptedSinceLastAdvance >= 0
      ? Math.trunc(value.acceptedSinceLastAdvance)
      : 0;
  return {
    lap,
    acceptCount,
    acceptedSinceLastAdvance,
    zeroAcceptStreak,
    stalled: value.stalled === true,
  };
}
