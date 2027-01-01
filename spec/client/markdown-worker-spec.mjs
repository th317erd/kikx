'use strict';

// P2-A: markdown content-prep worker contract, parity corpus, latest-wins /
// stale / fallback behavior, item DOM identity + no-clear-on-stale, and a
// bounded long-markdown page-mount measurement.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

import { installDom } from './support/mini-dom.mjs';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { document } = installDom();

const { markdownToHTML } = await import('../../src/client/lib/markdown-parser.mjs');
const { handleContentPrepRequest, CONTENT_PREP_MARKDOWN_TYPE } =
  await import('../../src/client/lib/content-prep-service.mjs');
const {
  MARKDOWN_WORKER_MIN_CHARS,
  isContentPrepWorkerAvailable,
  requestMarkdownPreparation,
  resetContentPrepClient,
  setContentPrepClientFactory,
  shouldUseMarkdownWorker,
} = await import('../../src/client/lib/content-prep-client.mjs');
const { createWorkerClient, createWorkerEnvelope } = await import('../../src/client/lib/worker-client.mjs');
const { FakeMessagePort } = await import('./support/fake-message-port.mjs');
const { setMarkdownRawMode } = await import('../../src/client/lib/markdown-renderer.mjs');
const { KikxFrameItem } = await import('../../src/client/components/kikx-frame-item.mjs');

const PARITY_CORPUS = [
  'Plain text with **bold**, *italic*, `code`, and ~~strike~~.',
  '# Heading 1\n\n## Heading 2\n\n- one\n- two\n- **three**',
  '1. first\n2. second\n   - nested\n3. third',
  'A [safe link](https://example.com/path?q=1) and <b>inline</b> plus <script>alert(1)</script>.',
  '> quote line 1\n> quote line 2',
  '| Name | Value |\n| --- | ---: |\n| alpha | 1 |\n| beta | 2 |',
  '```js\nconst answer = 40 + 2;\n```',
  '```\nplain block\n```',
  '---',
  'Bare URL https://example.com/a_(b) and punctuation https://example.com/x.',
  '```html\n<div onclick="bad">unsafe sample text</div>\n```',
  'Line one\nline two\n\nParagraph two with \u0000KIKX_MD_0\u0000 literal token text.',
];

test.after(() => {
  setContentPrepClientFactory(null);
  resetContentPrepClient();
  setMarkdownRawMode(false);
});

test('content-prep markdown worker contract matches markdownToHTML across the parity corpus', () => {
  for (let text of PARITY_CORPUS) {
    let request = createWorkerEnvelope('request', CONTENT_PREP_MARKDOWN_TYPE, {
      text,
      mode: 'rendered',
    }, { id: 'r1', key: 'k', revision: 1, epoch: 2, priority: 0 });
    let response = handleContentPrepRequest(request);
    assert.equal(response.v, 1);
    assert.equal(response.kind, 'response');
    assert.equal(response.id, 'r1');
    assert.equal(response.type, CONTENT_PREP_MARKDOWN_TYPE);
    assert.equal(response.key, 'k');
    assert.equal(response.revision, 1);
    assert.equal(response.epoch, 2);
    assert.equal(response.payload.mode, 'rendered');
    assert.equal(response.payload.html, markdownToHTML(text), `worker/main parity for ${JSON.stringify(text.slice(0, 30))}`);
  }

  let raw = handleContentPrepRequest(createWorkerEnvelope('request', CONTENT_PREP_MARKDOWN_TYPE, {
    text: '**literal**',
    mode: 'raw',
  }, { id: 'r2' }));
  assert.equal(raw.payload.mode, 'raw');
  assert.equal(raw.payload.html, '**literal**');

  let unsupported = handleContentPrepRequest(createWorkerEnvelope('request', 'content.unknown', {}));
  assert.equal(unsupported.kind, 'error');
  assert.equal(unsupported.payload.code, 'unsupported_type');

  assert.equal(handleContentPrepRequest({ kind: 'request' }), null);
  assert.equal(handleContentPrepRequest(createWorkerEnvelope('control', 'cancel', {})), null);
});

test('worker preparation uses the client, cancels stale revisions, and falls back to main', async () => {
  assert.equal(shouldUseMarkdownWorker('short'), false);
  assert.equal(shouldUseMarkdownWorker('x'.repeat(MARKDOWN_WORKER_MIN_CHARS)), true);
  assert.equal(shouldUseMarkdownWorker('x'.repeat(MARKDOWN_WORKER_MIN_CHARS), { disableWorker: true }), false);

  let port = new FakeMessagePort();
  let client = createWorkerClient({ port });
  let first = requestMarkdownPreparation('first '.repeat(100), { client, key: 'md:k', revision: 1 });
  let second = requestMarkdownPreparation('second '.repeat(100), { client, key: 'md:k', revision: 2 });
  let firstResult = await first;
  assert.deepEqual(firstResult, { stale: true, code: 'stale' });

  let requests = port.sentOfKind('request');
  assert.equal(requests.length, 2);
  let response = createWorkerEnvelope('response', CONTENT_PREP_MARKDOWN_TYPE, {
    html: markdownToHTML('second '.repeat(100)),
    mode: 'rendered',
  }, { id: requests[1].id, key: requests[1].key, revision: requests[1].revision });
  port.emitMessage(response);
  let secondResult = await second;
  assert.equal(secondResult.fallback, false);
  assert.equal(secondResult.html, markdownToHTML('second '.repeat(100)));
  client.terminate();

  let fallbackPort = new FakeMessagePort();
  let fallbackClient = createWorkerClient({ port: fallbackPort });
  let fallbackPromise = requestMarkdownPreparation('**fallback** '.repeat(60), { client: fallbackClient, key: 'md:f', revision: 1 });
  fallbackPort.emitError(new Error('worker down'));
  let fallbackResult = await fallbackPromise;
  assert.equal(fallbackResult.fallback, true);
  assert.equal(fallbackResult.html, markdownToHTML('**fallback** '.repeat(60)));
  assert.equal(fallbackResult.errorCode, 'worker_failed');
  fallbackClient.terminate();
});

