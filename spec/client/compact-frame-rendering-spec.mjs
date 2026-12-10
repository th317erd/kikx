'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

import { installDom } from './support/mini-dom.mjs';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);

const { document, registry: customElements } = installDom();

class RecordingTool extends HTMLElement {
  constructor() {
    super();
    this.frames = [];
  }

  updateFrame(frame) {
    this.frames.push(frame);
  }
}

class RecordingReadFileTool extends RecordingTool {}
class RecordingShellTool extends RecordingTool {}

class RecordingCompaction extends HTMLElement {
  constructor() {
    super();
    this.frames = [];
  }

  updateFrame(frame) {
    this.frames.push(frame);
  }
}

class StubSessionCard extends HTMLElement {
  update(values) {
    this.values = values;
  }
}

customElements.define('kikx-read-file-use', RecordingReadFileTool);
customElements.define('kikx-shell-tool-use', RecordingShellTool);
customElements.define('kikx-compaction-frame', RecordingCompaction);
customElements.define('kikx-session-card', StubSessionCard);

const { KikxFrameItem } = await import('../../src/client/components/kikx-frame-item.mjs');

function frameItem() {
  return document.createElement('kikx-frame-item');
}

function toolState(toolName, tagName) {
  return {
    clientToolComponentsByName: {
      [toolName]: { tagName },
    },
  };
}

function compactDetails(item) {
  return item.querySelector('details.kikx-frame__compact');
}

function summaryDescription(item) {
  return item.querySelector('.kikx-frame__compact-description').textContent;
}

function summaryIcon(item) {
  let icon = item.querySelector('.kikx-frame__compact-icon');
  return icon?.dataset.icon || icon?.textContent || '';
}

function headerStatus(item) {
  return item.querySelector('.kikx-frame__meta-status-label')?.textContent || '';
}

function expandCompact(item) {
  let details = compactDetails(item);
  details.setAttribute('open', '');
  details.open = true;
  details.dispatchEvent(new Event('toggle'));
  return details;
}

function collapseCompact(item) {
  let details = compactDetails(item);
  details.removeAttribute('open');
  details.open = false;
  details.dispatchEvent(new Event('toggle'));
  return details;
}

// Owner ruling (annotated screenshot, ask 3 of 4): a frame may expand ONLY on
// (1) a message-titlebar click, (2) the Expand quick-action, (3) the Details
// marker. A compact frame's <summary> is the row's status TEXT, and a browser
// toggles a <details> from a press anywhere inside its <summary> as a DEFAULT
// ACTION -- a handler cannot decline a default action by returning early, only
// by cancelling the event.
//
// This presses REAL nodes in the rendered compact row and reads the real
// `defaultPrevented` flag, rather than calling the predicate that decides
// whether to cancel. A test of the predicate passed with the cancel call
// deleted, so it proved nothing; this one fails in that case.
function pressFrom(item, node, { detail = 1 } = {}) {
  // `detail` is load-bearing, not decoration. A real MOUSE press reports
  // `detail >= 1`; a KEYBOARD activation (Enter/Space on a focused summary)
  // reports `detail === 0` and targets the summary itself rather than a child.
  // `new Event('click')` defaults to 0, so a helper that omitted this modelled a
  // keypress while every call site claimed to model a click -- and the guard
  // under test cancels exactly one of those. Measured in Chromium, not assumed.
  // The fixture exposes `Event`, not `MouseEvent`, so `detail` is assigned
  // directly -- it is the property the rule reads, and the value is what makes
  // the press a mouse press (>=1) or a keyboard activation (0).
  let event = new Event('click', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'detail', { configurable: true, value: detail });
  Object.defineProperty(event, 'target', { configurable: true, value: node });
  item._onCompactClick(event);
  return event;
}

