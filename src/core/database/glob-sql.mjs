'use strict';

// Glob -> SQL translation, shared by both drivers' pushdown queries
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

// Glob -> POSIX regex source (LIST PUSHDOWN, 2026-12-08). `globToSQLLike`
// cannot express segment semantics: SQL `%` crosses `/`, so a LIKE pattern
// admits `frames/x/y.json` for `frames/*.json` where matchGlob rejects it.
// This translator builds the regex for the path RELATIVE to the listing base
// (the same string selectDocumentPaths hands matchGlob), so PostgreSQL can
// decide admission byte-for-byte like the shared reference:
//
//   - `*`  -> `[^/]*`  (within a segment; equivalent to matchSegment's `.*`
//     because a segment never contains `/`, and it cannot cross `/` here)
//   - `?`  -> `[^/]`   (same reasoning)
//   - regex specials `[.+^${}()|[\]\\]` escaped exactly like matchSegment
//   - `**` as a whole segment -> zero or more FULL segments. When it is last
//     it may also leave nothing behind: `a/**` matches `a` itself, so the
//     separator before it joins an optional group `(?:/.*)?`. When followed by
//     more pattern the separator is mandatory: `a/**/b` matches `a/b`, which
//     `(?:[^/]*/)*` expresses as zero-or-more `seg/` steps.
//
// Returns null for an unconstrained glob (** / '' / non-string) — the caller
// must then apply NO glob predicate (admit-all), exactly like globToSQLLike.
// Everything else either returns a source or throws, so a pattern the
// translator cannot express raises instead of silently admitting all.
export function globToPGRegexSource(glob) {
  if (typeof glob !== 'string' || glob.trim() === '' || glob === '**')
    return null;

  return translate(glob.split('/'));
}

function translate(segments) {
  return buildAtSegmentStart(segments, 0);
}

// Position: start of a segment (string start, or right after a consumed
// separator that belongs to the previous element).
function buildAtSegmentStart(segments, index) {
  if (index >= segments.length)
    return '';

  let segment = segments[index];
  if (segment === '**') {
    let rest = buildAtSegmentStart(segments, index + 1);
    return rest === '' ? '.*' : `(?:[^/]*/)*${rest}`;
  }

  return escapeSegment(segment) + buildAfterLiteral(segments, index + 1);
}

// Position: a literal segment has just been emitted; the separator (if any)
// comes next.
function buildAfterLiteral(segments, index) {
  if (index >= segments.length)
    return '';

  if (segments[index] === '**') {
    let rest = buildAtSegmentStart(segments, index + 1);
    let afterSeparator = rest === '' ? '.*' : `(?:[^/]*/)*${rest}`;
    return matchesEmpty(segments, index)
      ? `(?:/${afterSeparator})?`
      : `/${afterSeparator}`;
  }

  return `/${buildAtSegmentStart(segments, index)}`;
}

// Can segments[index..] match the empty remainder? Only a run of `**` can —
// a literal segment always needs at least one path segment to compare
// (including a literal `''`, which needs an empty path segment that real
// paths never have).
function matchesEmpty(segments, index) {
  for (let i = index; i < segments.length; i++) {
    if (segments[i] !== '**')
      return false;
  }

  return true;
}

function escapeSegment(segment) {
  return segment
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]');
}
