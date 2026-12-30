'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

import { installDom } from './support/mini-dom.mjs';

// The client component reaches browser-only modules through /vendor/... imports
// in aeor-ui.mjs. Redirect those to local stand-ins before loading it.
register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);

const { document, registry: customElements } = installDom();

// Pre-empt the real session card (a heavy preview renderer) so the sub-session
// frame can mount against a recording stub.
class StubSessionCard extends HTMLElement {
  constructor() {
    super();
    this.updates = [];
  }

  update(values) {
    this.updates.push(values);
  }
}
customElements.define('kikx-session-card', StubSessionCard);

// A recording custom frame component so the item's reuse path is observable.
class RecordingFrame extends HTMLElement {
  constructor() {
    super();
    this.frames = [];
    this.appStates = [];
  }

  updateFrame(frame, appState) {
    this.frames.push(frame);
    this.appStates.push(appState);
  }
}
customElements.define('kikx-recording-frame', RecordingFrame);

await import('../../src/client/components/kikx-frame-item.mjs');

function frameItem() {
  return document.createElement('kikx-frame-item');
}

function expandCompact(item) {
  let details = item.querySelector('details.kikx-frame__compact');
  details.setAttribute('open', '');
  details.open = true;
  details.dispatchEvent(new Event('toggle'));
}

function typingFrame(overrides = {}) {
  return {
    id: 'frame-typing',
    type: 'BeginTyping',
    authorID: 'agent-1',
    content: { agentName: 'Agent One', thinkingText: 'first thought' },
    ...overrides,
  };
}

function thinkingFrame(overrides = {}) {
  return {
    id: 'frame-thinking',
    type: 'AgentThinking',
    content: { text: 'thinking one' },
    ...overrides,
  };
}

test('BeginTyping keeps the same typing-indicator element across frame objects', () => {
  let item = frameItem();
  let state = {};

  item.updateFrame(typingFrame(), state);
  let first = item.querySelector('kikx-typing-indicator');
  assert.ok(first, 'the first render must create a typing indicator');

  item.updateFrame(typingFrame({
    content: { agentName: 'Agent Two', thinkingText: 'second thought' },
  }), state);

  let second = item.querySelector('kikx-typing-indicator');
  assert.equal(second, first, 'a new frame object for the same logical frame must not rebuild the indicator');
  assert.equal(second.agentName, 'Agent Two', 'the indicator must reflect the newest agent name');
  assert.equal(second.thinkingText, 'second thought', 'the indicator must reflect the newest thinking text');
});

test('an unchanged typing indicator value does not rewrite its text nodes', () => {
  let item = frameItem();
  let state = {};

  item.updateFrame(typingFrame(), state);
  let indicator = item.querySelector('kikx-typing-indicator');
  let thinkingSpan = indicator.querySelector('.kikx-typing-indicator__thinking span');
  let nameSpan = indicator.querySelector('.kikx-typing-indicator__name');
  let dotSpan = indicator.querySelector('.kikx-typing-indicator__dots span');
  let thinkingTextNode = thinkingSpan.firstChild;
  let nameTextNode = nameSpan.firstChild;
  let dotTextNode = dotSpan.firstChild;

  item.updateFrame(typingFrame(), state);

  let second = item.querySelector('kikx-typing-indicator');
  assert.equal(second, indicator, 'the indicator must be reused before its text can be compared');
  assert.equal(second.querySelector('.kikx-typing-indicator__thinking span'), thinkingSpan);
  assert.equal(thinkingSpan.firstChild, thinkingTextNode, 'unchanged marquee text must not be rewritten');
  assert.equal(nameSpan.firstChild, nameTextNode, 'unchanged agent name must not be rewritten');
  assert.equal(dotSpan.firstChild, dotTextNode, 'the animated dots must never be touched');
});

test('AgentThinking keeps its content element while the text updates', () => {
  let item = frameItem();
  let state = {};

  item.updateFrame(thinkingFrame(), state);
  let first = item.querySelector('.kikx-frame__thinking');
  assert.ok(first, 'the first render must create the thinking content element');

  item.updateFrame(thinkingFrame({ content: { text: 'thinking two' } }), state);

  let second = item.querySelector('.kikx-frame__thinking');
  assert.equal(second, first, 'the content element must be reconciled in place');
  assert.equal(second.textContent, 'thinking two', 'the reconciled element must show the newest text');
});