test('only the titlebar, the Expand quick-action and the Details marker may expand a compact frame', () => {
  let item = frameItem();
  item.updateFrame({
    id: 'read-press',
    type: 'ReadFileToolFrame',
    content: {
      toolName: 'read-file',
      phase: 'result',
      status: 'success',
      input: { path: '/tmp/notes.txt' },
    },
  }, toolState('read-file', 'kikx-read-file-use'));

  let details = compactDetails(item);
  let summary = details.querySelector('summary');
  assert.ok(summary, 'the compact row is a native summary');
  assert.equal(Boolean(details.open), false, 'the row starts closed');

  // (1) The row's status TEXT: the browser would toggle the summary here, so the
  // handler must cancel it. This is the fourth way in that the owner ruled out.
  let description = summary.querySelector('.kikx-frame__compact-description');
  assert.ok(description, 'the row text is present');
  let textPress = pressFrom(item, description);
  assert.equal(textPress.defaultPrevented, true,
    'a press on the row text must be cancelled, or the status line becomes a fourth way to expand');
  assert.equal(Boolean(details.open), false, 'a press on the row text must not expand the frame');

  // (3) The Details marker lives inside the same <summary> and works BY the
  // default action, so it must NOT be cancelled -- cancelling it would delete
  // one of the three sanctioned triggers.
  let marker = summary.querySelector('.kikx-details-control');
  assert.ok(marker, 'the compact row carries a Details marker');
  let markerPress = pressFrom(item, marker);
  assert.equal(markerPress.defaultPrevented, false,
    'the Details marker must not be cancelled: the browser default action is how it expands');

  // (2) The titlebar is the sanctioned header click. It toggles explicitly.
  let meta = item.querySelector('.kikx-frame__meta');
  assert.ok(meta, 'the frame carries a titlebar');
  let headerPress = pressFrom(item, meta);
  assert.equal(headerPress.defaultPrevented, false, 'a titlebar press is a sanctioned trigger');
  assert.equal(Boolean(details.open), true, 'a titlebar press expands the frame');

  // KEYBOARD. Measured in Chromium: Enter or Space on a focused summary emits a
  // click whose target IS the summary (not one of its children) and whose
  // `detail` is 0. On a non-minimized frame the summary is the ONLY focusable
  // toggle, so a guard that cancelled this would leave every compact frame
  // unexpandable without a mouse. The first version of this guard did exactly
  // that; this assertion is what catches it coming back.
  let textOnSummary = pressFrom(item, summary, { detail: 0 });
  assert.equal(textOnSummary.defaultPrevented, false,
    'keyboard activation of the summary must not be cancelled: it is the only focusable way in');

  // The body is message content: never a toggle, and nothing to cancel.
  let body = details.querySelector('.kikx-frame__compact-body');
  assert.ok(body, 'the disclosure has a body');
  let bodyPress = pressFrom(item, body);
  assert.equal(bodyPress.defaultPrevented, false, 'the body inherits no toggle, so nothing is cancelled');
  assert.equal(Boolean(details.open), true, 'a press in the body leaves the frame as it was');
});

