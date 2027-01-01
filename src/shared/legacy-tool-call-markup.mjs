'use strict';

// Models sometimes emit their tool-call protocol as plain content instead of
// structured tool calls (observed with MiMo via Ollama cloud). The provider
// adapter strips and recovers new occurrences; this helper keeps already
// persisted assistant history from re-teaching the model the markup, without
// deleting or rewriting the stored frames. Preserve the prose inside the tags.
const PROTOCOL_TAG_PATTERN = /<\/?(?:tool_call|function(?:=[A-Za-z0-9_-]+|-[A-Za-z0-9_-]+)?|parameter(?:=[A-Za-z0-9_-]+|\s+name=["'][^"']+["'])?|invoke(?:\s+name=["'][^"']+["'])?)>/gi;

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function stripLegacyToolCallMarkup(text) {
  if (typeof text !== 'string' || text === '')
    return text;
  if (!text.includes('<tool_call>') && !text.includes('<function=') && !text.includes('<parameter') && !text.includes('<invoke'))
    return text;

  let names = new Set();
  for (let match of text.matchAll(/<function=([A-Za-z0-9_-]+)>/g))
    names.add(match[1]);
  for (let match of text.matchAll(/<invoke\s+name=["']?([A-Za-z0-9_-]+)["']?>/g))
    names.add(match[1]);

  let cleaned = text.replace(PROTOCOL_TAG_PATTERN, '');
  for (let name of names)
    cleaned = cleaned.replace(new RegExp(`</${escapeRegExp(name)}>`, 'gi'), '');
  return cleaned;
}
