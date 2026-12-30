'use strict';

// Coordinator notices are advisory wake carriers. When several updates/todo
// completions/end-turn notices from the same agent queued behind a long worker
// turn, routing each one as its own coordinator turn re-runs verification for
// stale snapshots. Skip any notice superseded by a newer frame from the same
// author to the same coordinator; the newest notice carries the current state.
export function isSupersededCoordinatorNotice(frame, frames, targetAgentID) {
  if (!frame?.content?.coordinatorNoticeKind)
    return false;

  let authorID = typeof frame.authorID === 'string' ? frame.authorID : '';
  let order = Number(frame.order) || 0;
  if (!authorID || !targetAgentID || frame.targetAgentID !== targetAgentID)
    return false;

  return (Array.isArray(frames) ? frames : []).some((other) => {
    if (!other || other.id === frame.id || other.deleted === true)
      return false;
    if (other.targetAgentID !== targetAgentID || other.authorID !== authorID)
      return false;
    if (Number(other.order) <= order)
      return false;
    return Boolean(other.content?.coordinatorNoticeKind)
      || other.type === 'AgentMessage'
      || other.type === 'UserMessage';
  });
}