test('a successful read-file frame renders one compact line with the existing tool card in its body', () => {
  let item = frameItem();
  let state = toolState('read-file', 'kikx-read-file-use');
  let frame = {
    id: 'read-1',
    type: 'ReadFileToolFrame',
    content: {
      toolName: 'read-file',
      phase: 'result',
      status: 'success',
      input: { path: '/tmp/notes.txt' },
    },
  };

  item.updateFrame(frame, state);

  assert.ok(item.classList.contains('kikx-frame--compact'));
  assert.ok(item.classList.contains('kikx-frame--status-success'));
  assert.equal(item.dataset.frameStatus, 'success');
  assert.equal(item.dataset.toolName, 'read-file', 'the frame exposes its tool type for colour mapping');

  let details = compactDetails(item);
  assert.ok(details, 'the frame must use the native details disclosure');
  assert.equal(summaryDescription(item), '<- Read file /tmp/notes.txt');
  assert.equal(headerStatus(item), 'Read File');
  assert.equal(summaryIcon(item), 'eyeball');

  let summary = details.querySelector('summary');
  assert.equal(summary.querySelector('.kikx-frame__compact-icon'), null, 'the icon now lives in the header');
  assert.ok(item.querySelector('.kikx-frame__meta-status .kikx-frame__compact-icon'), 'the header carries the status icon');

  let body = details.querySelector('.kikx-frame__compact-body');
  assert.ok(body, 'the disclosure must have a body');
  assert.equal(body.querySelector('kikx-read-file-use'), null, 'closed frames must not build the details DOM');
  assert.ok(item.querySelector('.kikx-frame__meta'), 'the metadata header must stay visible on the frame');

  expandCompact(item);
  assert.equal(details.open, true, 'the native disclosure owns expansion');
  assert.ok(body.querySelector('kikx-read-file-use'), 'expanding builds the tool card');

  collapseCompact(item);
  assert.equal(body.querySelector('kikx-read-file-use'), null, 'collapsing removes the details DOM again');
});

test('a re-rendered tool frame keeps its disclosure and recolors red on failure', () => {
  let item = frameItem();
  let state = toolState('read-file', 'kikx-read-file-use');
  let success = {
    id: 'read-1',
    type: 'ReadFileToolFrame',
    content: { toolName: 'read-file', phase: 'result', status: 'success', input: { path: '/tmp/notes.txt' } },
  };

  item.updateFrame(success, state);
  let details = expandCompact(item);
  let tool = item.querySelector('kikx-read-file-use');

  let failed = {
    ...success,
    content: { ...success.content, status: 'error' },
  };
  item.updateFrame(failed, state);

  assert.equal(compactDetails(item), details, 'a same-key frame update must not replace the disclosure');
  assert.equal(item.querySelector('kikx-read-file-use'), tool, 'the tool card must be reconciled in place');
  assert.equal(tool.frames.length, 2, 'the tool card must receive the updated frame');
  assert.ok(item.classList.contains('kikx-frame--status-error'));
  assert.equal(item.classList.contains('kikx-frame--status-success'), false);
  assert.equal(item.dataset.frameStatus, 'error');
});

test('noisy tool frames default to minimized, while read/write frames stay revealed', () => {
  let item = frameItem();
  item.updateFrame({
    id: 'read-revealed',
    type: 'ReadFileToolFrame',
    content: { toolName: 'read-file', phase: 'result', status: 'success', input: { path: '/tmp/notes.txt' } },
  }, toolState('read-file', 'kikx-read-file-use'));
  assert.equal(item.classList.contains('kikx-frame--minimized'), false);

  item.updateFrame({
    id: 'shell-minimized',
    type: 'ShellToolFrame',
    content: { toolName: 'exec', phase: 'result', status: 'success', input: { command: 'ls /tmp' } },
  }, toolState('exec', 'kikx-shell-tool-use'));
  assert.ok(item.classList.contains('kikx-frame--minimized'));
  assert.equal(item.querySelector('.kikx-frame__meta')?.getAttribute('role'), 'button');

  item.connectedCallback();
  item.querySelector('.kikx-frame__meta').dispatchEvent(new Event('click', { bubbles: true }));
  assert.equal(item.classList.contains('kikx-frame--minimized'), false);
  assert.equal(item.querySelector('.kikx-frame__meta')?.getAttribute('role'), null);

  let details = item.querySelector('details.kikx-frame__compact');
  details.open = true;
  details.dispatchEvent(new Event('toggle'));
  details.open = false;
  details.dispatchEvent(new Event('toggle'));
  assert.ok(item.classList.contains('kikx-frame--minimized'), 'collapsing an expanded noisy tool returns to header-only');
  assert.equal(item.querySelector('.kikx-frame__meta')?.getAttribute('role'), 'button');
});

