'use strict';

// RENDER-MUTATE CAMPAIGN — batch 9 (owner order: every component, every
// mutation): System Settings at the FULL-render level — the email input's
// typed state across paints (its own comment says rebuilds restore draft →
// store; now the guarantee is test-enforced) and section switching.
//
// Assertion discipline (learned batch 9): NEVER hand a DOM node to
// assert.equal — node:test's failure reporter inspects `actual` and a
// mini-dom node's circular/lazy graph never terminates (the whole file reads
// as a mysterious "cancelled" hang). Identity checks are `ok(a === b)` so a
// failure carries only a boolean.

import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);
const { installDom } = await import('./support/mini-dom.mjs');
installDom();

const { makeShellHarness } = await import('./render-mutate-shell-harness.mjs');

function messageFrame(id) {
  return {
    id, type: 'AgentMessage', sessionID: 's1', order: Number(id.replace(/\D/g, '')) || 1,
    content: { text: 'body' }, read_at: 0, hidden: false, deleted: false,
  };
}

function emailInput(h) {
  return h.query('.kikx-settings-email__field input') || h.query('input[type="email"]');
}

// Type like a user: property + input event so the section's setDraft listener
// runs — a bare `.value =` never leaves the node and proves nothing.
function type(node, text) {
  node.value = text;
  node.dispatchEvent({ type: 'input', bubbles: true });
}

test('batch9: the Email section input keeps its typed VALUE across full renders', async () => {
  const h = await makeShellHarness({ frames: [messageFrame('f1')], view: 'settings' });
  h.kikxState.settingsSection = 'Email';
  await h.render();

  const input = emailInput(h);
  assert.ok(input, 'precondition: the Email section rendered its input');
  input.value = '';            // start from the built-in attribute value
  type(input, 'typed@example.com');

  await h.render();                     // THE mutation (any unrelated repaint)

  const after = emailInput(h);
  assert.ok(after, 'the Email input is still mounted after an unrelated repaint');
  assert.equal(after.value, 'typed@example.com', 'typed value survives the paint');
});

test('batch9: switching sections replaces the section body (allowed) and follows state', async () => {
  const h = await makeShellHarness({ frames: [messageFrame('f1')], view: 'settings' });
  h.kikxState.settingsSection = 'Email';
  await h.render();
  assert.ok(emailInput(h), 'precondition: Email section present');

  // THE mutation: the state-driven section switch
  h.kikxState.settingsSection = 'Plugins';
  await h.render();

  assert.ok(emailInput(h) === null, 'the Email section left with its state');
  const body = h.query('.kikx-settings-plugins, .kikx-settings__plugins, kikx-settings-plugins-section')
    || [...(h.mount.querySelectorAll('.kikx-settings-panel, .kikx-settings__panel, main *') || [])]
      .find((n) => String(n.className || '').includes('plugin'));
  assert.ok(Boolean(body), 'the Plugins section body rendered after the switch');
});