test('AgentMessageDelta keeps its stream container while the delta updates', () => {
  let item = frameItem();
  let state = {};

  item.updateFrame({ id: 'frame-delta', type: 'AgentMessageDelta', content: { text: 'Hel' } }, state);
  let first = item.querySelector('.kikx-frame__content.kikx-frame__stream');
  assert.ok(first, 'the first render must create the stream container');

  item.updateFrame({ id: 'frame-delta', type: 'AgentMessageDelta', content: { text: 'Hello' } }, state);
  let second = item.querySelector('.kikx-frame__content.kikx-frame__stream');
  assert.equal(second, first, 'the stream container must be reconciled in place');
  assert.equal(second.textContent, 'Hello');
});

test('changing the frame id rebuilds the item instead of reusing the subtree', () => {
  let item = frameItem();
  let state = {};

  item.updateFrame(thinkingFrame(), state);
  let first = item.querySelector('.kikx-frame__thinking');

  item.updateFrame(thinkingFrame({ id: 'frame-thinking-moved' }), state);
  let second = item.querySelector('.kikx-frame__thinking');

  assert.ok(second);
  assert.notEqual(second, first, 'a different frame id is a different logical frame and must rebuild');
});

test('changing the frame type rebuilds the item', () => {
  let item = frameItem();
  let state = {};

  item.updateFrame(typingFrame(), state);
  assert.ok(item.querySelector('kikx-typing-indicator'));

  item.updateFrame(thinkingFrame({ id: 'frame-typing' }), state);

  assert.equal(item.querySelector('kikx-typing-indicator'), null, 'the old indicator must be discarded');
  assert.ok(item.querySelector('.kikx-frame__thinking'), 'the new frame type must render');
});

test('a new app-state object identity does not force a rebuild', () => {
  let item = frameItem();
  let frame = thinkingFrame();

  item.updateFrame(frame, {});
  let first = item.querySelector('.kikx-frame__thinking');

  item.updateFrame(frame, {});
  let second = item.querySelector('.kikx-frame__thinking');

  assert.equal(second, first, 'app-state identity must not replace unchanged frame content');
});

test('an in-place update neither runs nor duplicates bindings on reused nodes', () => {
  let item = frameItem();
  let state = {};

  item.updateFrame(thinkingFrame(), state);
  let content = item.querySelector('.kikx-frame__thinking');
  let cleaned = 0;
  content.__bindings = [ () => { cleaned++; } ];

  item.updateFrame(thinkingFrame({ content: { text: 'next' } }), state);

  assert.equal(item.querySelector('.kikx-frame__thinking'), content);
  assert.equal(cleaned, 0, 'a reused node must not have its bindings cleaned');
  assert.equal(content.__bindings.length, 1, 'a reused node must not accumulate duplicate bindings');
});

test('a rebuild cleans up and drops bindings from discarded nodes', () => {
  let item = frameItem();
  let state = {};

  item.updateFrame(thinkingFrame(), state);
  let content = item.querySelector('.kikx-frame__thinking');
  let cleaned = 0;
  content.__bindings = [ () => { cleaned++; } ];

  item.updateFrame(thinkingFrame({ id: 'frame-thinking-moved' }), state);

  assert.equal(cleaned, 1, 'discarding a node must run its bindings cleanup');
  assert.deepEqual(content.__bindings, [], 'discarded nodes must have their bindings cleared');
});

test('a custom frame component is reused and receives subsequent frames', () => {
  let item = frameItem();
  let state = {
    clientFrameComponentsByType: {
      CustomThing: { tagName: 'kikx-recording-frame' },
    },
  };
  let frame = { id: 'frame-custom', type: 'CustomThing', content: { text: 'one' } };

  item.updateFrame(frame, state);
  let first = item.querySelector('kikx-recording-frame');
  assert.ok(first);

  let next = { id: 'frame-custom', type: 'CustomThing', content: { text: 'two' } };
  item.updateFrame(next, state);
  let second = item.querySelector('kikx-recording-frame');

  assert.equal(second, first, 'the same custom tag must be reused');
  assert.equal(first.frames.length, 2, 'the reused component must receive the update');
  assert.equal(first.frames[1], next, 'the reused component must receive the newest frame');
});

