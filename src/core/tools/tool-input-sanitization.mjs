'use strict';

// Visible tool input sanitization shared by call and result frames.

export function sanitizeVisibleToolInput(input) {
  return truncateDeep(stripInternalKeys(input), 4000);
}

export function stripInternalKeys(value) {
  if (Array.isArray(value))
    return value.map((item) => stripInternalKeys(item));

  if (!value || typeof value !== 'object')
    return value;

  let output = {};
  for (let [key, item] of Object.entries(value)) {
    if (key.startsWith('_'))
      continue;

    if (isSensitiveKey(key)) {
      output[key] = '[redacted]';
      continue;
    }

    output[key] = stripInternalKeys(item);
  }

  return output;
}

export function truncateDeep(value, maxChars) {
  let text;
  try {
    text = JSON.stringify(value);
  } catch (_error) {
    text = String(value);
  }

  if (text.length <= maxChars)
    return value;

  // Keep small top-level scalars (path, query, url, command, session_id, title,
  // ...) so summaries and details still identify the target even when a large
  // payload (e.g. write-file content) is truncated away.
  let retained = {};
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (let [key, item] of Object.entries(value)) {
      if (typeof item === 'string' && item.length <= 1000)
        retained[key] = item;
      else if (typeof item === 'number' || typeof item === 'boolean' || item === null)
        retained[key] = item;
    }
  }

  return {
    ...retained,
    truncated: true,
    preview: `${text.slice(0, maxChars)}...`,
  };
}

export function isSensitiveKey(key) {
  return /secret|token|password|api[-_]?key|credential/i.test(key);
}
