'use strict';

import { randomUUID } from 'node:crypto';

const DEFAULT_ROOT_PATH = '/kikx';
const EMPTY_TITLE_ERROR = 'title must be a non-empty string';

export class AgentTodoStore {
  constructor(options = {}) {
    let db = options.db || options.aeordb;
    let {
      rootPath = DEFAULT_ROOT_PATH,
      clock = () => Date.now(),
      idGenerator = () => randomUUID(),
    } = options;

    if (!db)
      throw new TypeError('AgentTodoStore requires db (or the aeordb alias)');

    this.aeordb = db;
    this.db = db;
    this.rootPath = normalizeRoot(rootPath);
    this.clock = clock;
    this.idGenerator = idGenerator;
  }

  async getTodoState(agentID, sessionID) {
    let normalizedAgentID = normalizeRequiredString(agentID, 'agentID');
    let normalizedSessionID = normalizeRequiredString(sessionID, 'sessionID');
    let state = null;

    try {
      state = await this.aeordb.getFile(this.todoPath(normalizedSessionID, normalizedAgentID));
    } catch (error) {
      if (error.status !== 404)
        throw error;
    }

    return normalizeTodoState(state, {
      agentID: normalizedAgentID,
      sessionID: normalizedSessionID,
      now: this.clock(),
    });
  }

  async addItem(agentID, sessionID, input = {}) {
    let state = await this.getTodoState(agentID, sessionID);
    let now = this.clock();
    let title = normalizeTitle(input.title || input.name);
    let notes = normalizeOptionalString(input.notes || input.description);
    let parentID = normalizeOptionalString(input.parentID || input.parent_id);
    let item = createTodoItem({
      id: input.id || this.idGenerator(),
      title,
      notes,
      now,
      owner: input.owner,
      cwd: input.cwd,
      definitionOfDone: input.definitionOfDone ?? input.definition_of_done,
      requiredProof: input.requiredProof ?? input.required_proof,
      proof: input.proof ?? input.evidence,
    });

    let parentPath = null;
    if (parentID) {
      // Hierarchy: parentID may reference any existing item, at any depth — a
      // child todo can itself have child todos.
      let parentNode = findItem(state.items, parentID);
      if (!parentNode)
        throw notFound(`Todo item not found: ${parentID}`);

      parentNode.item.children.push(item);
      parentNode.item.updatedAt = now;
      for (let ancestor of parentNode.ancestors)
        ancestor.updatedAt = now;
      parentPath = [ ...pathOfNode(parentNode), item.id ];
    } else {
      state.items.push(item);
    }

    if (input.focus === true)
      state.focus = createFocusFromPath(parentPath || [ item.id ], item.title, now);

    return await this.saveTodoState({
      ...state,
      updatedAt: now,
    });
  }

  async updateItem(agentID, sessionID, input = {}) {
    let id = normalizeRequiredString(input.id || input.itemID || input.item_id, 'id');
    let state = await this.getTodoState(agentID, sessionID);
    let target = findItem(state.items, id, normalizeOptionalString(input.parentID || input.parent_id));
    if (!target)
      throw notFound(`Todo item not found: ${id}`);

    let now = this.clock();
    let hasTitle = Object.hasOwn(input, 'title') || Object.hasOwn(input, 'name');
    let hasNotes = Object.hasOwn(input, 'notes') || Object.hasOwn(input, 'description');
    let status = normalizeOptionalStatus(input.status ?? input.state);

    if (hasTitle)
      target.item.title = normalizeTitle(input.title || input.name);

    if (hasNotes)
      target.item.notes = normalizeOptionalString(input.notes ?? input.description);

    // Structured todo fields (Owner Vision 2026-12-21 §3.2): owner, cwd,
    // definition of done, required proof, and recorded proof evidence.
    if (Object.hasOwn(input, 'owner'))
      target.item.owner = normalizeOptionalString(input.owner);
    if (Object.hasOwn(input, 'cwd'))
      target.item.cwd = normalizeOptionalString(input.cwd);
    if (Object.hasOwn(input, 'definitionOfDone') || Object.hasOwn(input, 'definition_of_done'))
      target.item.definitionOfDone = normalizeOptionalString(input.definitionOfDone ?? input.definition_of_done);
    if (Object.hasOwn(input, 'requiredProof') || Object.hasOwn(input, 'required_proof'))
      target.item.requiredProof = normalizeOptionalString(input.requiredProof ?? input.required_proof);
    if (Object.hasOwn(input, 'proof') || Object.hasOwn(input, 'evidence'))
      target.item.proof = normalizeOptionalString(input.proof ?? input.evidence);

    if (status)
      applyStatus(target.item, status, now);

    if (input.completed === true || input.complete === true)
      applyStatus(target.item, 'complete', now);
    else if (input.completed === false || input.complete === false)
      applyStatus(target.item, 'pending', now);

    target.item.updatedAt = now;
    if (target.parent) {
      target.parent.updatedAt = now;
      for (let ancestor of target.ancestors)
        ancestor.updatedAt = now;
    }

    if (state.focus && focusMatches(state.focus, target))
      state.focus.name = target.item.title;

    // Scripted step auto-advance (Owner Vision 2026-12-21 §3.2): completing the
    // focused todo advances focus depth-first to the next open item, else clears
    // focus when nothing remains.
    if (input.advanceFocus === true
      && target.item.status === 'complete'
      && state.focus
      && state.focus.targetID === target.item.id) {
      let next = nextOpenFocusAfter(state.items, target.item.id);
      state.focus = next ? createFocusFromPath(next.path, next.title, now) : null;
    }

    return await this.saveTodoState({
      ...state,
      updatedAt: now,
    });
  }

