'use strict';

import { PluginInterface } from '../plugins/index.mjs';
import { checkAgentMutationAllowedForSession } from '../agents/mutation-authority.mjs';
import { notifyCoordinatorOfTodoComplete } from '../agents/todo-complete-notification.mjs';
import { phaseHasStructuredBranch } from '../scripts/script-predicates.mjs';
import { builtInToolComponent } from './tool-client-components.mjs';

class TodoTool extends PluginInterface {
  static pluginID = 'internal:todos';
  static clientComponent = builtInToolComponent('kikx-todo-tool-use');
  static riskLevel = 'none';

  todoStore() {
    let store = this.context.agentTodoStore || this.context.services?.agentTodoStore || resolveContextService(this.context, 'agentTodoStore');
    if (!store)
      throw new Error(`${this.constructor.featureName} requires agentTodoStore`);

    return store;
  }

  agentManager() {
    let manager = this.context.agentManager || this.context.services?.agentManager || resolveContextService(this.context, 'agentManager');
    return manager || null;
  }

  sessionID() {
    let sessionID = normalizeOptionalString(
      this.context.session?.id
      || this.context.session?.sessionID
      || this.context.frame?.sessionID,
    );
    if (!sessionID)
      throw new Error(`${this.constructor.featureName} requires a session context`);
    return sessionID;
  }

  // Owner Vision 2026-12-21 (§3.3): todo tools stay self-first, and gain an
  // optional target-agent parameter guarded by the SAME mutation authority as
  // script-set/next-step (self, or a coordinator over descendants). A
  // coordinator can read and manage subordinate todo lists.
  async agentID(params = {}) {
    let selfID = normalizeOptionalString(this.context.agent?.id) || normalizeOptionalString(params._agentID);
    let reference = normalizeOptionalString(params.agent || params.agentID || params.agent_id);
    let targetID = selfID;
    let agentManager = this.agentManager();

    if (reference && reference !== selfID) {
      if (!agentManager?.resolveAgent)
        throw new Error(`${this.constructor.featureName} requires agentManager to target another agent`);
      let agent = await agentManager.resolveAgent(reference);
      targetID = normalizeOptionalString(agent?.id);
      if (!targetID)
        throw new TypeError(`${this.constructor.featureName} requires an agent context`);
    }

    if (!targetID)
      throw new Error(`${this.constructor.featureName} requires an agent context`);

    if (selfID && targetID !== selfID) {
      let runtime = this.context.frameRuntime || this.context.services?.frameRuntime || null;
      let result = await checkAgentMutationAllowedForSession({
        actorAgentID: selfID,
        targetAgentID: targetID,
        session: this.context.session || null,
        runtime,
        agentManager,
      });
      if (!result.allowed) {
        let error = new TypeError(`${selfID} may not modify ${targetID} (${result.reason}). Only the agent itself, or a coordinator over descendants, may do that.`);
        error.status = 403;
        throw error;
      }
    }

    return targetID;
  }

  // The end-turn gate reads context.todoState (a turn-start snapshot). Keep it
  // current whenever this tool mutates or reads the agent's own list so an agent
  // that plans/completes todos during the turn can exit task-complete honestly
  // instead of being told total=0/open=N from the stale snapshot.
  rememberTodoState(agentID, state) {
    if (this.context?.agent?.id && this.context.agent.id === agentID) {
      // ToolExecutionService executes against a shallow copy of the loop
      // context, so replacing the property there would not reach the end-turn
      // gate. Update the shared todoState object in place instead.
      let current = this.context.todoState;
      if (current && typeof current === 'object' && !Array.isArray(current)) {
        for (let key of Object.keys(current))
          delete current[key];
        Object.assign(current, state);
      } else {
        this.context.todoState = { ...state };
      }
    }
    return state;
  }
}

const TARGET_AGENT_SCHEMA = {
  type: 'string',
  description: 'Optional target agent id or exact name for this todo operation in the current session. Omit to act on your own list. A coordinator may target a descendant agent (mutation authority); any other target is refused.',
};

