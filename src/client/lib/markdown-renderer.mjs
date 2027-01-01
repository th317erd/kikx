'use strict';

// RAW display mode (owner, 2026-11-05: "I can not select or copy the markdown
// styling characters... which is specifically what RAW mode is for"). The old
// implementation painted the delimiters with ::before/::after — generated
// content, which selection and copy ignore. Raw mode now renders the message's
// SOURCE as a real text node at this single boundary, so every markdown surface
// (user/agent/prompt/compact) inherits it and the characters are selectable.
// The flag mirrors kikx.rawMarkdown (set at boot from storage, updated by
// setRawMarkdown through setMarkdownRawMode) so no call site changes.
let rawMarkdownMode = (() => {
  try {
    return globalThis.localStorage?.getItem('kikx.rawMarkdown') === '1';
  } catch (_error) {
    return false;
  }
})();

export function setMarkdownRawMode(enabled) {
  rawMarkdownMode = enabled === true;
  return rawMarkdownMode;
}

export function isMarkdownRawMode() {
  return rawMarkdownMode;
}

const TOKEN_PREFIX = '\u0000KIKX_MD_';
const TOKEN_SUFFIX = '\u0000';
const NODE_TYPES = {
  ELEMENT: 1,
  TEXT: 3,
  COMMENT: 8,
  DOCUMENT_FRAGMENT: 11,
};
const SAFE_INLINE_TAGS = new Set([
  'strong', 'em', 'b', 'i', 'u', 's', 'del', 'code', 'kbd', 'mark', 'sub', 'sup',
]);
const SAFE_BLOCK_TAGS = new Set([
  'div', 'span', 'ul', 'ol', 'li', 'blockquote', 'pre',
  'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
]);
const ALLOWED_RENDERED_TAGS = new Set([
  ...SAFE_INLINE_TAGS,
  ...SAFE_BLOCK_TAGS,
  'a', 'br', 'hr',
]);
const DANGEROUS_TAGS = new Set([
  'script', 'iframe', 'object', 'embed', 'applet',
  'form', 'input', 'textarea', 'select', 'button',
  'style', 'link', 'meta', 'base',
]);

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

function getCachedMarkdownFragment(ownerDocument, text) {
  let cache = markdownFragmentCacheFor(ownerDocument);
  let entry = cache?.entries.get(text);
  if (!entry)
    return null;
  // Refresh insertion order for LRU eviction.
  cache.entries.delete(text);
  cache.entries.set(text, entry);
  return entry.fragment.cloneNode(true);
}

function cacheMarkdownFragment(ownerDocument, text, fragment) {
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

export function markdownToHTML(input) {
  if (typeof input !== 'string' || input.length === 0)
    return '';

  let lines = input.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  let output = [];

  for (let index = 0; index < lines.length;) {
    if (isBlank(lines[index])) {
      index++;
      continue;
    }

    let codeBlock = readFencedCodeBlock(lines, index);
    if (codeBlock) {
      output.push(renderCodeBlock(codeBlock));
      index = codeBlock.nextIndex;
      continue;
    }

    let heading = parseHeading(lines[index]);
    if (heading) {
      output.push(`<h${heading.level}>${renderInline(heading.text)}</h${heading.level}>`);
      index++;
      continue;
    }

    if (isHorizontalRule(lines[index])) {
      output.push('<hr>');
      index++;
      continue;
    }

    let table = readTable(lines, index);
    if (table) {
      output.push(renderTable(table));
      index = table.nextIndex;
      continue;
    }

    let list = readList(lines, index);
    if (list) {
      output.push(renderList(list));
      index = list.nextIndex;
      continue;
    }

    let quote = readBlockquote(lines, index);
    if (quote) {
      output.push(`<blockquote>${quote.lines.map((line) => renderInline(line)).join('<br>')}</blockquote>`);
      index = quote.nextIndex;
      continue;
    }

    let textBlock = readTextBlock(lines, index);
    output.push(renderTextBlock(textBlock.lines));
    index = textBlock.nextIndex;
  }

  return output.join('\n');
}

export function renderMarkdownToElement(ownerDocument, input, options = {}) {
  let element = ownerDocument.createElement('div');
  let base = options.className || 'kikx-frame__content kikx-markdown';
  if (rawMarkdownMode) {
    // Real text, exactly as authored: selectable, copyable, newline-faithful
    // (the --source class keeps pre-wrap). No parse, no sanitize, no painted
    // markers — the source IS the render.
    element.className = `${base} kikx-markdown--source`;
    element.textContent = String(input ?? '');
    return element;
  }

  element.className = base;
  element.appendChild(renderBotContentFragment(ownerDocument, input));
  return element;
}

function renderBotContentFragment(ownerDocument, input) {
  // Parse the message as MARKDOWN, not as HTML first. A valid code span such as
  // `<code>` used to be consumed by the browser's HTML parser as a real element,
  // splitting the paragraph and leaving the remaining backticks raw. Markdown
  // handles safe inline HTML itself; the resulting fragment is still sanitized
  // by parseHTMLFragment().
  let text = String(input ?? '');
  let cached = getCachedMarkdownFragment(ownerDocument, text);
  if (cached)
    return cached;

  let fragment = parseHTMLFragment(ownerDocument, markdownToHTML(text));
  // Keep an independent sanitized template in the cache; the caller receives
  // `fragment` and may attach/mutate it in the live DOM.
  cacheMarkdownFragment(ownerDocument, text, fragment.cloneNode(true));
  return fragment;
}

function parseHTMLFragment(ownerDocument, html) {
  let template = ownerDocument.createElement('template');
  template.innerHTML = html;
  sanitizeRenderedNode(template.content);
  return template.content.cloneNode(true);
}

function readFencedCodeBlock(lines, index) {
  let open = /^```([A-Za-z0-9_-]*)\s*$/.exec(lines[index]);
  if (!open)
    return null;

  let content = [];
  let cursor = index + 1;
  while (cursor < lines.length) {
    if (/^```\s*$/.test(lines[cursor]))
      return {
        language: open[1] || '',
        content: content.join('\n'),
        closed: true,
        nextIndex: cursor + 1,
      };

    content.push(lines[cursor]);
    cursor++;
  }

  return {
    language: open[1] || '',
    content: content.join('\n'),
    closed: false,
    nextIndex: cursor,
  };
}

