'use strict';

// Owner Vision 2026-12-21 (R5): the coordinator's internal prompting and its
// default agentic script are management-first — the coordinator is NOT to do
// direct task work; it is mandated to work through its team, verify the team is
// in place / create it, compile and manage subordinate todo lists, track
// progress, verify completions, and push back when work is incomplete, undone,
// or untested.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  COORDINATOR_DELEGATION_NUDGE_LINES,
  COORDINATOR_PREAMBLE_LINES,
} from '../../../src/core/plugins/agent-precepts.mjs';
import { getBehaviorScript } from '../../../src/core/scripts/script-registry.mjs';
import { validateScriptIR } from '../../../src/core/scripts/script-ir.mjs';

test('the coordinator preamble mandates working through the team and forbids direct task work', () => {
  let text = COORDINATOR_PREAMBLE_LINES.join('\n');
  assert.match(text, /NOT TO DO DIRECT WORK RELATED TO THE TASK AT HAND/i);
  assert.match(text, /mandated to work\s+through your team/i);
  assert.match(text, /invite them if they are not\s+present/i);
  assert.match(text, /verify your team is in place/i);
  assert.match(text, /create the team you need/i);
  assert.match(text, /subordinates' todo/i);
  assert.match(text, /push back/i);
  assert.match(text, /incomplete, undone, or untested/i);
  assert.match(text, /create or invite one/i);
  // Existing coordinator responsibilities survive.
  assert.match(text, /You are the coordinator and router/);
  assert.match(text, /You remain accountable for the outcome, not just the assignment\./);
});

test('the coordinator per-turn nudge repeats the management mandate and verification/push-back duty', () => {
  let text = COORDINATOR_DELEGATION_NUDGE_LINES.join('\n');
  assert.match(text, /Do NOT do direct work on the task yourself/i);
  assert.match(text, /mandated to work through\s+your team/i);
  assert.match(text, /create the bots and team and\s+invite them/i);
  assert.match(text, /compile subordinate todo lists/i);
  assert.match(text, /verify the\s+work yourself with evidence/i);
  assert.match(text, /push back/i);
  assert.match(text, /never accept a claim without proof/i);
});

test('the default coordinator script has a team-verification phase first and management phases', () => {
  let template = getBehaviorScript('coordinator-default');
  assert.ok(template);
  let validation = validateScriptIR(template.ir);
  assert.equal(validation.ok, true, JSON.stringify(validation.errors));

  assert.equal(template.ir.phases[0].id, '0_verify_team', 'the first step verifies the team is in place');
  let teamPhase = template.ir.phases[0];
  assert.match(teamPhase.prose.join(' '), /Verify your team is in place/);
  assert.match(teamPhase.prose.join(' '), /create the bots and the team you need and invite them/);
  assert.match(teamPhase.prose.join(' '), /agent-create/);
  assert.match(teamPhase.prose.join(' '), /team-create/);
  assert.match(teamPhase.prose.join(' '), /session-invite-agents/);
  assert.match(teamPhase.prose.join(' '), /not to do the task's direct work/);

  let script = template.script;
  assert.match(script, /You are not to do the task's direct work/);
  assert.match(script, /working through your team, not doing the task yourself/);
  assert.match(script, /Compile your subordinates' todo lists/);
  assert.match(script, /todo-.*agent parameter/);
  assert.match(script, /verify the work yourself with evidence/);
  assert.match(script, /push back — reopen the todo item or/);
  assert.match(script, /incomplete, undone, or untested/);
});
