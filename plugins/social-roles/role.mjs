'use strict';

// Generic social role model. A role is a stored record, not a boolean on an
// agent: it owns the prompt block injected into briefs, the authority names the
// agent may exercise, an optional default behavior script, and optional rank
// used when selecting an agent for a role.
//
// Built-in roles are intentionally prompt-empty. Core still emits the legacy
// coordinator/worker preambles until the core reads roles everywhere; keeping
// these blocks empty means loading this plugin does not duplicate or alter the
// existing brief until a caller binds a custom role with a briefBlock.

export const DEFAULT_ROLE_ID = 'drone';
export const COORDINATOR_ROLE_ID = 'coordinator';
export const COMPACTION_ROLE_ID = 'compaction';
export const OCR_ROLE_ID = 'ocr';
export const DRONE_ROLE_ID = 'drone';

export const BUILTIN_ROLE_IDS = Object.freeze([
  COORDINATOR_ROLE_ID,
  COMPACTION_ROLE_ID,
  OCR_ROLE_ID,
  DRONE_ROLE_ID,
]);

export const ROLE_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
export const MAX_ROLE_NAME_LENGTH = 120;
export const MAX_ROLE_DESCRIPTION_LENGTH = 4000;
export const MAX_BRIEF_BLOCK_LENGTH = 50000;
export const MAX_SCRIPT_JSON_LENGTH = 250000;
export const MAX_AUTHORITY_ITEMS = 64;
export const MAX_AUTHORITY_ITEM_LENGTH = 120;

export const BUILTIN_COORDINATOR_AUTHORITY = Object.freeze([
  'route',
  'session-control',
  'session-merge',
  'question-answer',
  'role.manage',
  'mutation.descendants',
]);

export const BUILTIN_COMPACTION_AUTHORITY = Object.freeze([ 'compaction' ]);
export const BUILTIN_OCR_AUTHORITY = Object.freeze([ 'ocr' ]);

export class RoleValidationError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'RoleValidationError';
    this.status = status;
  }
}

export function roleError(message, status = 400) {
  return new RoleValidationError(message, status);
}

export function normalizeRoleID(value) {
  if (typeof value !== 'string')
    return '';
  return value.trim().toLowerCase();
}

export function slugifyRoleName(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+/, '')
    .replace(/^-*$/, '')
    .replace(/^[^a-z]+/, '')
    .slice(0, 64);
}

export function assertValidRoleID(id, label = 'role id') {
  let normalized = normalizeRoleID(id);
  if (!normalized || !ROLE_ID_PATTERN.test(normalized))
    throw roleError(`${label} must match ${ROLE_ID_PATTERN} (lowercase letters, digits, underscores, hyphens)`);
  return normalized;
}

export function normalizeStringArray(value, label, { maxItems = MAX_AUTHORITY_ITEMS, maxItemLength = MAX_AUTHORITY_ITEM_LENGTH } = {}) {
  if (value == null)
    return [];

  if (!Array.isArray(value))
    throw roleError(`${label} must be an array of strings`);

  let result = [];
  for (let raw of value) {
    if (typeof raw !== 'string')
      throw roleError(`${label} entries must be strings`);
    let item = raw.trim();
    if (!item)
      continue;
    if (item.length > maxItemLength)
      throw roleError(`${label} entry is too long (max ${maxItemLength} characters)`);
    if (!result.includes(item))
      result.push(item);
    if (result.length > maxItems)
      throw roleError(`${label} has too many entries (max ${maxItems})`);
  }
  return result;
}

