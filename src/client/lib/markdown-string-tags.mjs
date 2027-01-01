'use strict';

// String-level safe-tag allowlist used by the pure markdown parser (and reused
// by the DOM sanitizer in markdown-renderer.mjs for the same tag/URL rules).

import { escapeAttribute, escapeHTML } from './markdown-escape.mjs';

export const SAFE_INLINE_TAGS = new Set([
  'strong', 'em', 'b', 'i', 'u', 's', 'del', 'code', 'kbd', 'mark', 'sub', 'sup',
]);
export const SAFE_BLOCK_TAGS = new Set([
  'div', 'span', 'ul', 'ol', 'li', 'blockquote', 'pre',
  'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
]);
export const ALLOWED_RENDERED_TAGS = new Set([
  ...SAFE_INLINE_TAGS,
  ...SAFE_BLOCK_TAGS,
  'a', 'br', 'hr',
]);
export const DANGEROUS_TAGS = new Set([
  'script', 'iframe', 'object', 'embed', 'applet',
  'form', 'input', 'textarea', 'select', 'button',
  'style', 'link', 'meta', 'base',
]);


export function escapeHTMLAllowingSafeTags(text, transformText = escapeHTML) {
  let output = '';
  let index = 0;
  let anchorDepth = 0;

  while (index < text.length) {
    let tagStart = text.indexOf('<', index);
    if (tagStart < 0) {
      let chunk = text.slice(index);
      output += anchorDepth > 0 ? escapeHTML(chunk) : transformText(chunk);
      break;
    }

    let chunk = text.slice(index, tagStart);
    output += anchorDepth > 0 ? escapeHTML(chunk) : transformText(chunk);
    let tagEnd = text.indexOf('>', tagStart + 1);
    if (tagEnd < 0) {
      output += '&lt;';
      index = tagStart + 1;
      continue;
    }

    let tag = text.slice(tagStart, tagEnd + 1);
    let sanitized = sanitizeSafeTag(tag);
    output += sanitized == null ? escapeHTML(tag) : sanitized;
    anchorDepth = nextAnchorDepth(anchorDepth, tag, sanitized);
    index = tagEnd + 1;
  }

  return output;
}

function nextAnchorDepth(anchorDepth, rawTag, sanitizedTag) {
  if (sanitizedTag == null)
    return anchorDepth;

  let match = /^<\s*(\/?)\s*([A-Za-z][A-Za-z0-9-]*)\b/.exec(rawTag);
  if (!match || match[2].toLowerCase() !== 'a')
    return anchorDepth;

  if (match[1] === '/')
    return Math.max(0, anchorDepth - 1);

  return anchorDepth + 1;
}

function sanitizeSafeTag(tag) {
  let match = /^<\s*(\/?)\s*([A-Za-z][A-Za-z0-9-]*)\b([^>]*)>$/.exec(tag);
  if (!match)
    return null;

  let closing = match[1] === '/';
  let tagName = match[2].toLowerCase();
  let attrs = match[3] || '';

  if (DANGEROUS_TAGS.has(tagName))
    return null;

  if (tagName === 'p')
    return '';

  if (closing)
    return isSafeTagName(tagName) ? `</${tagName}>` : null;

  if (tagName === 'br')
    return '<br>';

  if (tagName === 'hr')
    return '<hr>';

  if (tagName === 'a') {
    let href = normalizeSafeURL(readAttribute(attrs, 'href'));
    return href
      ? `<a href="${escapeAttribute(href)}" target="_blank" rel="noopener noreferrer">`
      : '<a>';
  }

  if (!isSafeTagName(tagName))
    return null;

  return `<${tagName}>`;
}

function isSafeTagName(tagName) {
  return SAFE_INLINE_TAGS.has(tagName) || SAFE_BLOCK_TAGS.has(tagName) || tagName === 'a' || tagName === 'hr';
}

function readAttribute(attrs, name) {
  let pattern = new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  let match = pattern.exec(attrs || '');
  return match ? (match[1] || match[2] || match[3] || '') : '';
}

export function normalizeSafeURL(value) {
  if (typeof value !== 'string' || value.trim() === '')
    return '';

  let url = value.trim();
  if (url.startsWith('#') || url.startsWith('/'))
    return url;

  try {
    let parsed = new URL(url);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:')
      ? parsed.href
      : '';
  } catch (_error) {
    return '';
  }
}

