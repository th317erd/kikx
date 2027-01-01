'use strict';

// P2-B: content-prep worker contract for bash token descriptors and large tool
// output JSON formatting, plus tool-card integration timing/parity/fallback.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

import { installDom } from './support/mini-dom.mjs';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { document } = installDom();

const { tokenizeBash } = await import('../../src/client/lib/bash-tokenizer.mjs');
const {
  highlightBashInto,
  highlightBashNodes,
} = await import('../../src/client/components/syntax-highlight.mjs');
const {
  CONTENT_PREP_BASH_TYPE,
  CONTENT_PREP_TOOL_OUTPUT_TYPE,
  formatToolOutputText,
  handleContentPrepRequest,
} = await import('../../src/client/lib/content-prep-service.mjs');
const {
  BASH_WORKER_MIN_CHARS,
  CONTENT_PREP_CACHE_MAX_ENTRIES,
  TOOL_OUTPUT_WORKER_MIN_CHARS,
  clearContentPrepCache,
  contentPrepCacheStats,
  getCachedBashTokens,
  getCachedToolOutputText,
  requestBashPreparation,
  requestToolOutputPreparation,
  resetContentPrepClient,
  setContentPrepClientFactory,
  shouldUseBashWorker,
  shouldUseToolOutputWorker,
} = await import('../../src/client/lib/content-prep-client.mjs');
const { createWorkerClient, createWorkerEnvelope } = await import('../../src/client/lib/worker-client.mjs');
const { FakeMessagePort } = await import('./support/fake-message-port.mjs');
const { ShellToolUse, GenericToolUse } = await import('../../src/client/components/tool-renderers/tool-use-base.mjs');

const BASH_CORPUS = [
  '',
  'echo hello',
  'git commit -m "fix \\"quoted\\"" $HOME ${USER:-x} # note',
  'if [ -f file ]; then\n  npm test -- --timeout 30\nfi',
  'cat <<EOF\n<b>not html</b>\nEOF',
  'printf \'%s\\n\' "a" 42 $1 $@ $? # done',
  'ls -la /tmp\n\nrm -rf "./dir with spaces"',
];

test.after(() => {
  setContentPrepClientFactory(null);
  resetContentPrepClient();
  clearContentPrepCache();
});

test('bash tokenizer descriptors preserve exact text and classes across the corpus', () => {
  for (let text of BASH_CORPUS) {
    let descriptors = tokenizeBash(text);
    assert.equal(descriptors.map((token) => token.text).join(''), text,
      `descriptor text must reconstruct the input for ${JSON.stringify(text)}`);
    let nodes = highlightBashNodes(text, document);
    assert.equal(nodes.map((node) => node.textContent).join(''), text);
    assert.deepEqual(
      nodes.map((node) => node.className || ''),
      descriptors.map((token) => token.className || ''),
      `DOM classes and descriptors must agree for ${JSON.stringify(text)}`,
    );

    let target = document.createElement('code');
    highlightBashInto(target, text);
    assert.equal(target.textContent, text);
    assert.equal(target.querySelector('b'), null, 'HTML in output stays text');
  }
});