  async completeItem(agentID, sessionID, input = {}) {
    return await this.updateItem(agentID, sessionID, {
      ...input,
      status: 'complete',
    });
  }

  async deleteItem(agentID, sessionID, input = {}) {
    let id = normalizeRequiredString(input.id || input.itemID || input.item_id, 'id');
    let state = await this.getTodoState(agentID, sessionID);
    let parentID = normalizeOptionalString(input.parentID || input.parent_id);
    let now = this.clock();

    // One recursive lookup for every depth (parentID only narrows the search).
    let node = findItem(state.items, id, parentID);
    if (!node)
      throw notFound(`Todo item not found: ${id}`);

    let removed = node.parent ? removeByID(node.parent.children, id) : removeByID(state.items, id);
    if (!removed)
      throw notFound(`Todo item not found: ${id}`);

    if (node.parent)
      node.parent.updatedAt = now;
    for (let ancestor of node.ancestors)
      ancestor.updatedAt = now;

    let focus = state.focus;
    let focusPath = Array.isArray(focus?.path) ? focus.path : null;
    if (focus && (
      focus.itemID === id
      || focus.childID === id
      || focus.targetID === id
      || (focusPath && focusPath.includes(id))
    ))
      state.focus = null;

    let saved = await this.saveTodoState({
      ...state,
      updatedAt: now,
    });
    // The removed item rides along on the RETURNED object only: saveTodoState
    // normalizes and strips unknown keys before persisting, so `deleted` is
    // never written to disk. It lets the tool result name the deleted todo.
    return { ...saved, deleted: removed };
  }

  async clearTodoState(agentID, sessionID) {
    let state = await this.getTodoState(agentID, sessionID);
    let now = this.clock();
    return await this.saveTodoState({
      ...state,
      items: [],
      focus: null,
      updatedAt: now,
    });
  }

  async setFocus(agentID, sessionID, input = {}) {
    let id = normalizeRequiredString(input.id || input.itemID || input.item_id, 'id');
    let state = await this.getTodoState(agentID, sessionID);
    let target = findItem(state.items, id, normalizeOptionalString(input.parentID || input.parent_id));
    if (!target)
      throw notFound(`Todo item not found: ${id}`);

    let now = this.clock();
    state.focus = createFocusFromPath(pathOfNode(target), target.item.title, now);

    return await this.saveTodoState({
      ...state,
      updatedAt: now,
    });
  }

  async clearFocus(agentID, sessionID) {
    let state = await this.getTodoState(agentID, sessionID);
    let now = this.clock();
    return await this.saveTodoState({
      ...state,
      focus: null,
      updatedAt: now,
    });
  }

  async saveTodoState(state) {
    let normalized = normalizeTodoState(state, {
      agentID: state.agentID,
      sessionID: state.sessionID,
      now: this.clock(),
    });
    await this.aeordb.putFile(this.todoPath(normalized.sessionID, normalized.agentID), normalized);
    return cloneJSON(normalized);
  }

  todoPath(sessionID, agentID) {
    return `${this.rootPath}/sessions/${encodeURIComponent(normalizeRequiredString(sessionID, 'sessionID'))}/values/agents/${encodeURIComponent(normalizeRequiredString(agentID, 'agentID'))}/todo.json`;
  }
}