const STRUCTURED_FIELDS_HELP = 'Structured step fields: owner, cwd, definitionOfDone, requiredProof, proof.';

export class TodoGetTool extends TodoTool {
  static featureName = 'todo-get';
  static displayName = 'Get todo list';
  static description = 'Read your current Kikx agent todo list and focus for this session.';
  static frameType = 'TodoGetToolFrame';
  static inputSchema = {
    type: 'object',
    properties: {
      agent: TARGET_AGENT_SCHEMA,
    },
    additionalProperties: false,
  };
  static help = 'Use todo-get to inspect your todo list for the current session (including nested child todos), and current focus. Lists are scoped per session, not shared across sessions. A coordinator may pass agent (id or exact name) to inspect a descendant agent\'s list in this session.';

  async _execute(params = {}) {
    let agentID = await this.agentID(params);
    return this.rememberTodoState(agentID, await this.todoStore().getTodoState(agentID, this.sessionID()));
  }
}

export class TodoAddTool extends TodoTool {
  static featureName = 'todo-add';
  static displayName = 'Add todo item';
  static description = 'Add a todo item to your Kikx agent todo list for this session, optionally as a child of another todo item.';
  static frameType = 'TodoAddToolFrame';
  static inputSchema = {
    type: 'object',
    properties: {
      agent: TARGET_AGENT_SCHEMA,
      title: {
        type: 'string',
        description: 'Todo item title.',
      },
      notes: {
        type: 'string',
        description: 'Optional notes or acceptance details.',
      },
      parentID: {
        type: 'string',
        description: 'Optional parent todo item ID. When set, the new item is added as a child of that item; children may themselves have children (any depth).',
      },
      owner: {
        type: 'string',
        description: 'Optional owner of this step (the agent or role responsible for it).',
      },
      cwd: {
        type: 'string',
        description: 'Optional working directory for this step.',
      },
      definitionOfDone: {
        type: 'string',
        description: 'Optional definition of done: what must be true for this item to be complete.',
      },
      requiredProof: {
        type: 'string',
        description: 'Optional required proof: the evidence that must be recorded (proof) when this item is completed.',
      },
      focus: {
        type: 'boolean',
        description: 'When true, also set focus to the new item.',
      },
    },
    required: [ 'title' ],
    additionalProperties: false,
  };
  static help = 'Use todo-add to create a top-level todo or a child todo with parentID (nesting supported at any depth). Structured fields: owner, cwd, definitionOfDone, requiredProof. Set focus true when this is the next thing you should work on.';

  async _execute(params = {}) {
    let agentID = await this.agentID(params);
    return this.rememberTodoState(agentID, await this.todoStore().addItem(agentID, this.sessionID(), params));
  }
}

export class TodoUpdateTool extends TodoTool {
  static featureName = 'todo-update';
  static displayName = 'Update todo item';
  static description = 'Update a todo item title, notes, or status.';
  static frameType = 'TodoUpdateToolFrame';
  static inputSchema = {
    type: 'object',
    properties: {
      agent: TARGET_AGENT_SCHEMA,
      id: {
        type: 'string',
        description: 'Todo item or sub-item ID.',
      },
      parentID: {
        type: 'string',
        description: 'Optional parent ID for a sub-item.',
      },
      title: {
        type: 'string',
        description: 'New title.',
      },
      notes: {
        type: 'string',
        description: 'New notes.',
      },
      owner: {
        type: 'string',
        description: 'New owner for this step.',
      },
      cwd: {
        type: 'string',
        description: 'New working directory for this step.',
      },
      definitionOfDone: {
        type: 'string',
        description: 'New definition of done for this step.',
      },
      requiredProof: {
        type: 'string',
        description: 'New required proof for this step.',
      },
      proof: {
        type: 'string',
        description: 'Recorded proof evidence (for completion).',
      },
      status: {
        type: 'string',
        enum: [ 'pending', 'complete' ],
        description: 'New completion status.',
      },
      completed: {
        type: 'boolean',
        description: 'Shortcut to mark complete when true or pending when false.',
      },
    },
    required: [ 'id' ],
    additionalProperties: false,
  };
  static help = 'Use todo-update to rename, rewrite notes, set structured fields (owner, cwd, definitionOfDone, requiredProof, proof), or change status for an existing todo item (any depth).';

