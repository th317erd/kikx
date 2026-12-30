'use strict';

export function normalizeString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function resolveContextService(context, name) {
  if (!context)
    return null;
  if (context[name])
    return context[name];
  if (typeof context.has === 'function' && typeof context.require === 'function') {
    try {
      if (context.has(name))
        return context.require(name);
    } catch {}
  }
  if (typeof context.get === 'function') {
    try {
      let value = context.get(name);
      if (value)
        return value;
    } catch {}
  }
  if (context.services && context.services !== context) {
    let nested = resolveContextService(context.services, name);
    if (nested)
      return nested;
  }
  return null;
}