test('mood-bearing progress and continuation frames expose their mood band', () => {
  let item = frameItem();
  item.updateFrame({ id: 'progress-mood', type: 'AgentProgress', content: { text: 'Working', mood: -2.25 } }, {});
  assert.equal(item.dataset.moodBand, 'bad');

  item.updateFrame({ id: 'agent-mood', type: 'AgentMessage', content: { text: 'Continuing', mood: 2.25 } }, {});
  assert.equal(item.dataset.moodBand, 'good');

  item.updateFrame({ id: 'agent-final', type: 'AgentMessage', content: { text: 'Done' } }, {});
  assert.equal(item.hasAttribute('data-mood-band'), false);
});

test('AgentMessage headers carry the Message title and chat icon', () => {
  let item = frameItem();
  item.updateFrame({
    id: 'agent-message',
    type: 'AgentMessage',
    content: { text: 'hello', status: 'complete' },
  }, {});

  assert.equal(item.querySelector('.kikx-frame__meta-status-label')?.textContent, 'Message');
  assert.equal(item.querySelector('.kikx-frame__meta-status .kikx-frame__compact-icon svg')?.getAttribute('data-icon'), 'chat');

  item.updateFrame({ id: 'user-message', type: 'UserMessage', content: { text: 'hello' } }, {});
  assert.equal(item.querySelector('.kikx-frame__meta-status-label')?.textContent, 'Message');
  assert.equal(item.querySelector('.kikx-frame__meta-status .kikx-frame__compact-icon svg')?.getAttribute('data-icon'), 'chat');

  item.updateFrame({ id: 'progress-elated', type: 'AgentProgress', content: { text: 'Working', mood: 2.2, moodWord: 'Elated' } }, {});
  assert.equal(item.querySelector('.kikx-frame__meta-status-label')?.textContent, 'Elated');

  item.updateFrame({ id: 'progress-legacy', type: 'AgentProgress', content: { text: 'Working' } }, {});
  assert.equal(item.querySelector('.kikx-frame__meta-status-label')?.textContent, 'Message');
});

test('a sub-session card is reused and receives subsequent frames', () => {
  let item = frameItem();
  let state = {};
  let frame = {
    id: 'frame-sub',
    type: 'ToolResult',
    content: {
      references: [ { type: 'session', id: 'session-1', title: 'Child', heads: [] } ],
    },
  };

  item.updateFrame(frame, state);
  let first = item.querySelector('kikx-sub-session-frame');
  assert.ok(first);

  item.updateFrame({ ...frame, content: { ...frame.content, preview: 'updated' } }, state);
  let second = item.querySelector('kikx-sub-session-frame');

  assert.equal(second, first, 'the sub-session frame element must be reused');
});

test('an embedded child-session card uses preview data and refreshes from live frames', () => {
  let item = frameItem();
  let frame = {
    id: 'frame-sub-refresh',
    type: 'ToolResult',
    content: {
      references: [ {
        type: 'session',
        id: 'session-child',
        title: 'Child',
        messageCount: 0,
        updatedAt: null,
        heads: [],
      } ],
    },
  };
  let previewSession = {
    id: 'session-child',
    title: 'Child',
    messageCount: 3,
    updatedAt: 1781035260000000,
  };
  let state = {
    sessionPreviewsByID: {
      'session-child': {
        sessionID: 'session-child',
        session: previewSession,
        heads: [ { id: 'preview-head' } ],
      },
    },
  };

  item.updateFrame(frame, state);
  let subSession = item.querySelector('kikx-sub-session-frame');
  let card = subSession.querySelector('kikx-session-card');
  let initial = card.updates.at(-1);
  assert.equal(initial.session.messageCount, 3, 'the preview repairs the stale zero in the reference');
  assert.deepEqual(initial.heads.map((head) => head.id), [ 'preview-head' ]);

  let liveFrames = [ 1, 2, 3, 4, 5, 6, 7 ].map((index) => ({ id: `live-${index}` }));
  subSession.refreshFromState({ ...state, framesBySessionID: { 'session-child': liveFrames } }, 'session-child');
  let refreshed = card.updates.at(-1);
  assert.deepEqual(
    refreshed.heads.map((head) => head.id),
    [ 'live-2', 'live-3', 'live-4', 'live-5', 'live-6', 'live-7' ],
    'live child frames replace the stale preview heads',
  );

  let before = card.updates.length;
  subSession.refreshFromState({ ...state, framesBySessionID: { other: liveFrames } }, 'other-session');
  assert.equal(card.updates.length, before, 'unrelated child events do not repaint the card');
});

