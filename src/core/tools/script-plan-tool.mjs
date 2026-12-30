'use strict';

// Owner Vision 2026-12-21 (R1): generate a structured script AS A TODO LIST.
// `script-from-plan` compiles a structured plan tree into a todo tree + a
// behavior script whose phases are bound 1:1 to the todo steps, installs the
// script on the target agent, seeds the todos, and sets focus on the first step.

import { PluginInterface } from '../plugins/index.mjs';
import { builtInToolComponent } from './tool-client-components.mjs';
import { checkAgentMutationAllowedForSession } from '../agents/mutation-authority.mjs';
import { compilePlanToScript } from '../scripts/plan-compiler.mjs';

const PLAN_NODE_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Optional stable step id (auto-assigned when omitted).' },
    title: { type: 'string', description: 'What this step is.' },
    notes: { type: 'string', description: 'Instructions for this step.' },
    owner: { type: 'string', description: 'Optional owner of this step.' },
    cwd: { type: 'string', description: 'Optional working directory for this step.' },
    definitionOfDone: { type: 'string', description: 'What must be true for this step to be complete.' },
    requiredProof: { type: 'string', description: 'Evidence required to complete this step.' },
    children: {
      type: 'array',
      description: 'Sub-steps (arbitrary depth). Children execute before their parent milestone.',
      items: { type: 'object', additionalProperties: true },
    },
  },
  required: [ 'title' ],
  additionalProperties: true,
};

export class ScriptFromPlanTool extends PluginInterface {
  static pluginID = 'internal:scripts';
  static featureName = 'script-from-plan';
  static displayName = 'Generate script from todo plan';
  static description = 'Generate a structured agentic script from a todo plan (one phase per todo step, bound 1:1), seed the todo list, set focus on the first step, and install the script on an agent.';
  static riskLevel = 'none';
  static clientComponent = builtInToolComponent('kikx-agent-tool-use');
  static inputSchema = {
    type: 'object',
    properties: {
      plan: {
        type: 'array',
        description: 'Structured plan tree: steps with title, notes/instructions, definitionOfDone, requiredProof, and children.',
        items: PLAN_NODE_SCHEMA,
      },
      scriptName: {
        type: 'string',
        description: 'Optional script name (becomes SCRIPT plan_<name>).',
      },
      agent: {
        type: 'string',
        description: 'Optional target agent id or exact name. Omit to install on yourself. A coordinator may target a descendant agent (mutation authority).',
      },
      replaceTodos: {
        type: 'boolean',
        description: 'Replace the target agent\'s todo list with the generated one. Defaults to true.',
      },
    },
    required: [ 'plan' ],
    additionalProperties: false,
  };
  static help = 'Use script-from-plan to turn a structured plan into both a todo tree and a behavior script whose phases follow the steps one-to-one (bound to the todo items; children before their parent milestone). Seeds the todo list, sets focus on the first step, and installs the compiled script. A coordinator may target a descendant agent; nobody may target an upstream or unrelated agent.';

  agentManager() {
    let manager = this.context.agentManager || this.context.services?.agentManager || resolveContextService(this.context, 'agentManager');
    if (!manager)
      throw new Error('script-from-plan requires agentManager');
    return manager;
  }

  todoStore() {
    let store = this.context.agentTodoStore || this.context.services?.agentTodoStore || resolveContextService(this.context, 'agentTodoStore');
    if (!store)
      throw new Error('script-from-plan requires agentTodoStore');
    return store;
  }

  sessionID() {
    let sessionID = normalizeOptionalString(
      this.context.session?.id
      || this.context.session?.sessionID
      || this.context.frame?.sessionID,
    );
    if (!sessionID)
      throw new TypeError('script-from-plan requires a session context');
    return sessionID;
  }

  async targetAgentID(params = {}) {
    let selfID = normalizeOptionalString(this.context.agent?.id);
    let reference = normalizeOptionalString(params.agent || params.agentID || params.agent_id);
    let manager = this.agentManager();
    let targetID = selfID;

    if (reference && reference !== selfID) {
      let agent = await manager.resolveAgent?.(reference);
      targetID = normalizeOptionalString(agent?.id);
      if (!targetID)
        throw new TypeError('script-from-plan requires an agent context');
    }
    if (!targetID)
      throw new TypeError('script-from-plan requires an agent context');

    if (selfID && targetID !== selfID) {
      let runtime = this.context.frameRuntime || this.context.services?.frameRuntime || null;
      let result = await checkAgentMutationAllowedForSession({
        actorAgentID: selfID,
        targetAgentID: targetID,
        session: this.context.session || null,
        runtime,
        agentManager: manager,
      });
      if (!result.allowed) {
        let error = new TypeError(`${selfID} may not modify ${targetID} (${result.reason}). Only the agent itself, or a coordinator over descendants, may do that.`);
        error.status = 403;
        throw error;
      }
    }

    return targetID;
  }

  async _execute(params = {}) {
    let targetAgentID = await this.targetAgentID(params);
    let agentManager = this.agentManager();
    if (typeof agentManager.updateAgentScript !== 'function')
      throw new Error('script-from-plan requires agentManager.updateAgentScript()');

    let compiled = compilePlanToScript(params.plan, { name: params.scriptName });
    let updated = await agentManager.updateAgentScript(targetAgentID, compiled.script, {
      ir: compiled.ir,
      origin: 'custom',
    });

    let store = this.todoStore();
    let sessionID = this.sessionID();
    let seeded = false;
    try {
      if (params.replaceTodos !== false)
        await store.clearTodoState(targetAgentID, sessionID);

      for (let entry of compiled.todos) {
        await store.addItem(targetAgentID, sessionID, {
          id: entry.id,
          title: entry.title,
          notes: entry.notes,
          owner: entry.owner,
          cwd: entry.cwd,
          definitionOfDone: entry.definitionOfDone,
          requiredProof: entry.requiredProof,
          ...(entry.parentID ? { parentID: entry.parentID } : {}),
        });
      }
      await store.setFocus(targetAgentID, sessionID, { id: compiled.firstTodoID });
      seeded = true;
    } catch (error) {
      if (error && typeof error === 'object' && !error.status)
        error.status = 400;
      throw error;
    }

    return {
      type: 'ToolResult',
      action: 'script-from-plan',
      content: {
        agentID: targetAgentID,
        scriptName: compiled.scriptName,
        phases: compiled.phases,
        todoCount: compiled.todos.length,
        firstTodoID: compiled.firstTodoID,
        binding: compiled.binding,
        seeded,
        behaviorScriptCompiledAt: updated?.behaviorScriptCompiledAt ?? null,
      },
    };
  }
}

function resolveContextService(context, name) {
  let appContext = context.services?.context || context.context;
  if (appContext?.has?.(name) && typeof appContext.require === 'function')
    return appContext.require(name);

  if (typeof appContext?.require === 'function') {
    try {
      return appContext.require(name);
    } catch (_error) {
      return null;
    }
  }

  return null;
}

function normalizeOptionalString(value) {
  return typeof value === 'string' ? value.trim() : '';
}