function createTodoItem({ id, title, notes = '', now, owner = '', cwd = '', definitionOfDone = '', requiredProof = '', proof = '' }) {
  return {
    id: normalizeRequiredString(id, 'id'),
    title: normalizeTitle(title),
    notes: normalizeOptionalString(notes),
    owner: normalizeOptionalString(owner),
    cwd: normalizeOptionalString(cwd),
    definitionOfDone: normalizeOptionalString(definitionOfDone),
    requiredProof: normalizeOptionalString(requiredProof),
    proof: normalizeOptionalString(proof),
    status: 'pending',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    children: [],
  };
}

function normalizeTodoState(value, options = {}) {
  let now = options.now || Date.now();
  let agentID = normalizeRequiredString(value?.agentID || options.agentID, 'agentID');
  let sessionID = normalizeRequiredString(value?.sessionID || options.sessionID, 'sessionID');
  let state = isPlainObject(value) ? value : {};
  let items = Array.isArray(state.items)
    ? state.items.map((item) => normalizeTodoItem(item, now)).filter(Boolean)
    : [];

  return {
    agentID,
    sessionID,
    items,
    focus: normalizeFocus(state.focus, items),
    createdAt: state.createdAt || now,
    updatedAt: state.updatedAt || state.createdAt || now,
  };
}

function normalizeTodoItem(item, now) {
  if (!isPlainObject(item) || typeof item.id !== 'string' || item.id.trim() === '')
    return null;

  let title = typeof item.title === 'string' && item.title.trim() !== ''
    ? item.title.trim()
    : item.id.trim();

  return {
    id: item.id.trim(),
    title,
    notes: normalizeOptionalString(item.notes),
    owner: normalizeOptionalString(item.owner),
    cwd: normalizeOptionalString(item.cwd),
    definitionOfDone: normalizeOptionalString(item.definitionOfDone ?? item.definition_of_done),
    requiredProof: normalizeOptionalString(item.requiredProof ?? item.required_proof),
    proof: normalizeOptionalString(item.proof),
    status: item.status === 'complete' ? 'complete' : 'pending',
    createdAt: item.createdAt || now,
    updatedAt: item.updatedAt || item.createdAt || now,
    completedAt: item.status === 'complete' ? (item.completedAt || item.updatedAt || now) : null,
    children: Array.isArray(item.children)
      ? item.children.map((child) => normalizeTodoItem(child, now)).filter(Boolean)
      : [],
  };
}

function normalizeFocus(focus, items) {
  if (!isPlainObject(focus))
    return null;

  let path = resolveFocusPath(focus, items);
  if (!path)
    return null;

  let target = resolvePath(items, path);
  if (!target)
    return null;

  return createFocusFromPath(path, target.title, focus.setAt || null);
}

// The focus path is [top-level id, …child ids, target id]. New focus objects
// carry the path directly; older stored focus ({itemID, childID}) is resolved to
// a path via the current tree. Returns null when the target no longer exists.
function resolveFocusPath(focus, items) {
  let rawPath = Array.isArray(focus.path)
    ? focus.path.filter((id) => typeof id === 'string' && id.trim() !== '')
    : [];
  if (rawPath.length > 0 && resolvePath(items, rawPath))
    return rawPath;

  let itemID = normalizeOptionalString(focus.itemID || focus.item_id);
  let childID = normalizeOptionalString(focus.childID || focus.child_id);
  let targetID = normalizeOptionalString(focus.targetID || focus.target_id);

  let node = null;
  if (targetID)
    node = findItem(items, targetID);
  if (!node && childID)
    node = findItem(items, childID, itemID) || findItem(items, childID);
  if (!node && itemID)
    node = findItem(items, itemID);

  return node ? pathOfNode(node) : null;
}

function resolvePath(items, path) {
  let current = items;
  let target = null;
  for (let id of path) {
    let found = (Array.isArray(current) ? current : []).find((item) => item && item.id === id) || null;
    if (!found)
      return null;
    target = found;
    current = found.children;
  }
  return target;
}

function createFocusFromPath(path, name, setAt) {
  let normalizedPath = (Array.isArray(path) ? path : [])
    .filter((id) => typeof id === 'string' && id.trim() !== '');
  if (normalizedPath.length === 0)
    return null;

  return {
    itemID: normalizedPath[0],
    childID: normalizedPath[1] || null,
    targetID: normalizedPath[normalizedPath.length - 1],
    path: normalizedPath,
    name,
    setAt,
  };
}