function deferred() {
  let resolve;
  let reject;
  let promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function longMarkdown(label, paragraphs = 12) {
  let blocks = [];
  for (let index = 0; index < paragraphs; index += 1)
    blocks.push(`## ${label} ${index}\n\nParagraph **${label}** number ${index} with a [link](https://example.com/${index}).`);
  return blocks.join('\n\n');
}

function markdownFrame(id, text) {
  return {
    id,
    type: 'AgentMessage',
    authorID: 'a1',
    content: { text, status: 'complete' },
  };
}

function makeFrameItem() {
  return document.createElement('kikx-frame-item');
}

async function settle() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

test('an item keeps existing DOM while preparing, ignores stale results, and swaps only children for current results', async () => {
  let requests = [];
  let fakeClient = {
    enabled: true,
    request(type, payload, options) {
      let gate = deferred();
      requests.push({ type, payload, options, gate });
      return gate.promise;
    },
    terminate() {},
  };
  setContentPrepClientFactory(() => fakeClient);

  try {
    let item = makeFrameItem();
    let initialFrame = markdownFrame('m1', 'Short **one**');
    item._appState = {};
    item.updateFrame(initialFrame, {});
    let originalContent = item._contentElement;
    assert.ok(originalContent.querySelector('strong'), 'small text stays synchronous on main');
    assert.equal(requests.length, 0, 'small text never requests the worker');

    let firstLong = markdownFrame('m1', longMarkdown('first'));
    item.updateFrame(firstLong, {});
    assert.equal(item._contentElement, originalContent, 'content element identity is preserved');
    assert.ok(originalContent.textContent.includes('Short'), 'existing content is not cleared while waiting');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].type, CONTENT_PREP_MARKDOWN_TYPE);
    assert.equal(requests[0].payload.mode, 'rendered');
    assert.ok(requests[0].payload.text.includes('first 0'));

    let secondLong = markdownFrame('m1', longMarkdown('second'));
    item.updateFrame(secondLong, {});
    assert.equal(requests.length, 2, 'newer text requests a newer revision');
    assert.ok(requests[1].options.revision > requests[0].options.revision);

    // Late/stale first result arrives after the newer request: ignored, DOM
    // still shows the previous committed content.
    requests[0].gate.resolve({
      html: markdownToHTML(requests[0].payload.text),
      mode: 'rendered',
      fallback: false,
    });
    await settle();
    assert.strictEqual(item._contentElement, originalContent);
    assert.ok(originalContent.textContent.includes('Short'), 'stale worker result must not replace/clear current DOM');

    requests[1].gate.resolve({
      html: markdownToHTML(requests[1].payload.text),
      mode: 'rendered',
      fallback: false,
    });
    await settle();
    assert.strictEqual(item._contentElement, originalContent, 'current result swaps children, not the content node');
    assert.ok(originalContent.textContent.includes('second 0'));
    assert.ok(originalContent.querySelector('strong'));
    assert.equal(originalContent.querySelector('h2')?.textContent, 'second 0');
  } finally {
    setContentPrepClientFactory(null);
    resetContentPrepClient();
  }
});

test('worker failure while preparing an item falls back to the main markdown path', async () => {
  let port = new FakeMessagePort();
  let client = createWorkerClient({ port });
  setContentPrepClientFactory(() => client);

  try {
    let item = makeFrameItem();
    item._appState = {};
    item.updateFrame(markdownFrame('m2', 'Short **base**'), {});
    let content = item._contentElement;
    assert.ok(content.querySelector('strong'));

    let longText = longMarkdown('failure');
    item.updateFrame(markdownFrame('m2', longText), {});
    assert.equal(port.sentOfKind('request').length, 1);
    port.emitError(new Error('worker crashed'));
    await settle();

    assert.strictEqual(item._contentElement, content);
    assert.ok(content.textContent.includes('failure 0'), 'main fallback renders the current markdown');
    assert.ok(content.querySelector('h2')?.textContent === 'failure 0');
    assert.equal(isContentPrepWorkerAvailable(), false, 'failed client reports unavailable');
  } finally {
    setContentPrepClientFactory(null);
    resetContentPrepClient();
  }
});

test('long-markdown page mount stays bounded and matches synchronous fallback output', async () => {
  let text = longMarkdown('measure', 80);
  let expected = markdownToHTML(text);
  let started = performance.now();
  let request = createWorkerEnvelope('request', CONTENT_PREP_MARKDOWN_TYPE, { text, mode: 'rendered' });
  let response = handleContentPrepRequest(request);
  let workerMs = performance.now() - started;
  assert.equal(response.payload.html, expected);

  let host = document.createElement('div');
  let mountStarted = performance.now();
  for (let index = 0; index < 20; index += 1) {
    let element = document.createElement('div');
    element.className = 'kikx-frame__content kikx-markdown';
    element.innerHTML = expected;
    host.appendChild(element);
  }
  let mountMs = performance.now() - mountStarted;
  assert.equal(host.children.length, 20);
  assert.ok(host.querySelector('h2'));
  assert.ok(workerMs < 2000, `worker markdown preparation stayed bounded (${workerMs.toFixed(1)}ms)`);
  assert.ok(mountMs < 2000, `20-frame long-markdown mount stayed bounded (${mountMs.toFixed(1)}ms)`);
});