test('exec uses a neutral compact line and switches from neutral to green', () => {
  let item = frameItem();
  let state = toolState('exec', 'kikx-shell-tool-use');
  let running = {
    id: 'exec-1',
    type: 'ShellToolFrame',
    content: {
      toolName: 'exec',
      phase: 'call',
      status: 'running',
      input: { command: 'ls /tmp' },
    },
  };

  item.updateFrame(running, state);

  assert.ok(item.classList.contains('kikx-frame--status-running'));
  assert.equal(summaryDescription(item), '');
  assert.equal(headerStatus(item), 'ls');
  assert.equal(item.querySelector('.kikx-frame__compact-description code'), null);
  assert.equal(item.querySelector('.kikx-frame__compact-command-code').textContent, 'ls /tmp');
  assert.equal(summaryIcon(item), 'gear');

  item.updateFrame({
    ...running,
    type: 'ToolResult',
    content: { ...running.content, phase: 'result', status: 'success' },
  }, state);

  assert.ok(item.classList.contains('kikx-frame--status-success'));
  assert.equal(item.dataset.frameStatus, 'success');
  assert.equal(summaryDescription(item), '');
  assert.equal(headerStatus(item), 'ls');
  assert.equal(item.querySelector('.kikx-frame__compact-command-code').textContent, 'ls /tmp');
});

test('the frame metadata never renders the frame type in the upper-right', () => {
  let item = frameItem();
  item.updateFrame({
    id: 'exec-meta',
    type: 'ShellToolFrame',
    authorType: 'tool',
    authorID: 'exec',
    authorDisplayName: 'exec',
    content: { toolName: 'exec', phase: 'result', status: 'success', input: { command: 'ls /tmp' } },
  }, toolState('exec', 'kikx-shell-tool-use'));

  assert.equal(item.querySelector('.kikx-frame__secondary'), null);
  assert.doesNotMatch(item.querySelector('.kikx-frame__meta-status-label')?.textContent || '', /ShellToolFrame/);
});

test('communication frames keep the normal meta and content layout', () => {
  let item = frameItem();
  item.updateFrame({ id: 'agent-1', type: 'AgentMessage', content: { text: 'hello' } }, {});

  assert.equal(item.classList.contains('kikx-frame--compact'), false);
  assert.equal(compactDetails(item), null);
  assert.ok(item.querySelector('.kikx-frame__meta'));
  assert.match(item.textContent, /hello/);
});