  async _execute(params = {}) {
    let agentID = await this.agentID(params);
    let sessionID = this.sessionID();
    let completing = params.status === 'complete'
      || params.status === 'completed'
      || params.completed === true
      || params.complete === true;
    if (completing && isScriptedContext(this.context)) {
      // Scripted agents must pass the same step gates as todo-complete even when
      // they complete through todo-update. Apply any non-status field edits first.
      let rest = { ...params };
      for (let key of [ 'status', 'state', 'completed', 'complete' ])
        delete rest[key];
      let hasEdits = Object.keys(rest).some((key) => ![
        'id', 'itemID', 'item_id', 'parentID', 'parent_id', 'proof', 'evidence',
      ].includes(key));
      if (hasEdits)
        await this.todoStore().updateItem(agentID, sessionID, rest);
      return await completeWithScriptGates(this, agentID, sessionID, {
        id: params.id,
        parentID: params.parentID,
        proof: params.proof ?? params.evidence,
      });
    }
    return this.rememberTodoState(agentID, await this.todoStore().updateItem(agentID, sessionID, params));
  }
}

export class TodoCompleteTool extends TodoTool {
  static featureName = 'todo-complete';
  static displayName = 'Complete todo item';
  static description = 'Mark a todo item or sub-item complete.';
  static frameType = 'TodoCompleteToolFrame';
  static inputSchema = {
    type: 'object',
    properties: {
      agent: TARGET_AGENT_SCHEMA,
      id: {
        type: 'string',
        description: 'Todo item or sub-item ID.',
      },
      parentID: {
        type: 'string',
        description: 'Optional parent ID for a sub-item.',
      },
      proof: {
        type: 'string',
        description: 'Recorded proof evidence for this item. REQUIRED when the item declares requiredProof (a scripted agent must record evidence here before the item can be completed).',
      },
    },
    required: [ 'id' ],
    additionalProperties: false,
  };
  static help = 'Use todo-complete when you have finished a todo item (any depth). For a scripted agent only the focused TODO item can be completed, its children must already be complete, and it must carry proof when requiredProof is set; completing it advances focus (and the script step) to the next open item.';

  async _execute(params = {}) {
    let agentID = await this.agentID(params);
    return await completeWithScriptGates(this, agentID, this.sessionID(), params);
  }
}

export class TodoDeleteTool extends TodoTool {
  static featureName = 'todo-delete';
  static displayName = 'Delete todo item';
  static description = 'Delete a todo item or sub-item from your Kikx agent todo list.';
  static frameType = 'TodoDeleteToolFrame';
  static inputSchema = {
    type: 'object',
    properties: {
      agent: TARGET_AGENT_SCHEMA,
      id: {
        type: 'string',
        description: 'Todo item or sub-item ID.',
      },
      parentID: {
        type: 'string',
        description: 'Optional parent ID for a sub-item.',
      },
    },
    required: [ 'id' ],
    additionalProperties: false,
  };
  static help = 'Use todo-delete to remove an item that is obsolete or no longer relevant.';

  async _execute(params = {}) {
    let agentID = await this.agentID(params);
    return this.rememberTodoState(agentID, await this.todoStore().deleteItem(agentID, this.sessionID(), params));
  }
}

export class TodoClearTool extends TodoTool {
  static featureName = 'todo-clear';
  static displayName = 'Clear todo list';
  static description = 'Clear your entire Kikx agent todo list and focus.';
  static frameType = 'TodoClearToolFrame';
  static inputSchema = {
    type: 'object',
    properties: {
      agent: TARGET_AGENT_SCHEMA,
    },
    additionalProperties: false,
  };
  static help = 'Use todo-clear only when the whole list is obsolete or the user asks you to clear it.';

