'use strict';

// Agentic Script Select Box + Textarea form state helpers (Owner Vision
// 2026-12-21 §3.1.1). Kept out of kikx-state.mjs to respect the source-file
// size cap. Pure functions over the app state object.

export function setAgentScriptOptions(data = {}, state = {}) {
  state.agentScriptBuiltIns = Array.isArray(data?.builtIns) ? data.builtIns.map((entry) => ({ ...entry })) : [];
  state.agentScriptFromAgents = Array.isArray(data?.fromAgents) ? data.fromAgents.map((entry) => ({ ...entry })) : [];
  state.agentScriptOptionsLoaded = true;
}

export function getAgentScriptBuiltIns(state = {}) {
  return Array.isArray(state.agentScriptBuiltIns) ? state.agentScriptBuiltIns : [];
}

export function getAgentScriptFromAgents(state = {}) {
  return Array.isArray(state.agentScriptFromAgents) ? state.agentScriptFromAgents : [];
}

export function agentScriptTemplateSource(isCoordinator, state = {}) {
  let role = isCoordinator === true ? 'coordinator' : 'worker';
  let entry = getAgentScriptBuiltIns(state).find((template) => template?.role === role);
  return typeof entry?.source === 'string' ? entry.source : '';
}

export function syncAgentFormScriptOrigin(state = {}) {
  let text = typeof state.agentFormBehaviorScript === 'string' ? state.agentFormBehaviorScript : '';
  if (text.trim() === '') {
    state.agentFormScriptOrigin = 'none';
    return;
  }
  let coordinatorSource = agentScriptTemplateSource(true, state);
  if (coordinatorSource !== '' && text === coordinatorSource) {
    state.agentFormScriptOrigin = 'default-coordinator';
    return;
  }
  let workerSource = agentScriptTemplateSource(false, state);
  if (workerSource !== '' && text === workerSource) {
    state.agentFormScriptOrigin = 'default-worker';
    return;
  }
  state.agentFormScriptOrigin = 'custom';
}

export function setAgentFormBehaviorScript(value, state = {}) {
  state.agentFormBehaviorScript = typeof value === 'string' ? value : '';
  syncAgentFormScriptOrigin(state);
}

export function toggleAgentFormCoordinator(checked, state = {}) {
  let next = checked === true;
  if (state.agentFormIsCoordinator === next)
    return false;
  state.agentFormIsCoordinator = next;

  // Only an untouched role default swaps with the checkbox; a custom or
  // cleared script is never overwritten.
  let origin = state.agentFormScriptOrigin || '';
  if (next && origin === 'default-worker') {
    let coordinatorSource = agentScriptTemplateSource(true, state);
    if (coordinatorSource !== '') {
      state.agentFormBehaviorScript = coordinatorSource;
      state.agentFormScriptOrigin = 'default-coordinator';
      return true;
    }
  }
  if (!next && origin === 'default-coordinator') {
    let workerSource = agentScriptTemplateSource(false, state);
    if (workerSource !== '') {
      state.agentFormBehaviorScript = workerSource;
      state.agentFormScriptOrigin = 'default-worker';
      return true;
    }
  }
  return false;
}

export function agentFormScriptOptions(state = {}) {
  let options = [];
  for (let entry of getAgentScriptBuiltIns(state)) {
    if (typeof entry?.id === 'string' && typeof entry.source === 'string')
      options.push({ id: entry.id, label: entry.label || entry.id, source: entry.source });
  }
  let editingID = state.agentFormMode === 'edit' ? state.editingAgentID : '';
  for (let entry of getAgentScriptFromAgents(state)) {
    if (typeof entry?.agentID !== 'string' || entry.agentID === editingID)
      continue;
    if (typeof entry.source !== 'string' || entry.source.trim() === '')
      continue;
    options.push({
      id: `agent:${entry.agentID}`,
      label: entry.label || `Copy from Agent: ${entry.name || entry.agentID}`,
      source: entry.source,
    });
  }
  return options;
}

export function agentFormScriptSelection(state = {}) {
  let text = typeof state.agentFormBehaviorScript === 'string' ? state.agentFormBehaviorScript : '';
  if (text.trim() === '')
    return 'custom';
  let match = agentFormScriptOptions(state).find((entry) => entry.source === text);
  return match ? match.id : 'custom';
}

export function selectAgentFormScriptTemplate(optionID, state = {}) {
  let id = typeof optionID === 'string' ? optionID.trim() : '';
  if (id === '' || id === 'custom')
    return false;
  let option = agentFormScriptOptions(state).find((entry) => entry.id === id);
  if (!option)
    return false;
  state.agentFormBehaviorScript = option.source;
  syncAgentFormScriptOrigin(state);
  return true;
}
