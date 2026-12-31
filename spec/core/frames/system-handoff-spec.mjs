'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FrameTypeSystem,
  FrameTypeSystemHandoff,
  createTypedFrame,
} from '../../../src/core/frames/frame-types/index.mjs';
import { shouldRouteToAgents } from '../../../src/core/agents/agent-route/targeting.mjs';
import { frameToModelTurn, resolvePromptContent } from '../../../src/core/plugins/agent-model-context.mjs';
import { frameMatchesWindowFilters, defaultFrameWindowFilters } from '../../../src/shared/frame-window-filters.mjs';
import { isPreviewVisibleFrame } from '../../../src/core/aeordb/frame-store-normalizers.mjs';
import {
  describeCoordinationWake,
  isCoordinationWakeFrame,
  isThreadVisibleFrame,
} from '../../../src/shared/coordination-visibility.mjs';
import {
  SYSTEM_HANDOFF_FRAME_TYPE,
  frameTypePolicy,
  isCompactionVisibleFrame,
  isModelContextVisibleFrame,
} from '../../../src/shared/frame-type-policies.mjs';

function systemHandoff(overrides = {}) {
  return {
    id: 'handoff-1',
    type: SYSTEM_HANDOFF_FRAME_TYPE,
    sessionID: 'ses_1',
    authorType: 'system',
    authorID: 'internal:session-message',
    authorDisplayName: 'Zav',
    targetAgentID: 'agent-worker',
    hidden: false,
    deleted: false,
    scheduledAt: 1000,
    scheduledStatus: 'fired',
    content: {
      text: 'Please wire the sidebar seam.',
      status: 'scheduled',
      handoffKind: 'message',
      inviterName: 'Zav',
      agentName: 'Kikx-Node-Eng',
      instruction: 'Please wire the sidebar seam.',
    },
    ...overrides,
  };
}

test('SystemHandoff frame class owns its projection and routing policy', () => {
  let typed = createTypedFrame(systemHandoff());
  assert.ok(typed instanceof FrameTypeSystemHandoff);
  assert.ok(typed instanceof FrameTypeSystem);
  assert.equal(typed.presentationKind, 'system-handoff');
  assert.equal(typed.isRenderable(), true);
  assert.equal(typed.isThreadVisible(), true);
  assert.equal(typed.isPreviewVisible(), true);
  assert.equal(typed.isModelContextVisible(), false);
  assert.equal(typed.isCompactionVisible(), false);
  assert.equal(typed.toAgentMessage(), null, 'trigger-only handoff is not duplicated in history');
  assert.equal(typed.getRoutingTarget(), 'agent-worker');
  assert.deepEqual(frameTypePolicy(systemHandoff()), frameTypePolicy('SystemHandoff'));

  let deleted = createTypedFrame(systemHandoff({ deleted: true }));
  assert.equal(deleted.isThreadVisible(), false);
  assert.equal(typed.getRoutingTarget() !== null, true);
  assert.equal(createTypedFrame(systemHandoff({ targetAgentID: '' })).getRoutingTarget(), null);
});

test('SystemHandoff is thread/preview visible with User category but not model/compaction content', () => {
  let frame = systemHandoff();
  let defaults = defaultFrameWindowFilters();
  assert.equal(frameMatchesWindowFilters(frame, defaults), true);
  assert.equal(frameMatchesWindowFilters(frame, { ...defaults, user: false }), false);
  assert.equal(isPreviewVisibleFrame(frame), true);
  assert.equal(isThreadVisibleFrame(frame), true);
  assert.equal(isModelContextVisibleFrame(frame), false);
  assert.equal(isCompactionVisibleFrame(frame), false);

  // Trigger text still reaches the current turn through the prompt envelope.
  assert.equal(frameToModelTurn(frame), null);
  assert.equal(resolvePromptContent({ frame }), 'Please wire the sidebar seam.');
});

test('SystemHandoff routes only targeted creations to its target agent', () => {
  let frame = systemHandoff();
  assert.equal(shouldRouteToAgents({ change: { operation: 'create' } }, frame), true);
  assert.equal(shouldRouteToAgents({ change: { operation: 'create' } }, systemHandoff({ targetAgentID: '' })), false);
  assert.equal(shouldRouteToAgents({ change: { operation: 'create' } }, systemHandoff({ content: { text: '  ' } })), false);
  assert.equal(shouldRouteToAgents({ change: { operation: 'update' } }, frame), false);
  assert.equal(shouldRouteToAgents({ change: { operation: 'update' } }, { ...frame, coordinated: true }), true);
  assert.equal(shouldRouteToAgents({ change: { operation: 'create' } }, systemHandoff({ deleted: true })), false);
});

test('description reads structured invite/message metadata and keeps legacy compatibility', () => {
  let message = describeCoordinationWake(systemHandoff());
  assert.equal(message.action, 'message');
  assert.equal(message.inviter, 'Zav');
  assert.equal(message.invitee, 'Kikx-Node-Eng');
  assert.equal(message.instruction, 'Please wire the sidebar seam.');

  let invite = describeCoordinationWake(systemHandoff({
    authorID: 'internal:session-invite',
    authorDisplayName: 'Zav',
    content: {
      text: 'You have been invited to "Build" by Zav. Kikx-Node-Eng, review the session context now and wait.',
      handoffKind: 'invite',
      invite: true,
      inviterName: 'Zav',
      sessionTitle: 'Build',
      agentName: 'Kikx-Node-Eng',
      instruction: 'Kikx-Node-Eng, review the session context now and wait.',
    },
  }));
  assert.equal(invite.action, 'invite');
  assert.equal(invite.inviter, 'Zav');
  assert.equal(invite.sessionTitle, 'Build');
  assert.equal(invite.instruction, 'Kikx-Node-Eng, review the session context now and wait.');
  assert.equal(isCoordinationWakeFrame(systemHandoff()), true);

  // Historical hidden UserMessage wake still resolves through the compatibility path.
  let legacy = systemHandoff({
    type: 'UserMessage',
    hidden: true,
    authorID: 'internal:session-invite',
    content: {
      text: 'You have been invited to "Build" by Zav. Kikx-Node-Eng, review the session context now.',
      agentName: 'Kikx-Node-Eng',
      invite: true,
    },
  });
  assert.equal(isCoordinationWakeFrame(legacy), true);
  assert.equal(isThreadVisibleFrame(legacy), true);
});
