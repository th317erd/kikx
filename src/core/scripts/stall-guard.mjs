'use strict';

// P6 slice (f) (plan section 7 P6, section 12.4): the accepted-items stall
// guard. Progress = proof-passing ACCEPTED todos (status 'complete') counted
// at every script advance; N consecutive advances with zero acceptances =>
// stalled, with a visible notice and an owner question — no matter how much
// todo churn happened. The guard state rides the agent record and resets on
// every fresh script-set (a new run starts a new guard).

export const STALL_LAP_LIMIT = 3;
export const SCRIPT_STALL_GUARD_FIELD = 'scriptStallGuard';

export function nextStallGuardState(previous, { lap, acceptCount, limit = STALL_LAP_LIMIT } = {}) {
  const count = Number.isFinite(acceptCount) && acceptCount > 0 ? Math.trunc(acceptCount) : 0;
  const priorStreak = previous && Number.isFinite(previous.zeroAcceptStreak) && previous.zeroAcceptStreak > 0
    ? Math.trunc(previous.zeroAcceptStreak)
    : 0;
  const streak = count > 0 ? 0 : priorStreak + 1;
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.trunc(limit) : STALL_LAP_LIMIT;
  const safeLap = Number.isFinite(lap) && lap >= 1 ? Math.trunc(lap) : 1;
  return {
    lap: safeLap,
    acceptCount: count,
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
  return {
    lap,
    acceptCount,
    zeroAcceptStreak,
    stalled: value.stalled === true,
  };
}