function renderCodeBlock(block) {
  let className = block.language ? ` class="language-${escapeAttribute(block.language)}"` : '';
  return `<pre><code${className}>${escapeHTML(block.content)}</code></pre>`;
}

function parseHeading(line) {
  let match = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
  if (!match)
    return null;

  return {
    level: match[1].length,
    text: match[2],
  };
}

function isHorizontalRule(line) {
  return /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line);
}

function readTable(lines, index) {
  if (!lines[index]?.includes('|') || !lines[index + 1]?.includes('|'))
    return null;

  let header = splitTableRow(lines[index]);
  let divider = splitTableRow(lines[index + 1]);
  if (header.length === 0 || divider.length !== header.length || !divider.every((cell) => /^:?-{3,}:?$/.test(cell)))
    return null;

  let rows = [];
  let cursor = index + 2;
  while (cursor < lines.length && lines[cursor].includes('|') && !isBlank(lines[cursor])) {
    let cells = splitTableRow(lines[cursor]);
    rows.push(normalizeTableCells(cells, header.length));
    cursor++;
  }

  return {
    header,
    rows,
    nextIndex: cursor,
  };
}

function renderTable(table) {
  let header = table.header
    .map((cell) => `<th>${renderInline(cell)}</th>`)
    .join('');
  let rows = table.rows
    .map((row) => `<tr>${row.map((cell) => `<td>${renderInline(cell)}</td>`).join('')}</tr>`)
    .join('');

  return `<div class="kikx-markdown__table-scroll"><table><thead><tr>${header}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith('|'))
    trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|'))
    trimmed = trimmed.slice(0, -1);

  return trimmed.split('|').map((cell) => cell.trim());
}

function normalizeTableCells(cells, count) {
  let output = cells.slice(0, count);
  while (output.length < count)
    output.push('');

  return output;
}

function readList(lines, index) {
  let first = parseListItem(lines[index]);
  if (!first)
    return null;

  let items = [];
  let cursor = index;
  while (cursor < lines.length) {
    let item = parseListItem(lines[cursor]);
    if (!item || item.ordered !== first.ordered)
      break;

    items.push(item.text);
    cursor++;
  }

  return {
    ordered: first.ordered,
    items,
    nextIndex: cursor,
  };
}

function parseListItem(line) {
  let unordered = /^\s{0,3}[-*+]\s+(.+)$/.exec(line);
  if (unordered)
    return { ordered: false, text: unordered[1] };

  let ordered = /^\s{0,3}\d+[.)]\s+(.+)$/.exec(line);
  if (ordered)
    return { ordered: true, text: ordered[1] };

  return null;
}

function renderList(list) {
  let tagName = list.ordered ? 'ol' : 'ul';
  let items = list.items.map((item) => `<li>${renderInline(item)}</li>`).join('');
  return `<${tagName}>${items}</${tagName}>`;
}

function readBlockquote(lines, index) {
  if (!/^\s{0,3}>\s?/.test(lines[index]))
    return null;

  let quoteLines = [];
  let cursor = index;
  while (cursor < lines.length && /^\s{0,3}>\s?/.test(lines[cursor])) {
    quoteLines.push(lines[cursor].replace(/^\s{0,3}>\s?/, ''));
    cursor++;
  }

  return {
    lines: quoteLines,
    nextIndex: cursor,
  };
}

function readTextBlock(lines, index) {
  let blockLines = [];
  let cursor = index;
  while (cursor < lines.length) {
    let line = lines[cursor];
    if (
      isBlank(line)
      || readFencedCodeBlock(lines, cursor)
      || parseHeading(line)
      || isHorizontalRule(line)
      || readTable(lines, cursor)
      || readList(lines, cursor)
      || readBlockquote(lines, cursor)
    ) {
      break;
    }

    blockLines.push(line);
    cursor++;
  }

  return {
    lines: blockLines,
    nextIndex: cursor,
  };
}

function renderTextBlock(lines) {
  return `<div class="kikx-markdown__text">${lines.map((line) => renderInline(line)).join('<br>')}</div>`;
}

function renderInline(input) {
  if (input == null)
    return '';

  let tokens = [];
  let text = String(input);
  text = replaceCodeSpans(text, tokens);
  text = replaceLinks(text, tokens);
  text = escapeHTMLAllowingSafeTags(text, (chunk) => renderInlineTextChunk(chunk, tokens));
  text = applyInlineEmphasis(text);
  return restoreTokens(text, tokens);
}

function replaceCodeSpans(text, tokens) {
  return text.replace(/`([^`\n]+)`/g, (_match, code) => createToken(tokens, `<code>${escapeHTML(code)}</code>`));
}

function replaceLinks(text, tokens) {
  return text.replace(/(!?)\[([^\]\n]+)\]\(((?:[^()\s]|\([^)]*\))+)(?:\s+"[^"]*")?\)/g, (match, imageMarker, label, url) => {
    if (imageMarker)
      return label;

    let href = normalizeSafeURL(url);
    let renderedLabel = applyInlineEmphasis(escapeHTMLAllowingSafeTags(label));
    if (!href)
      return renderedLabel;

    return createToken(tokens, `<a href="${escapeAttribute(href)}" target="_blank" rel="noopener noreferrer">${renderedLabel}</a>`);
  });
}

