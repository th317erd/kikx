'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';

import { installDom } from './support/mini-dom.mjs';

import { markdownToHTML, renderMarkdownToElement, markdownFragmentCacheStats, clearMarkdownFragmentCache } from '../../src/client/lib/markdown-renderer.mjs';

const { document } = installDom();

test('markdownToHTML renders plain text without paragraph tags', () => {
  let html = markdownToHTML('Hello **world**\nSecond line\n\nNext block');

  assert.equal(html.includes('<p>'), false);
  assert.match(html, /^<div class="kikx-markdown__text">Hello <strong>world<\/strong><br>Second line<\/div>/);
  assert.match(html, /<div class="kikx-markdown__text">Next block<\/div>$/);
});

test('markdownToHTML renders structural markdown blocks', () => {
  let html = markdownToHTML([
    '## Plan',
    '- one',
    '- two',
    '',
    '> quote',
    '',
    '```js',
    'const x = 1 < 2;',
    '```',
  ].join('\n'));

  assert.match(html, /<h2>Plan<\/h2>/);
  assert.match(html, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
  assert.match(html, /<blockquote>quote<\/blockquote>/);
  assert.match(html, /<pre><code class="language-js">const x = 1 &lt; 2;<\/code><\/pre>/);
  assert.equal(html.includes('<p>'), false);
});

test('markdownToHTML renders bold containing inline code and italics', () => {
  let html = markdownToHTML("**The `if_content_hash` you're thinking of already exists — but on the *read* side.** `database-tools.mjs:131`");

  assert.match(html, /<strong>The <code>if_content_hash<\/code> you're thinking of already exists — but on the <em>read<\/em> side\.<\/strong> <code>database-tools\.mjs:131<\/code>/);
  assert.equal(html.includes('**'), false);
});

test('markdownToHTML renders links, inline code, tables, and safe inline html', () => {
  let html = markdownToHTML([
    'Use `code` and [docs](https://example.test/docs).',
    '',
    '| A | B |',
    '|---|---|',
    '| <strong>1</strong> | [2](javascript:alert(1)) |',
  ].join('\n'));

  assert.match(html, /<code>code<\/code>/);
  assert.match(html, /<a href="https:\/\/example.test\/docs" target="_blank" rel="noopener noreferrer">docs<\/a>/);
  assert.match(html, /<div class="kikx-markdown__table-scroll"><table><thead><tr><th>A<\/th><th>B<\/th><\/tr><\/thead><tbody><tr><td><strong>1<\/strong><\/td><td>2<\/td><\/tr><\/tbody><\/table><\/div>/);
  assert.equal(html.includes('javascript:'), false);
});

test('markdownToHTML keeps emphasis markers outside bolded and struck bare links', () => {
  let html = markdownToHTML([
    '**https://example.test/?code=ab0db6d7.xyz**',
    '__https://example.test/u__',
    '~~https://example.test/d~~',
    '**[docs](https://example.test/docs)**',
  ].join('\n'));

  assert.match(html, /<strong><a href="https:\/\/example\.test\/\?code=ab0db6d7\.xyz" target="_blank" rel="noopener noreferrer">https:\/\/example\.test\/\?code=ab0db6d7\.xyz<\/a><\/strong>/);
  assert.match(html, /<strong><a href="https:\/\/example\.test\/u" target="_blank" rel="noopener noreferrer">https:\/\/example\.test\/u<\/a><\/strong>/);
  assert.match(html, /<del><a href="https:\/\/example\.test\/d" target="_blank" rel="noopener noreferrer">https:\/\/example\.test\/d<\/a><\/del>/);
  assert.match(html, /<strong><a href="https:\/\/example\.test\/docs" target="_blank" rel="noopener noreferrer">docs<\/a><\/strong>/);
  assert.equal(html.includes('*'), false, 'no literal asterisks may leak');
  assert.equal(html.includes('&amp;amp;') || html.includes('code=ab0db6d7.xyz*'), false, 'the query string must not carry emphasis markers into the href');
});

test('markdownToHTML autolinks bare safe URLs outside code and existing anchors', () => {
  let html = markdownToHTML([
    'Visit https://example.test/docs?x=1.',
    '`https://example.test/code`',
    '<a href="https://example.test/raw">https://example.test/raw</a>',
  ].join('\n'));

  assert.match(html, /Visit <a href="https:\/\/example.test\/docs\?x=1" target="_blank" rel="noopener noreferrer">https:\/\/example.test\/docs\?x=1<\/a>\./);
  assert.match(html, /<code>https:\/\/example.test\/code<\/code>/);
  assert.match(html, /<a href="https:\/\/example.test\/raw" target="_blank" rel="noopener noreferrer">https:\/\/example.test\/raw<\/a>/);
  assert.equal((html.match(/<a /g) || []).length, 2);
});

test('markdownToHTML strips paragraph tags and escapes dangerous html', () => {
  let html = markdownToHTML('<p>Hello</p> <script>alert("x")</script>');

  assert.match(html, /<div class="kikx-markdown__text">Hello &lt;script&gt;alert\("x"\)&lt;\/script&gt;<\/div>/);
  assert.equal(html.includes('<p>'), false);
  assert.equal(html.includes('<script>'), false);
});

test('renderMarkdownToElement keeps html-looking text inside inline code as code', () => {
  let element = renderMarkdownToElement(
    document,
    '`renderDescription` only builds a `<code>` when `codeText` is truthy; `codeText` is `data.code || \'\'`.',
  );

  let codes = [ ...element.querySelectorAll('code') ];
  assert.deepEqual(codes.map((code) => code.textContent), [
    'renderDescription',
    '<code>',
    'codeText',
    'codeText',
    'data.code || \'\'',
  ]);
  assert.equal(element.textContent.includes('`'), false);
  assert.equal(element.querySelector('strong'), null);
});

test('renderMarkdownToElement caches parsed fragments per document but returns independent nodes', () => {
  clearMarkdownFragmentCache(document);
  let source = '## Cached\n\n**same** `text` <script>alert(1)</script>';
  let first = renderMarkdownToElement(document, source);
  let second = renderMarkdownToElement(document, source);

  assert.notEqual(first.firstChild, second.firstChild, 'cached fragments must be cloned, not shared');
  assert.equal(first.textContent, second.textContent);
  assert.equal(second.querySelector('script'), null, 'cached copy stays sanitized');
  assert.equal(first.querySelector('strong')?.textContent, 'same');
  assert.equal(markdownFragmentCacheStats(document).entries, 1);
});

test('renderMarkdownToElement bounds the markdown fragment cache', () => {
  clearMarkdownFragmentCache(document);
  for (let index = 0; index < 300; index++)
    renderMarkdownToElement(document, `unique markdown ${index}`);
  let stats = markdownFragmentCacheStats(document);
  assert.ok(stats.entries <= 256, `entries ${stats.entries}`);
  assert.ok(stats.chars <= 1024 * 1024, `chars ${stats.chars}`);
});

test('user-message markdown renders underscore italics and ordered lists', () => {
  let html = markdownToHTML([
    'FYI: the message is _from me_...',
    '',
    '1. The message is _hidden_...',
    '2. It should _appear_ seamless.',
  ].join('\n'));

  assert.match(html, /<em>from me<\/em>/);
  assert.match(html, /<em>hidden<\/em>/);
  assert.match(html, /<em>appear<\/em>/);
  assert.match(html, /<ol><li>/);
  assert.doesNotMatch(html, /snake_case/);
});