  async _execute(params = {}) {
    let agentID = await this.agentID(params);
    return this.rememberTodoState(agentID, await this.todoStore().clearTodoState(agentID, this.sessionID()));
  }
}

export class TodoFocusSetTool extends TodoTool {
  static featureName = 'todo-focus-set';
  static displayName = 'Set todo focus';
  static description = 'Set your current focus to a specific todo item or sub-item.';
  static frameType = 'TodoFocusSetToolFrame';
  static inputSchema = {
    type: 'object',
    properties: {
      agent: TARGET_AGENT_SCHEMA,
      id: {
        type: 'string',
        description: 'Todo item or sub-item ID to focus.',
      },
      parentID: {
        type: 'string',
        description: 'Optional parent ID for a sub-item.',
      },
    },
    required: [ 'id' ],
    additionalProperties: false,
  };
  static help = 'Use todo-focus-set to deliberately choose the current todo item you are working on.';

  async _execute(params = {}) {
    let agentID = await this.agentID(params);
    return this.rememberTodoState(agentID, await this.todoStore().setFocus(agentID, this.sessionID(), params));
  }
}

export class TodoFocusClearTool extends TodoTool {
  static featureName = 'todo-focus-clear';
  static displayName = 'Clear todo focus';
  static description = 'Clear your current todo focus without deleting the list.';
  static frameType = 'TodoFocusClearToolFrame';
  static inputSchema = {
    type: 'object',
    properties: {
      agent: TARGET_AGENT_SCHEMA,
    },
    additionalProperties: false,
  };
  static help = 'Use todo-focus-clear when no todo item should be treated as your current focus.';

  async _execute(params = {}) {
    let agentID = await this.agentID(params);
    return this.rememberTodoState(agentID, await this.todoStore().clearFocus(agentID, this.sessionID()));
  }
}

function isScriptedContext(context) {
  let agent = context?.agent || null;
  return typeof agent?.behaviorScript === 'string' && agent.behaviorScript.trim() !== '';
}

// The scripted step rules apply to the agent whose todo list is being changed
// (self or a coordinator-managed descendant), not to the caller's own script.
async function scriptedAgentRecord(tool, agentID) {
  let contextAgent = tool.context.agent || null;
  if (contextAgent?.id === agentID)
    return isScriptedContext(tool.context) ? contextAgent : null;
  let manager = tool.agentManager();
  if (typeof manager?.getAgent === 'function') {
    try {
      let record = await manager.getAgent(agentID);
      if (typeof record?.behaviorScript === 'string' && record.behaviorScript.trim() !== '')
        return record;
    } catch (_error) {
      // fall through
    }
  }
  return null;
}

function findTodoItem(items, id) {
  for (let item of Array.isArray(items) ? items : []) {
    if (!item)
      continue;
    if (item.id === id)
      return item;
    let nested = findTodoItem(item.children, id);
    if (nested)
      return nested;
  }
  return null;
}

function hasOpenChildren(item) {
  return Array.isArray(item?.children)
    && item.children.some((child) => child && child.status !== 'complete');
}

async function advanceScriptStepIfScripted(tool, agentID, scriptedRecord = null, options = {}) {
  let record = scriptedRecord || await scriptedAgentRecord(tool, agentID);
  if (!record)
    return null;
  if (!record.behaviorScriptIR)
    return null; // legacy text-only script has no compiled phase to step
  let phaseID = record.behaviorScriptPC?.phase;
  let phase = Array.isArray(record.behaviorScriptIR.phases)
    ? record.behaviorScriptIR.phases.find((entry) => entry?.id === phaseID) || null
    : null;
  // Only machine-evaluable branch phases auto-advance on todo completion. A
  // prose-only coordinator/worker script would otherwise walk document order
  // on every completion and desynchronize the cursor from the model's work.
  if (!phaseHasStructuredBranch(phase))
    return null;
  let agentManager = tool.agentManager();
  if (typeof agentManager?.advanceAgentScriptPC !== 'function')
    return null;
  try {
    let pc = await agentManager.advanceAgentScriptPC(agentID, options);
    if (tool.context.agent && tool.context.agent.id === agentID)
      tool.context.agent.behaviorScriptPC = pc;
    return pc;
  } catch (_error) {
    return null;
  }
}