test('content-prep bash and tool-output worker contracts match main helpers', () => {
  let code = 'if true; then echo "$HOME" # comment\nfi';
  let bashRequest = createWorkerEnvelope('request', CONTENT_PREP_BASH_TYPE, { text: code }, {
    id: 'b1', key: 'bash:k', revision: 3, epoch: 4, priority: 1,
  });
  let bashResponse = handleContentPrepRequest(bashRequest);
  assert.equal(bashResponse.kind, 'response');
  assert.equal(bashResponse.type, CONTENT_PREP_BASH_TYPE);
  assert.equal(bashResponse.id, 'b1');
  assert.equal(bashResponse.key, 'bash:k');
  assert.equal(bashResponse.revision, 3);
  assert.deepEqual(bashResponse.payload.tokens, tokenizeBash(code));

  let json = JSON.stringify({ items: [ { id: 1, name: 'α' }, { id: 2, nested: { ok: true } } ] });
  let cases = [
    [ '{ "b": 1, "a": [ 1, 2 ] }', 'json' ],
    [ '"decoded string"', 'json' ],
    [ 'null', 'json' ],
    [ '{ broken', 'json' ],
    [ 'not json at all', 'text' ],
  ];
  for (let [ content, format ] of cases) {
    let request = createWorkerEnvelope('request', CONTENT_PREP_TOOL_OUTPUT_TYPE, { content, format }, { id: 't1' });
    let response = handleContentPrepRequest(request);
    assert.equal(response.payload.text, formatToolOutputText(content, format));
  }
  let jsonRequest = createWorkerEnvelope('request', CONTENT_PREP_TOOL_OUTPUT_TYPE, { content: json, format: 'json' }, { id: 't2' });
  let jsonResponse = handleContentPrepRequest(jsonRequest);
  assert.equal(jsonResponse.payload.text, JSON.stringify(JSON.parse(json), null, 2));
  assert.equal(JSON.parse(jsonResponse.payload.text).items[1].nested.ok, true);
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

function makeFakeClient() {
  let requests = [];
  let client = {
    enabled: true,
    request(type, payload, options) {
      let gate = deferred();
      let entry = { type, payload, options, gate };
      requests.push(entry);
      return gate.promise;
    },
    terminate() {},
  };
  return { client, requests };
}

async function settle() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

test('bash/tool helpers request only above threshold, cache bounded results, and handle stale/fallback', async () => {
  assert.equal(shouldUseBashWorker('echo hi'), false);
  assert.equal(shouldUseBashWorker('x'.repeat(BASH_WORKER_MIN_CHARS)), true);
  assert.equal(shouldUseToolOutputWorker('{"a":1}'), false);
  assert.equal(shouldUseToolOutputWorker('x'.repeat(TOOL_OUTPUT_WORKER_MIN_CHARS)), true);

  clearContentPrepCache();
  let port = new FakeMessagePort();
  let client = createWorkerClient({ port });
  let longBash = 'echo "first"\n'.repeat(80);

  let first = requestBashPreparation(longBash, { client, key: 'bash:k', revision: 1 });
  let second = requestBashPreparation(longBash.replaceAll('first', 'second'), { client, key: 'bash:k', revision: 2 });
  assert.deepEqual(await first, { stale: true, code: 'stale' });
  let requests = port.sentOfKind('request');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].type, CONTENT_PREP_BASH_TYPE);
  port.emitMessage(createWorkerEnvelope('response', CONTENT_PREP_BASH_TYPE, {
    tokens: tokenizeBash(requests[1].payload.text),
  }, {
    id: requests[1].id,
    key: requests[1].key,
    revision: requests[1].revision,
  }));
  let secondResult = await second;
  assert.equal(secondResult.fallback, false);
  assert.deepEqual(secondResult.tokens, tokenizeBash(requests[1].payload.text));
  assert.equal(contentPrepCacheStats().entries, 1);
  assert.deepEqual(getCachedBashTokens(requests[1].payload.text), tokenizeBash(requests[1].payload.text));
  let cached = await requestBashPreparation(requests[1].payload.text, { client });
  assert.equal(cached.cached, true);
  assert.equal(port.sentOfKind('request').length, 2, 'cached repeat performs no worker request');
  client.terminate();

  let fallbackPort = new FakeMessagePort();
  let fallbackClient = createWorkerClient({ port: fallbackPort });
  let fallbackPromise = requestToolOutputPreparation('{"z":1}', 'json', {
    client: fallbackClient,
    key: 'tool:k',
    revision: 1,
  });
  fallbackPort.emitError(new Error('worker died'));
  let fallbackResult = await fallbackPromise;
  assert.equal(fallbackResult.fallback, true);
  assert.equal(fallbackResult.errorCode, 'worker_failed');
  assert.equal(fallbackResult.text, '{\n  "z": 1\n}');
  assert.equal(getCachedToolOutputText('{"z":1}', 'json'), null, 'fallback results are not cached as worker hits');
  fallbackClient.terminate();

  clearContentPrepCache();
  let fake = makeFakeClient();
  for (let index = 0; index < CONTENT_PREP_CACHE_MAX_ENTRIES + 6; index += 1) {
    let payload = { content: `{"index":${index}}`, format: 'json' };
    let promise = requestToolOutputPreparation(payload.content, 'json', { client: fake.client });
    let sent = fake.requests[fake.requests.length - 1];
    sent.gate.resolve({ text: formatToolOutputText(payload.content, 'json') });
    await promise;
  }
  let stats = contentPrepCacheStats();
  assert.equal(stats.entries, CONTENT_PREP_CACHE_MAX_ENTRIES, 'worker result cache is bounded');
  assert.ok(stats.chars <= 256 * 1024);
  clearContentPrepCache();
});

function shellFrame(stdout, stderr = '') {
  return {
    id: 'shell-1',
    type: 'ToolResult',
    content: {
      toolName: 'exec',
      phase: 'result',
      status: 'success',
      format: 'json',
      preview: JSON.stringify({ result: { stdout, stderr, exitCode: 0 } }),
    },
  };
}

function jsonToolFrame(value) {
  return {
    id: 'generic-1',
    type: 'ToolResult',
    content: {
      toolName: 'todo-get',
      phase: 'result',
      status: 'success',
      format: 'json',
      preview: JSON.stringify(value),
    },
  };
}