export function normalizeRoleScript(script) {
  if (script == null || script === '')
    return null;

  if (typeof script === 'string') {
    let templateID = script.trim();
    if (!templateID)
      return null;
    return { templateID };
  }

  if (typeof script !== 'object' || Array.isArray(script))
    throw roleError('script must be an object, a template id string, or null');

  let serialized;
  try {
    serialized = JSON.stringify(script);
  } catch (error) {
    throw roleError(`script must be JSON-serializable: ${error.message}`);
  }
  if (serialized.length > MAX_SCRIPT_JSON_LENGTH)
    throw roleError(`script is too large (max ${MAX_SCRIPT_JSON_LENGTH} serialized characters)`);

  let copy = JSON.parse(serialized);
  if (copy.templateID !== undefined && (typeof copy.templateID !== 'string' || copy.templateID.trim() === ''))
    throw roleError('script.templateID must be a non-empty string');
  if (copy.source !== undefined && typeof copy.source !== 'string')
    throw roleError('script.source must be a string');
  return copy;
}

function normalizeTimestamp(value, fallback) {
  if (typeof value === 'string' && value.trim() !== '')
    return value;
  return fallback;
}

export function normalizeRank(value) {
  if (value == null || value === '')
    return null;
  let number = Number(value);
  if (!Number.isFinite(number))
    throw roleError('rank must be a finite number or null');
  return number;
}

export function normalizeBriefBlock(value) {
  if (value == null)
    return '';
  if (typeof value !== 'string')
    throw roleError('briefBlock must be a string');
  if (value.length > MAX_BRIEF_BLOCK_LENGTH)
    throw roleError(`briefBlock is too long (max ${MAX_BRIEF_BLOCK_LENGTH} characters)`);
  return value;
}

export function normalizeRoleRecord(input = {}, options = {}) {
  let {
    partial = false,
    existing = null,
    now = new Date().toISOString(),
    builtIn = false,
    preserveTimestamps = false,
  } = options;
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw roleError('role must be an object');

  let base = existing || {};
  let has = (key) => Object.prototype.hasOwnProperty.call(input, key);

  let id = has('id') ? normalizeRoleID(input.id) : normalizeRoleID(base.id);
  if (!id && !partial)
    throw roleError('role id is required');
  if (id)
    id = assertValidRoleID(id);

  if (partial && id && base.id && id !== base.id)
    throw roleError('role id cannot be changed');

  let name;
  if (has('name') || !existing) {
    if (typeof input.name !== 'string' || input.name.trim() === '')
      throw roleError('role name is required');
    name = input.name.trim();
    if (name.length > MAX_ROLE_NAME_LENGTH)
      throw roleError(`role name is too long (max ${MAX_ROLE_NAME_LENGTH} characters)`);
  } else {
    name = base.name;
  }

  let description = has('description')
    ? (input.description == null ? '' : input.description)
    : (base.description ?? '');
  if (typeof description !== 'string')
    throw roleError('role description must be a string');
  if (description.length > MAX_ROLE_DESCRIPTION_LENGTH)
    throw roleError(`role description is too long (max ${MAX_ROLE_DESCRIPTION_LENGTH} characters)`);

  let authority = has('authority')
    ? normalizeStringArray(input.authority, 'authority')
    : (Array.isArray(base.authority) ? [ ...base.authority ] : []);

  let script = has('script')
    ? normalizeRoleScript(input.script)
    : (base.script ?? null);

  let briefBlock = has('briefBlock')
    ? normalizeBriefBlock(input.briefBlock)
    : (base.briefBlock ?? '');

  let rank = has('rank')
    ? normalizeRank(input.rank)
    : (base.rank ?? null);

  let selfAssignable;
  if (has('selfAssignable')) {
    if (typeof input.selfAssignable !== 'boolean')
      throw roleError('selfAssignable must be a boolean');
    selfAssignable = input.selfAssignable;
  } else if (has('authority')) {
    // Changing authority without saying otherwise follows the safe default:
    // authority-bearing roles cannot be assumed by their holder alone.
    selfAssignable = authority.length === 0;
  } else if (existing && typeof base.selfAssignable === 'boolean') {
    selfAssignable = base.selfAssignable;
  } else {
    selfAssignable = authority.length === 0;
  }

  let createdAt = normalizeTimestamp(input.createdAt, normalizeTimestamp(base.createdAt, now));
  let updatedAt = preserveTimestamps
    ? normalizeTimestamp(input.updatedAt, normalizeTimestamp(base.updatedAt, createdAt))
    : (existing ? now : normalizeTimestamp(input.updatedAt, createdAt));

  return {
    id,
    name,
    description,
    builtIn: builtIn || base.builtIn === true,
    script,
    authority,
    briefBlock,
    rank,
    selfAssignable,
    createdAt,
    updatedAt,
  };
}

