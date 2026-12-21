'use strict';

import { PluginInterface } from '../plugins/index.mjs';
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

  agentID(params = {}) {
    let agentID = normalizeOptionalString(this.context.agent?.id || params._agentID);
    if (!agentID)
      throw new Error(`${this.constructor.featureName} requires an agent context`);

    return agentID;
  }
}

export class TodoGetTool extends TodoTool {
  static featureName = 'todo-get';
  static displayName = 'Get todo list';
  static description = 'Read your current Kikx agent todo list and focus.';
  static frameType = 'TodoGetToolFrame';
  static inputSchema = {
    type: 'object',
    properties: {},
    additionalProperties: false,
  };
  static help = 'Use todo-get to inspect your own todo list (including nested child todos), and current focus.';

  async _execute(params = {}) {
    return await this.todoStore().getTodoState(this.agentID(params));
  }
}

export class TodoAddTool extends TodoTool {
  static featureName = 'todo-add';
  static displayName = 'Add todo item';
  static description = 'Add a todo item to your Kikx agent todo list, optionally as a child of another todo item.';
  static frameType = 'TodoAddToolFrame';
  static inputSchema = {
    type: 'object',
    properties: {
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
    return await this.todoStore().addItem(this.agentID(params), params);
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
    let agentID = this.agentID(params);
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
        await this.todoStore().updateItem(agentID, rest);
      return await completeWithScriptGates(this, agentID, {
        id: params.id,
        parentID: params.parentID,
        proof: params.proof ?? params.evidence,
      });
    }
    return await this.todoStore().updateItem(agentID, params);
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
    let agentID = this.agentID(params);
    return await completeWithScriptGates(this, agentID, params);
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
    return await this.todoStore().deleteItem(this.agentID(params), params);
  }
}

export class TodoClearTool extends TodoTool {
  static featureName = 'todo-clear';
  static displayName = 'Clear todo list';
  static description = 'Clear your entire Kikx agent todo list and focus.';
  static frameType = 'TodoClearToolFrame';
  static inputSchema = {
    type: 'object',
    properties: {},
    additionalProperties: false,
  };
  static help = 'Use todo-clear only when the whole list is obsolete or the user asks you to clear it.';

  async _execute(params = {}) {
    return await this.todoStore().clearTodoState(this.agentID(params));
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
    return await this.todoStore().setFocus(this.agentID(params), params);
  }
}

export class TodoFocusClearTool extends TodoTool {
  static featureName = 'todo-focus-clear';
  static displayName = 'Clear todo focus';
  static description = 'Clear your current todo focus without deleting the list.';
  static frameType = 'TodoFocusClearToolFrame';
  static inputSchema = {
    type: 'object',
    properties: {},
    additionalProperties: false,
  };
  static help = 'Use todo-focus-clear when no todo item should be treated as your current focus.';

  async _execute(params = {}) {
    return await this.todoStore().clearFocus(this.agentID(params));
  }
}

function isScriptedContext(context) {
  let agent = context?.agent || null;
  return typeof agent?.behaviorScript === 'string' && agent.behaviorScript.trim() !== '';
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

async function advanceScriptStepIfScripted(tool, agentID) {
  if (!isScriptedContext(tool.context))
    return null;
  let agent = tool.context.agent || null;
  if (!agent?.behaviorScriptIR)
    return null; // legacy text-only script has no compiled phase to step
  let agentManager = tool.context.agentManager
    || tool.context.services?.agentManager
    || resolveContextService(tool.context, 'agentManager');
  if (typeof agentManager?.advanceAgentScriptPC !== 'function')
    return null;
  try {
    let pc = await agentManager.advanceAgentScriptPC(agentID);
    agent.behaviorScriptPC = pc;
    return pc;
  } catch (_error) {
    return null;
  }
}

// Complete with the scripted step-discipline gates (Owner Vision 2026-12-21
// §3.2): the focused TODO item is the step; only it may complete, children
// must be complete first, declared requiredProof must be satisfied by recorded
// proof, and completion advances focus + the script step together.
async function completeWithScriptGates(tool, agentID, params = {}) {
  let store = tool.todoStore();
  let proof = normalizeOptionalString(params.proof ?? params.evidence);
  if (!isScriptedContext(tool.context)) {
    let input = { ...params };
    if (proof !== '')
      input.proof = proof;
    return await store.completeItem(agentID, input);
  }

  let id = normalizeOptionalString(params.id || params.itemID || params.item_id);
  if (!id)
    throw new TypeError('todo-complete requires id');
  let before = await store.getTodoState(agentID);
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

  let saved = await store.completeItem(agentID, {
    ...params,
    id: target.id,
    advanceFocus: true,
    ...(proof !== '' ? { proof } : {}),
  });
  await advanceScriptStepIfScripted(tool, agentID);
  return saved;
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