// Complete with the scripted step-discipline gates (Owner Vision 2026-12-21
// §3.2): the focused TODO item is the step; only it may complete, children
// must be complete first, declared requiredProof must be satisfied by recorded
// proof, and completion advances focus + the script step together.
async function completeWithScriptGates(tool, agentID, sessionID, params = {}) {
  let store = tool.todoStore();
  let proof = normalizeOptionalString(params.proof ?? params.evidence);
  let scriptedRecord = await scriptedAgentRecord(tool, agentID);
  if (!scriptedRecord) {
    let input = { ...params };
    if (proof !== '')
      input.proof = proof;
    let saved = await store.completeItem(agentID, sessionID, input);
    let completedID = normalizeOptionalString(params.id || params.itemID || params.item_id);
    if (completedID !== '')
      await notifyTodoCompletion(tool, agentID, saved, completedID);
    return tool.rememberTodoState?.(agentID, saved) || saved;
  }

  let id = normalizeOptionalString(params.id || params.itemID || params.item_id);
  if (!id)
    throw new TypeError('todo-complete requires id');
  let before = await store.getTodoState(agentID, sessionID);
  let target = findTodoItem(before.items, id);
  if (!target) {
    let error = new Error(`Todo item not found: ${id}`);
    error.status = 404;
    throw error;
  }

  let focus = before.focus;
  if (!focus || !focus.targetID) {
    throw new TypeError(
      `No TODO item is focused. Set focus with todo-focus-set (for example id "${target.id}") before completing work — a scripted agent works one focused TODO item at a time.`,
    );
  }
  if (focus.targetID !== target.id) {
    throw new TypeError(
      `You can only complete the focused TODO item. Current focus is "${focus.name || focus.targetID}" (${focus.targetID}); `
      + `set focus to "${target.title}" (todo-focus-set) first if that is the step you are on.`,
    );
  }
  if (hasOpenChildren(target)) {
    throw new TypeError(
      `Todo item "${target.title}" has open child items. Complete its children first, then complete this item.`,
    );
  }
  if (target.requiredProof && proof === '') {
    throw new TypeError(
      `todo-complete requires recorded proof for this item: ${target.requiredProof}. `
      + 'Pass proof with the evidence you verified.',
    );
  }

  let saved = await store.completeItem(agentID, sessionID, {
    ...params,
    id: target.id,
    advanceFocus: true,
    ...(proof !== '' ? { proof } : {}),
  });
  await advanceScriptStepIfScripted(tool, agentID, scriptedRecord, {
    todoState: saved,
    completedItemID: target.id,
  });
  await notifyTodoCompletion(tool, agentID, saved, target.id);
  return tool.rememberTodoState?.(agentID, saved) || saved;
}

async function notifyTodoCompletion(tool, targetAgentID, savedState, itemID) {
  // Owner Vision 2026-12-21 (§3.3): a subordinate's completed todo notifies the
  // nearest coordinator automatically so it can verify and push back. Best
  // effort — a failed notice never fails the tool call.
  try {
    let item = findTodoItem(savedState?.items, itemID);
    if (!item)
      return;
    let agent = tool.context.agent || null;
    let session = tool.context.session || null;
    let runtime = tool.context.frameRuntime || tool.context.services?.frameRuntime || null;
    if (!runtime || !session?.id)
      return;
    await notifyCoordinatorOfTodoComplete({
      context: tool.context,
      agentID: normalizeOptionalString(agent?.id) || targetAgentID,
      session,
      runtime,
      agentManager: tool.agentManager(),
      item,
    });
  } catch (_error) {
    // Notification is advisory.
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
  if (value == null)
    return '';

  return String(value).trim();
}