test('ShellToolUse offloads large bash highlighting without replacing the code node', async () => {
  let fake = makeFakeClient();
  setContentPrepClientFactory(() => fake.client);
  try {
    let stdout = 'echo "hello"\n'.repeat(60);
    let element = new ShellToolUse();
    element.state.expanded = true;
    element.updateFrame(shellFrame(stdout), {});

    let codeNode = element.querySelectorAll('code').find((node) => node.textContent === stdout);
    assert.ok(codeNode, 'shell stdout code node is built');
    assert.equal(codeNode.textContent, stdout, 'plain fallback text while worker prepares');
    assert.equal(fake.requests.length, 1);
    assert.equal(fake.requests[0].type, CONTENT_PREP_BASH_TYPE);
    assert.equal(fake.requests[0].payload.text, stdout);

    fake.requests[0].gate.resolve({ tokens: tokenizeBash(stdout) });
    await settle();
    assert.ok(element.contains(codeNode), 'the code node stays mounted');
    assert.equal(codeNode.textContent, stdout);
    assert.ok(codeNode.querySelector('.bash-command'));
    assert.equal(codeNode.querySelectorAll('span').length > 1, true);

    // Cached descriptors apply synchronously on a later render and do not
    // enqueue another worker request.
    element.updateFrame(shellFrame(stdout), {});
    await settle();
    assert.equal(fake.requests.length, 1);
    assert.ok(fake.requests[0].options.key.includes(':bash:stdout'));
  } finally {
    setContentPrepClientFactory(null);
    resetContentPrepClient();
  }
});

test('GenericToolUse offloads large JSON parse/pretty-format and swaps only code text', async () => {
  let fake = makeFakeClient();
  setContentPrepClientFactory(() => fake.client);
  try {
    let value = { items: Array.from({ length: 160 }, (_, index) => ({ index, text: `row ${index}` })) };
    let raw = JSON.stringify(value);
    assert.ok(raw.length >= TOOL_OUTPUT_WORKER_MIN_CHARS);
    let element = new GenericToolUse();
    element.state.expanded = true;
    element.updateFrame(jsonToolFrame(value), {});

    let codeNode = element.querySelectorAll('code')[0];
    assert.ok(codeNode);
    assert.equal(codeNode.textContent, raw, 'raw JSON is shown until the worker formats it');
    assert.equal(fake.requests.length, 1);
    assert.equal(fake.requests[0].type, CONTENT_PREP_TOOL_OUTPUT_TYPE);
    assert.equal(fake.requests[0].payload.content, raw);

    fake.requests[0].gate.resolve({ text: formatToolOutputText(raw, 'json') });
    await settle();
    assert.ok(element.contains(codeNode));
    assert.equal(codeNode.textContent, JSON.stringify(value, null, 2));
    assert.equal(codeNode.querySelector('script'), null);

    element.updateFrame(jsonToolFrame(value), {});
    await settle();
    assert.equal(fake.requests.length, 1, 'cached formatted output skips another worker request');
  } finally {
    setContentPrepClientFactory(null);
    resetContentPrepClient();
  }
});

test('bash and tool-output preparation stay bounded on long inputs and fall back to main helpers', async () => {
  let longBash = 'for i in 1 2 3; do echo "line $i" $HOME; done\n'.repeat(400);
  let started = performance.now();
  let tokens = tokenizeBash(longBash);
  let tokenizeMs = performance.now() - started;
  assert.equal(tokens.map((token) => token.text).join(''), longBash);
  assert.ok(tokenizeMs < 2000, `tokenize stayed bounded (${tokenizeMs.toFixed(1)}ms)`);

  let rawJSON = JSON.stringify({ items: Array.from({ length: 1000 }, (_, index) => ({ index, value: `v${index}` })) });
  let formatStarted = performance.now();
  let formatted = formatToolOutputText(rawJSON, 'json');
  let formatMs = performance.now() - formatStarted;
  assert.equal(JSON.parse(formatted).items.length, 1000);
  assert.ok(formatMs < 2000, `JSON format stayed bounded (${formatMs.toFixed(1)}ms)`);

  let fake = makeFakeClient();
  let bash = requestBashPreparation(longBash, { client: fake.client, forceWorker: true });
  let tool = requestToolOutputPreparation(rawJSON, 'json', { client: fake.client });
  fake.requests[0].gate.resolve({ tokens: tokenizeBash(longBash) });
  fake.requests[1].gate.resolve({ text: formatToolOutputText(rawJSON, 'json') });
  let [ bashResult, toolResult ] = await Promise.all([ bash, tool ]);
  assert.equal(bashResult.tokens.length, tokens.length);
  assert.equal(toolResult.text, formatted);
});