test('an end-turn report collapses to its short summary and expands to details', () => {
  let item = frameItem();
  item.updateFrame({
    id: 'turn-report-1',
    type: 'AgentMessage',
    authorType: 'agent',
    authorID: 'agent_1',
    content: {
      status: 'complete',
      summary: '- **Synced** the `main` branch.\n- Ran the focused spec.',
      text: 'Full evidence:\n\n| Step | Result |\n| --- | --- |\n| fetch | clean |',
      turnReport: true,
    },
  }, {});

  assert.equal(item.classList.contains('kikx-frame--compact'), true);
  let summary = item.querySelector('.kikx-frame__compact-description');
  assert.equal(summary.querySelectorAll('li').length, 2);
  assert.equal(summary.querySelector('strong').textContent, 'Synced');
  assert.equal(summary.querySelector('code').textContent, 'main');
  assert.doesNotMatch(summary.textContent, /\*\*|`/);
  assert.equal(headerStatus(item), 'Message');
  let details = compactDetails(item);
  assert.ok(details);
  assert.equal(details.querySelector('.kikx-frame__compact-body').textContent, '', 'collapsed reports must not build the long body');

  expandCompact(item);
  assert.match(details.querySelector('.kikx-frame__compact-body').textContent, /Full evidence/);
  assert.match(details.querySelector('.kikx-frame__compact-body').textContent, /fetch/);
});

test('a tool result with a session reference keeps the sub-session card intact', () => {
  let item = frameItem();
  let frame = {
    id: 'session-create-1',
    type: 'ToolResult',
    content: {
      toolName: 'session-create',
      phase: 'result',
      status: 'success',
      references: [ { type: 'session', id: 'session_child', title: 'Child', heads: [] } ],
    },
  };

  item.updateFrame(frame, {});

  assert.equal(item.classList.contains('kikx-frame--compact'), false);
  assert.equal(compactDetails(item), null);
  assert.ok(item.querySelector('kikx-sub-session-frame'));
});

test('compaction wraps its existing component instead of reimplementing it', () => {
  let item = frameItem();
  let state = {
    clientFrameComponentsByType: {
      CompactionFrame: { tagName: 'kikx-compaction-frame' },
    },
  };
  let frame = {
    id: 'compact-1',
    type: 'CompactionFrame',
    content: { status: 'complete', frameCount: 2 },
  };

  item.updateFrame(frame, state);

  assert.ok(item.classList.contains('kikx-frame--compact'));
  assert.ok(item.classList.contains('kikx-frame--status-success'));
  assert.equal(summaryDescription(item), 'Compaction complete (2 frames)');

  expandCompact(item);
  let compaction = item.querySelector('kikx-compaction-frame');
  assert.ok(compaction, 'the dedicated compaction component must still render');
  assert.equal(compaction.frames.length, 1);
});

test('clicking expanded compact content or a pre scroll area does not collapse it', () => {
  let item = frameItem();
  let frame = {
    id: 'compact-click-1',
    type: 'CompactionFrame',
    content: { status: 'complete', frameCount: 2, summary: 'A long compacted memory summary.' },
  };

  item.updateFrame(frame, {});
  let details = expandCompact(item);
  assert.equal(details.open, true);

  item._onCompactClick({
    target: {
      closest(selector) {
        return selector.includes('.kikx-frame__compact-body') ? {} : null;
      },
    },
  });
  assert.equal(details.open, true, 'content interaction must not toggle the disclosure');

  item._onCompactClick({
    target: {
      closest(selector) {
        return selector.includes('pre') ? {} : null;
      },
    },
  });
  assert.equal(details.open, true, 'pre scroll interaction must not toggle the disclosure');
});

test('a press inside a NESTED disclosure in the compact body opens that fold and is not cancelled', () => {
  // A compact frame's content is built into the compact BODY, not beside it:
  // `_ensureCompactContent` sets `_contentParent = this._compactView.body`.
  // Tool cards carry their own Arguments/Output `<details>`
  // (tool-use-base.mjs renderArgumentsDetails/renderResultDetails), so a nested
  // <summary> genuinely sits inside the row's <details>.
  //
  // A guard that cancels a press inside ANY summary would therefore make every
  // nested tool fold unopenable by mouse -- collateral damage to a disclosure
  // the owner never asked to change. Only the row's OWN summary may be
  // cancelled; the nearest enclosing summary decides.
  let item = frameItem();
  item.updateFrame({
    id: 'read-nested-fold',
    type: 'ReadFileToolFrame',
    content: {
      toolName: 'read-file',
      phase: 'result',
      status: 'success',
      input: { path: '/tmp/notes.txt' },
    },
  }, toolState('read-file', 'kikx-read-file-use'));

  let body = item.querySelector('.kikx-frame__compact-body');
  assert.ok(body, 'the compact row has a body');

  // The same markup `renderArgumentsDetails()` builds, placed where the tool
  // card lands once the row is expanded.
  let nested = document.createElement('details');
  nested.className = 'kikx-tool-card__details';
  let nestedSummary = document.createElement('summary');
  nestedSummary.appendChild(document.createTextNode('Arguments'));
  nested.appendChild(nestedSummary);
  body.appendChild(nested);

  let nestedPress = pressFrom(item, nestedSummary);
  assert.equal(nestedPress.defaultPrevented, false,
    'a press on a nested Arguments summary opens THAT fold: it is not a fourth way into the frame');
});
