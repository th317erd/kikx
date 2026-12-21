'use strict';

// Owner Vision 2026-12-21 (§3.1.1): Agentic Script Select Box above a
// Textarea. The Select Box ONLY copies the chosen template source into the
// Textarea — nothing more; the Textarea is the source of truth. Options are the
// built-ins injected from code (Coordinator, Worker) plus snapshot
// copy-from-agent entries.

import { elements } from '../lib/aeor-ui.mjs';
import {
  agentFormScriptOptions,
  agentFormScriptSelection,
} from '../state/agent-script-form-state.mjs';

const { label, option, textarea } = elements;
const aeorSelect = elements['aeor-select'];

export function buildAgentScriptSection(app) {
  let options = agentFormScriptOptions(app._state);
  let selected = agentFormScriptSelection(app._state);
  let script = typeof app._state.agentFormBehaviorScript === 'string'
    ? app._state.agentFormBehaviorScript
    : '';

  return [
    label('Agentic Script'),
    aeorSelect
      .class('kikx-agent-form__script-template')
      .name('agentScriptTemplate')
      .value(selected)
      .onChange((event) => app._selectAgentScriptTemplate(event.target.value))(
        option.value('custom').selected(selected === 'custom')('Custom (edited)'),
        options.map((entry) => option
          .value(entry.id)
          .selected(entry.id === selected)(entry.label)),
      ),
    textarea
      .class('kikx-agent-form__script')
      .name('behaviorScript')
      .rows(10)
      .spellcheck('false')
      .onInput((event) => app._setAgentFormBehaviorScript(event.target.value))(script),
  ];
}