// A role with authority is never self-assignable unless the actor already
// holds role.manage; selfAssignable only governs harmless, authority-free roles.
export function isRoleSelfAssignable(role) {
  if (!role || typeof role !== 'object')
    return false;
  if (Array.isArray(role.authority) && role.authority.length > 0)
    return false;
  return role.selfAssignable !== false;
}

export function roleHasAuthority(role, required) {
  if (!role || !Array.isArray(role.authority))
    return false;
  let wanted = Array.isArray(required) ? required : [ required ];
  let clean = wanted.filter((item) => typeof item === 'string' && item.trim() !== '');
  if (clean.length === 0)
    return false;
  return clean.every((item) => role.authority.includes(item));
}

export function cloneRole(role) {
  if (!role || typeof role !== 'object')
    return role;
  return {
    ...role,
    script: role.script == null ? null : JSON.parse(JSON.stringify(role.script)),
    authority: Array.isArray(role.authority) ? [ ...role.authority ] : [],
  };
}

export function createBuiltinRoles(now = new Date().toISOString()) {
  let coordinator = normalizeRoleRecord({
    id: COORDINATOR_ROLE_ID,
    name: 'Coordinator',
    description: 'Plans, delegates, monitors, and verifies the team\'s work. Holds routing and role-management authority.',
    script: { templateID: 'coordinator-default' },
    authority: [ ...BUILTIN_COORDINATOR_AUTHORITY ],
    briefBlock: '',
    rank: null,
    selfAssignable: false,
    createdAt: now,
    updatedAt: now,
  }, { builtIn: true, now });

  let drone = normalizeRoleRecord({
    id: DRONE_ROLE_ID,
    name: 'Drone',
    description: 'Executes the assigned work directly. The default role for an unbound agent.',
    script: { templateID: 'worker-default' },
    authority: [],
    briefBlock: '',
    rank: null,
    selfAssignable: true,
    createdAt: now,
    updatedAt: now,
  }, { builtIn: true, now });

  let compaction = normalizeRoleRecord({
    id: COMPACTION_ROLE_ID,
    name: 'Compaction',
    description: 'Compacts session context into a continuation summary when the model window fills.',
    script: { templateID: 'worker-default' },
    authority: [ ...BUILTIN_COMPACTION_AUTHORITY ],
    briefBlock: '',
    rank: null,
    selfAssignable: false,
    createdAt: now,
    updatedAt: now,
  }, { builtIn: true, now });

  let ocr = normalizeRoleRecord({
    id: OCR_ROLE_ID,
    name: 'OCR',
    description: 'Reads images and PDFs through an OCR-capable provider.',
    script: { templateID: 'worker-default' },
    authority: [ ...BUILTIN_OCR_AUTHORITY ],
    briefBlock: '',
    rank: null,
    selfAssignable: false,
    createdAt: now,
    updatedAt: now,
  }, { builtIn: true, now });

  return {
    [COORDINATOR_ROLE_ID]: coordinator,
    [COMPACTION_ROLE_ID]: compaction,
    [OCR_ROLE_ID]: ocr,
    [DRONE_ROLE_ID]: drone,
  };
}

export function normalizePersistedRole(record, options = {}) {
  if (!record || typeof record !== 'object')
    return null;
  let now = options.now || new Date().toISOString();
  try {
    let id = assertValidRoleID(record.id);
    let builtIn = BUILTIN_ROLE_IDS.includes(id);
    return normalizeRoleRecord({ ...record, id }, {
      builtIn,
      now,
      preserveTimestamps: true,
      existing: {
        ...record,
        id,
        builtIn,
        createdAt: record.createdAt || now,
        updatedAt: record.updatedAt || now,
      },
    });
  } catch {
    return null;
  }
}