test('a ToolCall to ToolResult type change rebuilds without stale content', () => {
  let item = frameItem();
  let state = {};

  item.updateFrame(
    { id: 'frame-tool', type: 'ToolCall', content: { toolName: 'Bash', text: 'ran the old call' } },
    state,
  );
  assert.equal(item.querySelector('p'), null, 'a collapsed compact frame must not build its details');
  expandCompact(item);
  let first = item.querySelector('p');
  assert.ok(first, 'the tool call must render a content element after expansion');
  assert.match(first.textContent, /ran the old call/);

  item.updateFrame(
    { id: 'frame-tool', type: 'ToolResult', content: { toolName: 'Bash', text: 'showed the new result' } },
    state,
  );
  expandCompact(item);
  let second = item.querySelector('p');

  assert.notEqual(second, first, 'a frame type change is a new logical frame and must rebuild');
  assert.match(second.textContent, /showed the new result/, 'the rebuilt element must show the result');
  assert.doesNotMatch(item.textContent, /ran the old call/, 'stale tool-call content must not survive');
});

test('a UserMessage renders markdown emphasis, strikethrough and code', () => {
  let item = frameItem();
  item.updateFrame({
    id: 'user-markdown',
    type: 'UserMessage',
    content: { text: '*testing* _user_ ~~sweat~~ **too** much, __italic__ and `code`' },
  }, {});

  let content = item.querySelector('.kikx-user-message__text.kikx-markdown');
  assert.ok(content, 'user messages use the markdown renderer');
  assert.ok(item.querySelector('.kikx-user-message__prompt'), 'user messages expose the sent-prompt disclosure');
  assert.equal(content.querySelector('em')?.textContent, 'testing');
  assert.equal(content.querySelector('del')?.textContent, 'sweat');
  assert.equal(content.querySelector('strong')?.textContent, 'too');
  assert.equal(content.querySelector('code')?.textContent, 'code');
  assert.doesNotMatch(content.textContent, /\*\*|~~|__/);
});

test('identical markdown keeps its rendered children while changed text rebuilds them', () => {
  let item = frameItem();
  let state = {};
  let frame = { id: 'frame-md', type: 'AgentMessage', content: { text: 'hello world' } };

  item.updateFrame(frame, state);
  let content = item.querySelector('.kikx-frame__content.kikx-markdown');
  assert.ok(content, 'the markdown container must render');
  let child = content.firstChild;
  assert.ok(child, 'the markdown must render inner children');

  item.updateFrame({ ...frame, content: { text: 'hello world' } }, state);
  assert.equal(item.querySelector('.kikx-frame__content.kikx-markdown'), content);
  assert.equal(content.firstChild, child, 'an unchanged markdown body must not rebuild its children');

  item.updateFrame({ ...frame, content: { text: 'changed world' } }, state);
  assert.equal(item.querySelector('.kikx-frame__content.kikx-markdown'), content);
  assert.notEqual(content.firstChild, child, 'changed markdown must rebuild its children');
  assert.match(content.textContent, /changed world/);
});


test('every frame carries an invisible hover target and the quote quick action', () => {
  let item = frameItem();
  item.updateFrame({ id: 'quote-frame', type: 'UserMessage', content: { text: 'quote me' } }, {});
  item.dispatchEvent(new Event('mouseenter'));

  assert.ok(item.querySelector('.kikx-frame__hover-target'));
  let quote = item.querySelector('.kikx-frame__quick-action--quote');
  assert.ok(quote);
  assert.equal(quote.getAttribute('aria-label'), 'Quote frame');
  assert.ok(quote.querySelector('svg'));
});


test('every frame carries its CSS class name for debug mode', () => {
  let item = frameItem();
  item.updateFrame({ id: 'debug-class', type: 'AgentMessage', content: { text: 'hello' } }, {});

  assert.equal(item.querySelector('.kikx-frame__debug-class').textContent, 'kikx-frame--AgentMessage');
});
