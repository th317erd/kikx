'use strict';

import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
// The front-page principle: milestones reach the Inbox as the summary alone, so
// the Inbox is the reading surface and the session keeps the archive. Both
// surfaces carried this sentence and NOTHING pinned it: inverting the doc to
// "the archive, not the front page" left the suite 19/19 green (measured
// 2026-12-06T02:46Z). Presence in both surfaces is the minimum this can pin.
const FRONT_PAGE_DOC = 'is the front page, not the archive';
const FRONT_PAGE_CODE = 'the front page is not the archive';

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

test('the Inbox stays the front page, not the archive', () => {
  // Measured gap: this sentence is stated in docs/vision.md and in the
  // executable copy, and no test read either one. Inverting the doc to
  // "The Inbox is the archive, not the front page." left 19/19 green.
  let doc = readFileSync(VISION_DOC, 'utf8').replace(/\s+/g, ' ');
  assert.ok(
    doc.includes(FRONT_PAGE_DOC),
    'docs/vision.md must call the Inbox the front page rather than the archive',
  );
  assert.ok(
    PROJECT_VISION.replace(/\s+/g, ' ').includes(FRONT_PAGE_CODE),
    'the executable copy must carry the front-page principle, or a brief teaches an archive',
  );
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

// ---------------------------------------------------------------------------
// Property 6 — the quiet surface, and the stop where the mind is.
//
// The same reason as the Inbox pins above: the document states a direction and
// the executable copy must not quietly say less. But this property has a second
// failure mode the others do not. It also describes what is NOT built ("the
// composer still carries both controls"), and that description is falsifiable
// against source. A Vision that keeps calling a built thing unbuilt is the
// staleness this document exists to prevent, so one test below reads the
// composer source and flips its expectation the day the description stops being
// true.
//
// Both surface paths are env-overridable ONLY so the red arm of the
// red/green pair can point the SAME assertions at the parent tree. Nothing is
// relaxed when the override is set.
// ---------------------------------------------------------------------------

const QUIET_DOC = process.env.VISION_SPEC_DOC === undefined
  ? VISION_DOC
  : resolve(process.env.VISION_SPEC_DOC);
const QUIET_CODE = process.env.VISION_SPEC_CODE === undefined
  ? { PROJECT_VISION }
  : await import(pathToFileURL(resolve(process.env.VISION_SPEC_CODE)).href);

const NO_SEND = 'no Send button';
const NO_STOP = 'no STOP button';
const ENTER_SENDS = '(Enter sends)';
const HEX_STOP = 'big red hexagonal STOP';
const SCALPEL = 'scalpel';
// The two surfaces word the cascade differently on purpose: the document names
// the mechanism ("every other agent"), the compressed brief names the outcome
// ("the whole team"). Pin each to the phrasing it actually carries.
const CASCADE_DOC = 'stops every other agent automatically';
const CASCADE_CODE = 'stops the whole team';
// The sentinel that marks "the honest status paragraph is present". It moved on
// 2026-12-04 because the composer gained its quiet desktop surface: the old
// phrase ("The composer still carries both controls") was itself the thing that
// stopped being true, and the self-invalidating test below is what caught it.
//
// The sentinel now names only the Send half, because that is the control still
// present. The `hasStop` branch survives as a tripwire: if a composer STOP is
// ever reintroduced, the doc must say so again and name the control.
// One sentinel per control, because the two can be in different states. The
// composer STOP is gone (Vision property 6 moved it onto each brain); the Send
// button is still there on touch viewports. A single combined sentinel could not
// describe that, and would have forced a false sentence in one direction or the
// other.
const UNBUILT = 'STOP is deliberately still beside it';
const UNBUILT_SEND = 'That split rests on an unanswered question';

const COMPOSER = resolve(HERE, '../../../src/client/components/kikx-shell-builders.mjs');

test('the quiet-surface property is stated in both surfaces', () => {
  let doc = readFileSync(QUIET_DOC, 'utf8').replace(/\s+/g, ' ');
  let code = String(QUIET_CODE.PROJECT_VISION).replace(/\s+/g, ' ');
  for (let fact of [ NO_SEND, NO_STOP, ENTER_SENDS ]) {
    assert.ok(doc.includes(fact), `docs/vision.md must state "${fact}"`);
    assert.ok(
      code.includes(fact),
      `the executable copy must carry "${fact}", or a brief teaches a surface the document no longer describes`,
    );
  }
});

test('the quiet-surface property moves STOP onto the brain, not the composer', () => {
  let doc = readFileSync(QUIET_DOC, 'utf8').replace(/\s+/g, ' ');
  let code = String(QUIET_CODE.PROJECT_VISION).replace(/\s+/g, ' ');
  // Where the control lives is the whole point of the property: a big red
  // hexagon on the agent's brain, not a stray button beside the message box.
  assert.ok(doc.includes(HEX_STOP), 'docs/vision.md must place a big red hexagonal STOP on the brain');
  assert.ok(doc.includes(SCALPEL), 'docs/vision.md must state the per-agent/team asymmetry');
  assert.ok(doc.includes(CASCADE_DOC), 'docs/vision.md must state that stopping the coordinator stops the team');
  assert.ok(code.includes(SCALPEL), 'the executable copy must carry the asymmetry, not just the removal');
  assert.ok(code.includes(CASCADE_CODE), 'the executable copy must carry the cascade rule');
});

test('the quiet-surface property stays honest about the composer it describes', () => {
  // Deliberately self-invalidating. While the composer still carries the
  // controls the Vision names, the "Not yet built" paragraph must be there. The
  // day they are removed, this test demands the paragraph disappear. Whoever
  // builds the quiet composer is therefore forced to update the Vision in the
  // same change: the document can neither drift into claiming unbuilt work it
  // shipped, nor claim shipped work it has not built.
  let doc = readFileSync(QUIET_DOC, 'utf8').replace(/\s+/g, ' ');
  // Strip comments before looking for the controls. This sentinel asks "does the
  // composer still BUILD one of these", and a comment is not a build. Reading raw
  // text made the check measure prose: an honest explanatory comment naming the
  // removed class -- exactly the kind a removal should leave behind -- flipped it
  // to "still present" and demanded the Vision claim unbuilt work it had shipped.
  // What remains after stripping is code.
  let composer = readFileSync(COMPOSER, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  // Send is identified by a class only the COMPOSER ever put on a control.
  // A bare `kikx-send-button` would be the wrong probe here: the magic-link
  // button in the same file is `class('kikx-send-button')('Send link')`, an
  // unrelated submit control in the sign-in form. Probing the shared class made
  // this sentinel report "the composer still carries Send" when the composer had
  // none, which is a false positive that would have forced the Vision to keep a
  // stale claim. These two tokens were composer-exclusive.
  let hasSend = composer.includes('kikx-composer__actions')
    || composer.includes('kikx-send-button--touch');
  let hasStop = composer.includes('buildStopControl');
  let saysUnbuilt = doc.includes(UNBUILT);

  let saysSendUnbuilt = doc.includes(UNBUILT_SEND);

  // Per-control, because the two are now in different states and a single
  // combined sentence could only ever be true of one of them.
  if (hasStop) {
    assert.ok(saysUnbuilt, 'the composer still carries a STOP, so docs/vision.md must keep saying so');
    assert.ok(doc.includes('buildStopControl'), 'the honesty note must name the control it refers to');
  } else {
    // Stronger than the old else-branch: the sentence must be GONE, and the doc
    // must not merely avoid the sentinel while still claiming a composer STOP.
    assert.ok(!saysUnbuilt, 'the composer no longer carries a STOP, so docs/vision.md must stop saying it does');
    assert.ok(!doc.includes('buildStopControl'), 'the doc must not name a control that no longer exists');
  }

  if (hasSend)
    assert.ok(saysSendUnbuilt, 'the composer still carries a Send control, so docs/vision.md must keep naming it');
  else
    assert.ok(!saysSendUnbuilt, 'the composer no longer carries Send, so docs/vision.md must stop naming it');
});

test('the quiet-surface property and the Inbox property do not contradict', () => {
  // A quiet composer that swallows updates would make the Inbox unusable, and
  // an Inbox that floods the surface would undo the quiet. Both are pinned
  // together so a later change cannot satisfy one by breaking the other.
  let doc = readFileSync(QUIET_DOC, 'utf8').replace(/\s+/g, ' ');
  assert.ok(doc.includes(INBOX), 'the Inbox property must survive the quiet-surface addition');
  assert.ok(doc.includes(SUMMARY_ONLY), 'the summary-only gate must survive the quiet-surface addition');
});

// ---------------------------------------------------------------------------
// The Vision is the map; the Mission is the quest log.
//
// This closes a defect in the document's own banner. It described itself as
// stating "direction and purpose, not shipped capability", which reads as a
// licence to stay vague -- and a Vision that may omit whatever is inconvenient
// is not a blueprint anything can be built against. The standing definition is
// the opposite: the Vision is the entire end goal, fully described, because it
// is the map; the Mission is the part of that map being worked on right now.
// "Fully" never meant implementation detail -- it means the destination is not
// left partly unstated. These pins make that doctrine executable so the banner
// cannot drift back into excuse-shaped prose, and so the placement invariant
// below (a detail of the finished product) is not re-decided wrongly by the next
// implementer.
// ---------------------------------------------------------------------------

const MAP = '**the map**';
const QUEST = '**the quest**';
const DESTINATION = 'the Vision changes when the *destination* changes';
const NO_EXCUSE = 'not shipped capability';
const OPENS_UP = 'opens **upward**, not downward';
const ABOVE_BRAIN = 'stays above the brain';
const OPENS_UP_CODE = 'opens upward, never downward';

test('the Vision describes itself as a map, not as a disclaimer', () => {
  let raw = readFileSync(QUIET_DOC, 'utf8');
  let doc = raw.replace(/\s+/g, ' ');
  // The old banner. Its removal is the fix, so its return must fail loudly.
  assert.ok(
    !doc.includes(NO_EXCUSE),
    'docs/vision.md must not state that it covers direction and purpose rather than shipped capability -- the Vision is the whole end goal, fully described',
  );
  assert.ok(doc.includes(MAP), 'docs/vision.md must name the Vision as the map');
  assert.ok(doc.includes(QUEST), 'docs/vision.md must name the Mission as the quest');
  assert.ok(
    doc.includes(DESTINATION),
    'docs/vision.md must state what separates the two: the Vision changes when the destination changes, the Mission when the focus does',
  );
  // And the same doctrine must reach the model, or an agent brief teaches the
  // old vagueness even though the document was corrected.
  let code = String(QUIET_CODE.PROJECT_VISION).replace(/\s+/g, ' ');
  assert.ok(code.includes('the map'), 'the executable copy must carry the map/quest distinction');
  assert.ok(code.includes('the quest'), 'the executable copy must name the Mission as the quest');
});

test('the brain window placement is decided in the Vision, not per implementer', () => {
  // Owner-reported defect, fixed and deployed: the window opened downward and
  // covered the composer. It is a property of the finished product, so the map
  // states it -- otherwise the next person to touch the panel re-derives it and
  // gets the same answer the user already rejected.
  let doc = readFileSync(QUIET_DOC, 'utf8').replace(/\s+/g, ' ');
  let code = String(QUIET_CODE.PROJECT_VISION).replace(/\s+/g, ' ');
  assert.ok(doc.includes(OPENS_UP), 'docs/vision.md must state the window opens upward');
  assert.ok(doc.includes(ABOVE_BRAIN), 'docs/vision.md must state the window clears the brain');
  assert.ok(code.includes(OPENS_UP_CODE), 'the executable copy must carry the upward-placement rule');
});

// ---------------------------------------------------------------------------
// Property 7: working memory. Added when the owner supplied the context-rot
// research. The Vision must carry it because the *posture* towards context is a
// property of the finished system, not a tuning constant someone may quietly
// raise again — the constant is pinned in frame-context-builder-spec.mjs, and
// the reason for it is pinned here.
// ---------------------------------------------------------------------------

const MEMORY_DOC = 'stays small enough to think in';
const MEMORY_FULL_HURTS = 'a full context hurts';
const MEMORY_THIRD = 'roughly a third of the window';
const MEMORY_LOSSY = 'forgets at the right moment';
const MEMORY_CODE = 'small, curated memory rather than a full context';
const MEMORY_CODE_LOSSY = 'forgets at the right moment';

test('the working-memory property is stated in both surfaces', () => {
  let doc = readFileSync(QUIET_DOC, 'utf8').replace(/\s+/g, ' ');
  let code = String(QUIET_CODE.PROJECT_VISION).replace(/\s+/g, ' ');

  assert.ok(doc.includes(MEMORY_DOC), 'docs/vision.md must name the working-memory property');
  assert.ok(
    doc.includes(MEMORY_FULL_HURTS),
    'docs/vision.md must state the research finding plainly: a full context hurts',
  );
  assert.ok(
    doc.includes(MEMORY_THIRD),
    'docs/vision.md must state the working target, or the number floats free of the doctrine',
  );
  assert.ok(code.includes(MEMORY_CODE), 'the executable copy must carry the small-memory posture');
  assert.ok(
    code.includes(MEMORY_CODE_LOSSY),
    'the executable copy must carry the discrimination: right moment vs arbitrary moment',
  );
});

test('the Vision says the memory property is only partly built', () => {
  // Same discipline as property 5 and 6: a Vision that claims a shipped
  // capability it does not have is the failure mode this project keeps hitting.
  let doc = readFileSync(QUIET_DOC, 'utf8').replace(/\s+/g, ' ');
  assert.ok(
    doc.includes('Partly built, and the hard half is the untested half'),
    'docs/vision.md must not present the memory property as done',
  );
  assert.ok(
    doc.includes('no cooldown against re-compacting immediately'),
    'docs/vision.md must name the re-compaction hazard, not hide it',
  );
});

test('condition 8 names which memory answers, so it cannot pass on raw frames', () => {
  // The map's completion condition must not conflate two different claims:
  //   (a) nothing is destroyed  — pre-boundary frames stay in storage (BUILT,
  //       pinned behaviourally in spec/core/compaction/frame-context-builder-spec.mjs)
  //   (b) nothing needed is lost from the small memory the agent works in
  //       (UNMEASURED)
  // Without (a) and (b) stated separately, condition 8 passes by reading the raw
  // frames — which are retained by design — and proves nothing about the summary.
  let doc = readFileSync(QUIET_DOC, 'utf8').replace(/\s+/g, ' ');
  assert.ok(
    doc.includes('nothing is destroyed'),
    'condition 8 must name retention as its own claim',
  );
  assert.ok(
    doc.includes('nothing needed is lost from the small memory'),
    'condition 8 must name the summary-keeps-what-matters claim separately',
  );
  assert.ok(
    doc.includes('that answer may not be produced by reading the raw frames'),
    'condition 8 must forbid raw frames as the evidence for the summary claim',
  );
  assert.ok(
    doc.includes('The first is built and pinned; the second is unmeasured'),
    'condition 8 must state plainly which half exists',
  );
});

// ---------------------------------------------------------------------------
// The guard made TOTAL, not sampled.
//
// Every other pin in this file names a sentence it expects and asserts it is
// present. That catches a sentence being DELETED or INVERTED. It cannot catch a
// property being ADDED to docs/vision.md alone, because an unpinned property has
// no sentence for any pin to look for -- the suite stays green while the brief
// teaches the seven properties it knew about.
//
// Measured before choosing the shape: all seven property TITLES are absent from
// the executable copy, because PROJECT_VISION is a compression of the document
// rather than a restatement of its headings. So "the code must repeat each
// title" is false by construction and would be red for a non-defect. What IS
// structural is the SET of properties: the document declares its own size (the
// section heading says "Seven"), and each property is a numbered paragraph.
//
// So the invariant pinned here is the set, not the prose:
//   - the document's numbered properties are exactly DECLARED_PROPERTIES,
//     same numbers, same order, no gaps, no additions;
//   - the section heading's own count agrees with the number of declarations.
//
// Adding an eighth property to the document alone therefore fails until someone
// writes it down here -- and writing it down is the prompt to ask whether the
// brief should carry it. That is the smallest honest unit of "total".
// ---------------------------------------------------------------------------

const DECLARED_PROPERTIES = [
  'Progression — work that continues.',
  'Question asking — direction that is negotiated, not assumed.',
  'Projecting — planning into the unbuilt.',
  'Legibility under all three.',
  'A place for the human to stand — the Inbox.',
  'A quiet surface, and the stop where the mind is.',
  'A working memory that stays small enough to think in.',
];

function numberedProperties(doc) {
  // A property is a paragraph opening `**N. Title.**` at the start of a line.
  // Reading by shape rather than by a hand-typed list is what lets this notice
  // an addition: nothing here enumerates what it expects to find.
  return [...doc.matchAll(/^\*\*([0-9]+)\. (.+?)\*\*/gm)].map(m => ({ n: Number(m[1]), title: m[2].trim() }));
}

test('every property the Vision carries is declared, in order, with no gaps', () => {
  let doc = readFileSync(QUIET_DOC, 'utf8');
  let found = numberedProperties(doc);
  assert.ok(found.length > 0, 'the document must declare its properties in a shape this guard can read');

  let declared = DECLARED_PROPERTIES.map((title, index) => ({ n: index + 1, title }));
  assert.deepEqual(
    found.map(p => p.n),
    declared.map(p => p.n),
    'docs/vision.md must number its properties 1..N with no gaps; a gap or a skip means one was removed without this list being updated',
  );
  assert.deepEqual(
    found.map(p => p.title),
    declared.map(p => p.title),
    'docs/vision.md carries a property DECLARED_PROPERTIES does not name (or names differently). A property added to the document alone reaches no brief, so the suite must refuse it until the brief and its pins are considered',
  );
});

test('the section heading count agrees with the properties actually declared', () => {
  // The heading says "Seven properties the aim implies". A count in prose drifts
  // the moment a property is added, and a reader trusts it.
  let doc = readFileSync(QUIET_DOC, 'utf8');
  let heading = doc.match(/^## .*?\bproperties the aim implies\s*$/m);
  assert.ok(heading, 'docs/vision.md must keep a properties section heading this guard can read');
  let words = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7,
                eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
  let spelled = heading[0].match(/\b([A-Za-z]+)\b(?= properties)/);
  let count = numberedProperties(doc).length;
  if (spelled && words[spelled[1].toLowerCase()] !== undefined) {
    assert.equal(
      words[spelled[1].toLowerCase()],
      count,
      `the heading says "${spelled[1]}" but the document declares ${count} properties`,
    );
  }
  assert.equal(count, DECLARED_PROPERTIES.length, 'the declared list and the document must agree in size');
});
