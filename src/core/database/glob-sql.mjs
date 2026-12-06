'use strict';

// Glob -> SQL LIKE translation, shared by both drivers' pushdown queries
// (extracted from postgresql-connection so sqlite's count pushdown uses the
// exact same escaping: % and _ in literals are escaped first, then
// wildcards become LIKE wildcards, and the whole thing is % -wrapped).

export function globToSQLLike(glob) {
  if (typeof glob !== 'string' || glob.trim() === '' || glob === '**')
    return null;

  let pattern = glob.trim()
    .replace(/\\/g, '\\\\')
    .replace(/%/g, '\\%')
    .replace(/_/g, '\\_')
    .replace(/\*+/g, '%')
    .replace(/\?/g, '_');
  return `%${pattern}`;
}
