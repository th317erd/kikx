'use strict';

// P2-A: DOM-free markdown preparation pipeline shared by the main thread and the
// content-prep WebWorker. markdownToHTML + its string-level safe-tag allowlist
// produce the safe HTML string; the main thread still parses and runs the DOM
// allowlist sanitizer in markdown-renderer.mjs.

import { escapeAttribute, escapeHTML } from './markdown-escape.mjs';
import { escapeHTMLAllowingSafeTags, normalizeSafeURL } from './markdown-string-tags.mjs';

const TOKEN_PREFIX = '\u0000KIKX_MD_';
const TOKEN_SUFFIX = '\u0000';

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

export function renderInline(input) {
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


function isBlank(line) {
  return !line || /^\s*$/.test(line);
}
