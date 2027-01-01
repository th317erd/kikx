'use strict';

// Page remounts and repeated frame updates re-render the same markdown text.
// Cache the sanitized detached fragment per ownerDocument and clone it on every
// use so cached nodes are never attached to the live DOM or shared between
// frames. Bounded by entry count and total source characters.
const MARKDOWN_FRAGMENT_CACHE_MAX_ENTRIES = 256;
const MARKDOWN_FRAGMENT_CACHE_MAX_ENTRY_CHARS = 64 * 1024;
const MARKDOWN_FRAGMENT_CACHE_MAX_TOTAL_CHARS = 1024 * 1024;
const markdownFragmentCaches = new WeakMap();

function markdownFragmentCacheFor(ownerDocument) {
  let key = ownerDocument && typeof ownerDocument === 'object' ? ownerDocument : null;
  if (!key)
    return null;
  let cache = markdownFragmentCaches.get(key);
  if (!cache) {
    cache = { entries: new Map(), totalChars: 0 };
    markdownFragmentCaches.set(key, cache);
  }
  return cache;
}

export function getCachedMarkdownFragment(ownerDocument, text) {
  let cache = markdownFragmentCacheFor(ownerDocument);
  let entry = cache?.entries.get(text);
  if (!entry)
    return null;
  // Refresh insertion order for LRU eviction.
  cache.entries.delete(text);
  cache.entries.set(text, entry);
  return entry.fragment.cloneNode(true);
}

export function cacheMarkdownFragment(ownerDocument, text, fragment) {
  if (text.length === 0 || text.length > MARKDOWN_FRAGMENT_CACHE_MAX_ENTRY_CHARS)
    return;
  let cache = markdownFragmentCacheFor(ownerDocument);
  if (!cache)
    return;
  let existing = cache.entries.get(text);
  if (existing) {
    cache.totalChars -= existing.chars;
    cache.entries.delete(text);
  }
  while (
    cache.entries.size >= MARKDOWN_FRAGMENT_CACHE_MAX_ENTRIES
    || cache.totalChars + text.length > MARKDOWN_FRAGMENT_CACHE_MAX_TOTAL_CHARS
  ) {
    let oldest = cache.entries.keys().next().value;
    if (oldest === undefined)
      break;
    let removed = cache.entries.get(oldest);
    cache.entries.delete(oldest);
    cache.totalChars -= removed.chars;
  }
  cache.entries.set(text, { fragment, chars: text.length });
  cache.totalChars += text.length;
}

export function clearMarkdownFragmentCache(ownerDocument = globalThis.document) {
  if (ownerDocument && typeof ownerDocument === 'object')
    markdownFragmentCaches.delete(ownerDocument);
}

export function markdownFragmentCacheStats(ownerDocument = globalThis.document) {
  let cache = markdownFragmentCacheFor(ownerDocument);
  return cache ? { entries: cache.entries.size, chars: cache.totalChars } : { entries: 0, chars: 0 };
}
