'use strict';

import { measurePerfSpan } from './perf-telemetry.mjs';
import { cacheMarkdownFragment, getCachedMarkdownFragment } from './markdown-fragment-cache.mjs';
import { markdownToHTML, renderInline } from './markdown-parser.mjs';
import { ALLOWED_RENDERED_TAGS, DANGEROUS_TAGS, normalizeSafeURL } from './markdown-string-tags.mjs';

export { clearMarkdownFragmentCache, markdownFragmentCacheStats } from './markdown-fragment-cache.mjs';
export { markdownToHTML } from './markdown-parser.mjs';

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

const NODE_TYPES = {
  ELEMENT: 1,
  TEXT: 3,
  COMMENT: 8,
  DOCUMENT_FRAGMENT: 11,
};

export function renderMarkdownToElement(ownerDocument, input, options = {}) {
  return renderMarkdownElement(ownerDocument, input, options, null);
}

// P2-A worker path: the content-prep worker already ran markdownToHTML; main
// still parses into a template and runs the DOM allowlist sanitizer, and the
// existing per-document fragment cache stays keyed by the exact markdown text.
export function renderMarkdownPreparedToElement(ownerDocument, input, html, options = {}) {
  return renderMarkdownElement(ownerDocument, input, options, html);
}

function renderMarkdownElement(ownerDocument, input, options = {}, preparedHTML = null) {
  return measurePerfSpan('markdown.render', () => {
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
    element.appendChild(renderBotContentFragment(ownerDocument, input, preparedHTML));
    return element;
  });
}

function renderBotContentFragment(ownerDocument, input, preparedHTML = null) {
  // Parse the message as MARKDOWN, not as HTML first. A valid code span such as
  // `<code>` used to be consumed by the browser's HTML parser as a real element,
  // splitting the paragraph and leaving the remaining backticks raw. Markdown
  // handles safe inline HTML itself; the resulting fragment is still sanitized
  // by parseHTMLFragment().
  let text = String(input ?? '');
  let cached = getCachedMarkdownFragment(ownerDocument, text);
  if (cached)
    return cached;

  let source = preparedHTML != null ? String(preparedHTML) : markdownToHTML(text);
  let fragment = parseHTMLFragment(ownerDocument, source);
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

