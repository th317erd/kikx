'use strict';

// The admin branches in this route family run before router.invoke(), which is what
// normally supplies a body reader, so they read the request themselves. Bounded because
// these payloads are a path, a name, or an npm spec. The reader preserves WHY a body
// was rejected (empty / malformed / too-large / stream-error) so each caller can answer
// with the real status instead of misreporting an oversized or truncated payload as a
// missing field.

const BOUNDED_JSON_BODY_FAILURES = Object.freeze({
  empty: { status: 400, message: 'Request body is required' },
  malformed: { status: 400, message: 'Request body must be valid JSON' },
  'too-large': { status: 413, message: 'Request body is too large' },
  'stream-error': { status: 400, message: 'Unable to read request body' },
});

export async function readBoundedJsonBody(request, limit = 4096) {
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of request) {
      size += chunk.length;
      if (size > limit)
        return { ok: false, reason: 'too-large' };
      chunks.push(chunk);
    }
  } catch (_error) {
    return { ok: false, reason: 'stream-error' };
  }

  if (chunks.length === 0)
    return { ok: false, reason: 'empty' };

  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
  } catch (_error) {
    return { ok: false, reason: 'malformed' };
  }
}

export function writeBoundedJsonBodyFailure(response, result) {
  const failure = BOUNDED_JSON_BODY_FAILURES[result?.reason] || BOUNDED_JSON_BODY_FAILURES.malformed;
  response.writeHead(failure.status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify({ error: { message: failure.message } }));
  return true;
}