function renderInlineTextChunk(text, tokens) {
  let output = '';
  let cursor = 0;
  let pattern = /https?:\/\/[^\s<>"']+/gi;

  for (let match; (match = pattern.exec(text));) {
    let rawURL = match[0];
    // GFM-style boundary: a URL preceded by a letter or digit is part of a
    // larger word (foohttps://…) and must not linkify. `_` IS allowed so
    // `__https://…__` (bold via underscores) still becomes a link.
    let validStart = match.index === 0 || !/[\p{L}\p{N}]/u.test(text[match.index - 1]);
    let { url, suffix } = splitTrailingURLPunctuation(rawURL);
    let href = validStart ? normalizeSafeURL(url) : '';

    if (!href || !url) {
      output += escapeHTML(text.slice(cursor, pattern.lastIndex));
      cursor = pattern.lastIndex;
      continue;
    }

    output += escapeHTML(text.slice(cursor, match.index));
    output += createToken(tokens, `<a href="${escapeAttribute(href)}" target="_blank" rel="noopener noreferrer">${escapeHTML(url)}</a>`);
    output += escapeHTML(suffix);
    cursor = pattern.lastIndex;
  }

  output += escapeHTML(text.slice(cursor));
  return output;
}

function splitTrailingURLPunctuation(rawURL) {
  let url = String(rawURL || '');
  let suffix = '';

  // GFM excludes trailing emphasis punctuation from an autolink so the
  // surrounding `**bold**` / `__bold__` / `~~strike~~` markers stay outside
  // the link (and out of its href) and can pair up afterwards.
  while (url.length > 0 && /[.,!?;:*_~]/.test(url[url.length - 1])) {
    suffix = url[url.length - 1] + suffix;
    url = url.slice(0, -1);
  }

  for (let pair of [
    [ '(', ')' ],
    [ '[', ']' ],
    [ '{', '}' ],
  ]) {
    let [open, close] = pair;
    while (url.endsWith(close) && countCharacter(url, close) > countCharacter(url, open)) {
      suffix = close + suffix;
      url = url.slice(0, -1);
    }
  }

  return { url, suffix };
}

function countCharacter(value, character) {
  let count = 0;
  for (let index = 0; index < value.length; index++) {
    if (value[index] === character)
      count++;
  }

  return count;
}

function applyInlineEmphasis(text) {
  return text
    // Bold may contain single-asterisk italics and inline-code tokens.
    .replace(/\*\*([^\n]+?)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^\n]+?)__/g, '<strong>$1</strong>')
    .replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
    .replace(/(^|[^\*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    // CommonMark-style underscore emphasis. Do not treat intraword
    // underscores (snake_case) as markup.
    .replace(/(^|[^\w])_([^_\n]+)_(?=$|[^\w])/g, '$1<em>$2</em>');
}

function createToken(tokens, html) {
  let index = tokens.length;
  tokens.push(html);
  return `${TOKEN_PREFIX}${index}${TOKEN_SUFFIX}`;
}

function restoreTokens(text, tokens) {
  return text.replace(new RegExp(`${TOKEN_PREFIX}(\\d+)${TOKEN_SUFFIX}`, 'g'), (_match, index) => tokens[Number(index)] || '');
}

function escapeHTMLAllowingSafeTags(text, transformText = escapeHTML) {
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

function normalizeSafeURL(value) {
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

function sanitizeRenderedNode(root) {
  for (let child of Array.from(root.childNodes)) {
    if (child.nodeType === NODE_TYPES.TEXT)
      continue;

    if (child.nodeType === NODE_TYPES.COMMENT) {
      child.remove();
      continue;
    }

    if (child.nodeType !== NODE_TYPES.ELEMENT) {
      child.remove();
      continue;
    }

    let tagName = child.tagName.toLowerCase();
    if (DANGEROUS_TAGS.has(tagName)) {
      child.remove();
      continue;
    }

    if (tagName === 'p') {
      sanitizeRenderedNode(child);
      unwrapNode(child);
      continue;
    }

    if (!ALLOWED_RENDERED_TAGS.has(tagName)) {
      sanitizeRenderedNode(child);
      unwrapNode(child);
      continue;
    }

    for (let attr of Array.from(child.attributes)) {
      if (attr.name.toLowerCase().startsWith('on')) {
        child.removeAttribute(attr.name);
        continue;
      }

      if (!isAllowedAttribute(tagName, attr.name, attr.value)) {
        child.removeAttribute(attr.name);
        continue;
      }

      if (attr.name === 'href') {
        let href = normalizeSafeURL(attr.value);
        if (href)
          child.setAttribute('href', href);
        else
          child.removeAttribute(attr.name);
      }
    }

    if (tagName === 'a') {
      child.setAttribute('target', '_blank');
      child.setAttribute('rel', 'noopener noreferrer');
    }

    sanitizeRenderedNode(child);
  }
}

function renderMarkdownTextNodes(ownerDocument, root) {
  let textNodes = collectMarkdownTextNodes(root);
  for (let textNode of textNodes) {
    if (!textNode.parentNode)
      continue;

    let content = textNode.nodeValue || '';
    if (content.length === 0)
      continue;

    let html = shouldRenderBlockMarkdown(textNode)
      ? markdownToHTML(content)
      : renderInline(content);
    let fragment = parseHTMLFragment(ownerDocument, html);
    textNode.parentNode.insertBefore(fragment, textNode);
    textNode.remove();
  }
}

function collectMarkdownTextNodes(root, output = []) {
  for (let child of Array.from(root.childNodes)) {
    if (child.nodeType === NODE_TYPES.TEXT) {
      output.push(child);
      continue;
    }

    if (child.nodeType !== NODE_TYPES.ELEMENT || isMarkdownOpaqueElement(child))
      continue;

    collectMarkdownTextNodes(child, output);
  }

  return output;
}

function isMarkdownOpaqueElement(element) {
  let tagName = element.tagName?.toLowerCase();
  return tagName === 'a' || tagName === 'code' || tagName === 'pre' || tagName === 'kbd';
}

function shouldRenderBlockMarkdown(textNode) {
  return textNode.parentNode?.nodeType === NODE_TYPES.DOCUMENT_FRAGMENT;
}

function unwrapNode(node) {
  let parent = node.parentNode;
  if (!parent)
    return;

  while (node.firstChild)
    parent.insertBefore(node.firstChild, node);

  node.remove();
}

function isAllowedAttribute(tagName, name, value) {
  let normalizedName = String(name || '').toLowerCase();

  if (normalizedName.startsWith('on'))
    return false;

  if (tagName === 'a')
    return normalizedName === 'href' && Boolean(normalizeSafeURL(value));

  if (tagName === 'code' && normalizedName === 'class')
    return /^language-[A-Za-z0-9_-]+$/.test(String(value || ''));

  if (tagName === 'div' && normalizedName === 'class')
    return value === 'kikx-markdown__text' || value === 'kikx-markdown__table-scroll';

  return false;
}

function escapeHTML(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeAttribute(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function isBlank(line) {
  return !line || /^\s*$/.test(line);
}
