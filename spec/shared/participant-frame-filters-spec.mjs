'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  frameParticipantKey,
  hasActiveParticipantFilters,
  isImportantParticipantFrame,
  nextParticipantFilterState,
  normalizeParticipantFilterState,
  normalizeParticipantFilters,
  participantFilterAllowsFrame,
  participantFiltersForSession,
  setParticipantFilterState,
} from '../../src/shared/participant-frame-filters.mjs';

const AGENT_A = { kind: 'agent', id: 'agent_a', name: 'Alpha' };
const AGENT_B = { kind: 'agent', id: 'agent_b', name: 'Beta' };
const USER = { kind: 'user', id: 'user_1', name: 'Wyatt' };

function frame(type, authorType, authorID, extra = {}) {
  return {
    id: `${type}:${authorID}:${Math.random()}`,
    type,
    authorType,
    authorID,
    sessionID: 's1',
    content: { text: type },
    ...extra,
  };
}

test('participant filters normalize to full/partial/none and default to full', () => {
  assert.equal(normalizeParticipantFilterState(undefined), 'full');
  assert.equal(normalizeParticipantFilterState('FULL'), 'full');
  assert.equal(normalizeParticipantFilterState('partial'), 'partial');
  assert.equal(normalizeParticipantFilterState('none'), 'none');
  assert.equal(normalizeParticipantFilterState('bogus'), 'full');

  assert.deepEqual(normalizeParticipantFilters({ 'agent:agent_a': 'partial', 'user:user_1': 'none' }), {
    'agent:agent_a': 'partial',
    'user:user_1': 'none',
  });
  assert.deepEqual(normalizeParticipantFilters({ 'agent:agent_a': 'bogus' }), {});
});

test('cycling a participant filter visits full -> partial -> none -> full', () => {
  assert.equal(nextParticipantFilterState('full'), 'partial');
  assert.equal(nextParticipantFilterState('partial'), 'none');
  assert.equal(nextParticipantFilterState('none'), 'full');
  assert.equal(nextParticipantFilterState(undefined), 'partial');
});

test('setting a participant state replaces the map and removes full entries', () => {
  let start = { 'agent:agent_a': 'partial', 'agent:agent_b': 'none' };
  let partial = setParticipantFilterState(start, AGENT_A, 'partial');
  assert.notEqual(partial, start, 'state writes are top-level immutable replacements');
  assert.deepEqual(partial, { 'agent:agent_a': 'partial', 'agent:agent_b': 'none' });

  let cleared = setParticipantFilterState(partial, AGENT_A, 'full');
  assert.deepEqual(cleared, { 'agent:agent_b': 'none' }, 'full is the default and is omitted');
  assert.equal(hasActiveParticipantFilters(cleared), true);
  assert.equal(hasActiveParticipantFilters(setParticipantFilterState(cleared, AGENT_B, 'full')), false);
});

test('participantFiltersForSession isolates filters by session', () => {
  let state = {
    participantFiltersBySessionID: {
      s1: { 'agent:agent_a': 'partial' },
      s2: { 'agent:agent_b': 'none' },
    },
  };
  assert.deepEqual(participantFiltersForSession(state, 's1'), { 'agent:agent_a': 'partial' });
  assert.deepEqual(participantFiltersForSession(state, 'missing'), {});
});

test('frame authorship maps agents and users without attributing system frames', () => {
  assert.equal(frameParticipantKey(frame('AgentMessage', 'agent', 'agent_a')), 'agent:agent_a');
  assert.equal(frameParticipantKey(frame('UserMessage', 'user', 'user_1')), 'user:user_1');
  assert.equal(frameParticipantKey(frame('CompactionFrame', 'system', 'internal:compaction')), null);
  assert.equal(frameParticipantKey(frame('ShellToolFrame', 'tool', 'exec')), null);
  assert.equal(frameParticipantKey({ type: 'AgentMessage', authorID: 'agent_a' }), 'agent:agent_a',
    'older/legacy frames without authorType still attribute by their message type');
  assert.equal(frameParticipantKey({ type: 'UserMessage', authorID: 'user_1' }), 'user:user_1');
});

