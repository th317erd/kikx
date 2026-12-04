'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import {
  AGENT_VISION_LABEL,
  DERIVED_VISION_LABEL,
  PROJECT_VISION,
  PROJECT_VISION_SOURCE,
  resolveBriefVision,
} from '../../../src/core/agents/project-vision.mjs';
import { buildStartBrief } from '../../../src/core/plugins/agent-brief-template.mjs';

// The bug this spec exists for: docs/vision.md states a derive/override rule
// and calls an empty Vision "a defect, not a default", but until now nothing
// in src/ carried the project Vision and buildStartBrief silently omitted the
// line. The doc was prose with no code behind it, and vision-mission-spec.mjs
// pinned the omission. These tests make the document's rule executable.

const HERE = dirname(fileURLToPath(import.meta.url));
const VISION_DOC = resolve(HERE, '../../../docs/vision.md');

const AIM = 'mimics real human thought';
const PROGRESSION = 'constant progression, the constant question asking, the constant projecting';
// The Inbox property: a person works out of one surface, fed by their
// coordinator. Pinned here for the same reason as the aim — the document and the
// executable copy must not disagree about what the project is for.
const INBOX = 'work entirely out of their Inbox';
// Delivery is two gates, not one. "Coordinator-only" alone would still allow an
// entire turn -- reasoning, step list, fluff -- to be dumped into the Inbox, so
// the summary-only gate is pinned separately and in both surfaces.
const SUMMARY_ONLY = 'the summary alone';

test('the derived project Vision names the source document', () => {
  assert.equal(PROJECT_VISION_SOURCE, 'docs/vision.md');
  assert.ok(DERIVED_VISION_LABEL.includes('docs/vision.md'), 'the derived label must name its source');
});

test('the derived Vision and docs/vision.md do not drift apart', () => {
  // Two surfaces carry the same aim. If one changes alone, the brief teaches a
  // model something the document no longer says. This test is the guard.
  let doc = readFileSync(VISION_DOC, 'utf8');
  assert.ok(doc.includes(AIM), 'docs/vision.md must still state the aim');
  assert.match(doc.replace(/\s+/g, ' '), new RegExp(PROGRESSION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.ok(PROJECT_VISION.includes(AIM), 'the code copy must carry the aim');
  assert.match(PROJECT_VISION.replace(/\s+/g, ' '), new RegExp(PROGRESSION.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('the Inbox property is stated in both surfaces', () => {
  let doc = readFileSync(VISION_DOC, 'utf8').replace(/\s+/g, ' ');
  assert.ok(doc.includes(INBOX), 'docs/vision.md must state that a person works out of their Inbox');
  assert.ok(
    PROJECT_VISION.replace(/\s+/g, ' ').includes(INBOX),
    'the executable copy must carry the Inbox property, or a brief teaches less than the document says',
  );
});

test('the Inbox property delivers the summary, not the whole turn', () => {
  let doc = readFileSync(VISION_DOC, 'utf8').replace(/\s+/g, ' ');
  assert.ok(doc.includes(SUMMARY_ONLY), 'docs/vision.md must say only the summary is delivered');
  assert.ok(
    PROJECT_VISION.replace(/\s+/g, ' ').includes(SUMMARY_ONLY),
    'the executable copy must carry the summary-only gate, or a brief teaches the fluff it exists to suppress',
  );
  // Both gates must survive together: a summary relay that any sub-agent can post
  // to is still a feed, and a coordinator-only relay of whole turns is still spam.
  assert.match(doc, /only a coordinator relays into the Inbox/);
});

test('the Inbox property stays honest about what is shipped', () => {
  // The Vision may name unbuilt direction, but not as if it were behaviour:
  // the same section must say it is not yet built, and name the surface that
  // today carries only questions.
  let doc = readFileSync(VISION_DOC, 'utf8').replace(/\s+/g, ' ');
  assert.match(doc, /Not yet built\.[^#]*?Questions\s+from your agents will appear here/);
});

test('an agent Vision overrides the derived one', () => {
  let resolved = resolveBriefVision('Ship the installer for the shop team.');
  assert.equal(resolved.source, 'agent');
  assert.equal(resolved.text, 'Ship the installer for the shop team.');
  assert.equal(resolved.label, AGENT_VISION_LABEL);
});

test('an empty or whitespace-only Vision derives the project Vision', () => {
  for (let value of [ '', '   ', '\n\t ', undefined, null ]) {
    let resolved = resolveBriefVision(value);
    assert.equal(resolved.source, 'project', `value ${JSON.stringify(value)} must derive`);
    assert.equal(resolved.text, PROJECT_VISION);
    assert.equal(resolved.label, DERIVED_VISION_LABEL);
  }
});

test('derive:false still restores the old omit-when-empty behaviour', () => {
  let resolved = resolveBriefVision('', { derive: false });
  assert.equal(resolved.source, 'none');
  assert.equal(resolved.text, '');
});

test('the start brief carries the derived Vision when the agent has none', () => {
  let text = buildStartBrief({
    agent: { behaviorScript: 'SCRIPT x ... END' },
    pluginRegistry: { listPromptSections: () => [] },
  }).text;
  assert.ok(
    text.includes(DERIVED_VISION_LABEL),
    'a brief with no declared Vision must still carry the project Vision',
  );
  assert.ok(text.includes(AIM), 'the derived Vision carries the aim, not just a label');
});

test('the start brief prefers the agent own Vision and never shows the derived one', () => {
  let text = buildStartBrief({
    agent: { behaviorScript: 'SCRIPT x ... END', vision: 'Ship the whole suite.' },
    pluginRegistry: { listPromptSections: () => [] },
  }).text;
  assert.match(text, /Vision \(the whole project\): Ship the whole suite\./);
  assert.ok(!text.includes(DERIVED_VISION_LABEL), 'the override must not be shadowed by the derivation');
  assert.ok(!text.includes(AIM), 'the derived aim must not leak over a declared Vision');
});