function pathOfNode(node) {
  return [ ...node.ancestors.map((ancestor) => ancestor.id), node.item.id ];
}

// The next open item in depth-first order after `completedID`: first open
// child, else next open sibling, else next open ancestor sibling; null when the
// list is exhausted. Used to advance focus step by step.
function nextOpenFocusAfter(items, completedID) {
  // Post-order (children before their parent): a parent item is the milestone
  // that completes AFTER its child steps, so completing the last child advances
  // to the parent, then to the next sibling branch.
  let ordered = [];
  let walk = (list, ancestors) => {
    for (let item of Array.isArray(list) ? list : []) {
      if (!item)
        continue;
      let path = [ ...ancestors, item.id ];
      walk(item.children, path);
      ordered.push({ id: item.id, path, title: item.title, status: item.status });
    }
  };
  walk(items, []);

  let index = ordered.findIndex((entry) => entry.id === completedID);
  if (index < 0)
    return null;

  for (let cursor = index + 1; cursor < ordered.length; cursor += 1) {
    if (ordered[cursor].status !== 'complete')
      return ordered[cursor];
  }

  return null;
}

// Recursive lookup: returns the item plus its parent and ancestor chain, so
// every operation works at any nesting depth.
function findNode(items, id, ancestors = []) {
  let list = Array.isArray(items) ? items : [];
  for (let item of list) {
    if (!item)
      continue;
    if (item.id === id)
      return { item, parent: ancestors[ancestors.length - 1] || null, ancestors };

    let found = findNode(item.children, id, [ ...ancestors, item ]);
    if (found)
      return found;
  }
  return null;
}

function findItem(items, id, parentID = '') {
  let normalizedID = normalizeOptionalString(id);
  let normalizedParentID = normalizeOptionalString(parentID);
  if (!normalizedID)
    return null;

  let node = findNode(items, normalizedID);
  if (!node)
    return null;
  if (!normalizedParentID)
    return node;

  let parentNode = findNode(items, normalizedParentID);
  if (!parentNode)
    return null;

  let parentPath = pathOfNode(parentNode);
  let nodePath = pathOfNode(node);
  if (nodePath.length <= parentPath.length)
    return null;
  let underParent = parentPath.every((ancestorID, index) => nodePath[index] === ancestorID);
  return underParent ? node : null;
}

function removeByID(items, id) {
  let index = items.findIndex((item) => item.id === id);
  if (index < 0)
    return null;

  return items.splice(index, 1)[0] || null;
}

function applyStatus(item, status, now) {
  item.status = status;
  item.completedAt = status === 'complete' ? (item.completedAt || now) : null;
}

function focusMatches(focus, target) {
  if (!focus || !target)
    return false;

  let targetPath = pathOfNode(target);
  if (Array.isArray(focus.path) && focus.path.length === targetPath.length)
    return focus.path.every((id, index) => id === targetPath[index]);

  let focusID = normalizeOptionalString(focus.targetID) || normalizeOptionalString(focus.childID) || normalizeOptionalString(focus.itemID);
  return !!focusID && focusID === target.item.id;
}

function normalizeTitle(value) {
  let title = normalizeRequiredString(value, 'title');
  if (!title)
    throw new TypeError(EMPTY_TITLE_ERROR);

  return title;
}

function normalizeRequiredString(value, fieldName) {
  if (typeof value !== 'string' || value.trim() === '')
    throw new TypeError(`${fieldName} must be a non-empty string`);

  return value.trim();
}

function normalizeOptionalString(value) {
  if (value == null)
    return '';

  if (typeof value !== 'string')
    return String(value).trim();

  return value.trim();
}

function normalizeOptionalStatus(value) {
  if (value == null || value === '')
    return '';

  let status = String(value).trim().toLowerCase();
  if ([ 'done', 'completed', 'complete' ].includes(status))
    return 'complete';

  if ([ 'todo', 'open', 'pending', 'incomplete' ].includes(status))
    return 'pending';

  throw new TypeError('status must be pending or complete');
}

function normalizeRoot(rootPath) {
  if (!rootPath || typeof rootPath !== 'string')
    throw new TypeError('rootPath must be a non-empty string');

  return `/${rootPath.replace(/^\/+|\/+$/g, '')}`;
}

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function cloneJSON(value) {
  return JSON.parse(JSON.stringify(value));
}

function notFound(message) {
  let error = new Error(message);
  error.status = 404;
  return error;
}