test('important participant frames are Questions, Progress, and End-Turn variants', () => {
  for (let important of [
    { type: 'Question' },
    { type: 'AgentProgress' },
    { type: 'EndTurnToolFrame' },
    { type: 'AgentMessage', content: { turnReport: true } },
  ])
    assert.equal(isImportantParticipantFrame(important), true, `${important.type} must be important`);

  for (let ordinary of [
    { type: 'AgentMessage', content: { text: 'ordinary answer' } },
    { type: 'UserMessage' },
    { type: 'ShellToolFrame', content: { toolName: 'exec' } },
    { type: 'ToolCall', content: { toolName: 'read-file' } },
  ])
    assert.equal(isImportantParticipantFrame(ordinary), false, `${ordinary.type} must not be important`);
});

test('full shows every frame authored by that participant', () => {
  let filters = { 'agent:agent_a': 'full' };
  assert.equal(participantFilterAllowsFrame(frame('AgentMessage', 'agent', 'agent_a'), filters), true);
  assert.equal(participantFilterAllowsFrame(frame('ShellToolFrame', 'agent', 'agent_a'), filters), true);
  assert.equal(participantFilterAllowsFrame(frame('Question', 'agent', 'agent_a'), filters), true);
  assert.equal(participantFilterAllowsFrame(frame('AgentProgress', 'agent', 'agent_a'), filters), true);
  assert.equal(participantFilterAllowsFrame(frame('EndTurnToolFrame', 'agent', 'agent_a'), filters), true);
});

test('partial shows only important frames from that participant', () => {
  let filters = { 'agent:agent_a': 'partial' };
  assert.equal(participantFilterAllowsFrame(frame('Question', 'agent', 'agent_a'), filters), true);
  assert.equal(participantFilterAllowsFrame(frame('AgentProgress', 'agent', 'agent_a'), filters), true);
  assert.equal(participantFilterAllowsFrame(frame('EndTurnToolFrame', 'agent', 'agent_a'), filters), true);
  assert.equal(participantFilterAllowsFrame(
    frame('AgentMessage', 'agent', 'agent_a', { content: { text: 'legacy report', turnReport: true } }),
    filters,
  ), true, 'legacy AgentMessage turnReport is an End-Turn variant');

  assert.equal(participantFilterAllowsFrame(frame('AgentMessage', 'agent', 'agent_a'), filters), false);
  assert.equal(participantFilterAllowsFrame(frame('ShellToolFrame', 'agent', 'agent_a'), filters), false);
  assert.equal(participantFilterAllowsFrame(frame('AgentThinking', 'agent', 'agent_a'), filters), false);
});

test('none hides absolutely everything from that participant, important frames included', () => {
  let filters = { 'agent:agent_a': 'none' };
  for (let hidden of [
    frame('AgentMessage', 'agent', 'agent_a'),
    frame('ShellToolFrame', 'agent', 'agent_a'),
    frame('Question', 'agent', 'agent_a'),
    frame('AgentProgress', 'agent', 'agent_a'),
    frame('EndTurnToolFrame', 'agent', 'agent_a'),
  ])
    assert.equal(participantFilterAllowsFrame(hidden, filters), false, `${hidden.type} must be hidden`);
});

test('one participant filter never hides another participant or system output', () => {
  let filters = { 'agent:agent_a': 'none', 'user:user_1': 'partial' };
  assert.equal(participantFilterAllowsFrame(frame('AgentMessage', 'agent', 'agent_b'), filters), true);
  assert.equal(participantFilterAllowsFrame(frame('AgentMessage', 'user', 'user_1'), filters), false,
    'user partial keeps only important frames, and UserMessage is not important');
  assert.equal(participantFilterAllowsFrame(frame('Question', 'agent', 'agent_b'), filters), true);
  assert.equal(participantFilterAllowsFrame(frame('CompactionFrame', 'system', 'internal:compaction'), filters), true);
});
