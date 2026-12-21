'use strict';

// The animated emotion CHARACTER replaces the shaking brain.
//
// Owner contract (verbatim intent): the character is driven by the agent's
// reported mood, it PERSISTS between turns showing the last mood, it flips to
// 'sleeping' at end of turn, and the next progress frame wakes it again. Hover
// popup and its STOP must keep working throughout.
//
// Why this is a spec and not a screenshot: every requirement above is a fact
// about which state id the panel is asked to render for a given frame history,
// and that is exactly the part that fails silently. A sprite that renders
// beautifully while showing the wrong mood passes a screenshot.
//
// The sprite SHEET is generated, not drawn by hand: emotion-tiles.png is keyed
// from the chroma-key green at prep time (see scripts/prep-emotion-sprites.mjs)
// and the crop rects come from the pipeline manifest, never from a hardcoded
// 128. Two assertions below pin that provenance so a future hand-edit of the
// sheet cannot silently desynchronise it from the registry.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';

import { installDom } from './support/mini-dom.mjs';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);

const { document } = installDom();

const { KikxThinkingRack } = await import('../../src/client/components/kikx-thinking-rack.mjs');
const { KikxThinkingPanel } = await import('../../src/client/components/kikx-thinking-panel.mjs');
const { EMOTION_STATES, mapEmotionForMood } = await import('../../src/shared/emotion-states.mjs');
const sprite = await import('../../src/client/lib/emotion-sprite.mjs');
const spriteData = await import('../../src/client/lib/emotion-sprite-data.mjs');

const CSS = readFileSync(new URL('../../src/client/styles/app-agents-teams.css', import.meta.url), 'utf8');

const SESSION_ID = 'session_emotion';

// ---------------------------------------------------------------------------
// Frame fixtures. Shapes mirror what the server actually persists:
// AgentProgress carries authorID + {mood,moodWord} (agent-self-tools.mjs
// recordAgentProgress), a turn report is AgentMessage{turnReport:true} or an
// EndTurnToolFrame.
// ---------------------------------------------------------------------------
function progress(agentID, mood, moodWord, extra = {}) {
  return {
    id: `${agentID}:progress:${mood}:${moodWord}:${Math.random()}`,
    type: 'AgentProgress',
    sessionID: SESSION_ID,
    authorType: 'agent',
    authorID: agentID,
    content: { text: 'working', mood, moodWord, ...extra },
  };
}

function turnReport(agentID) {
  return {
    id: `${agentID}:report`,
    type: 'AgentMessage',
    sessionID: SESSION_ID,
    authorType: 'agent',
    authorID: agentID,
    content: { status: 'complete', turnReport: true, text: 'done' },
  };
}

function endTurnFrame(agentID) {
  return {
    id: `${agentID}:endturn`,
    type: 'EndTurnToolFrame',
    sessionID: SESSION_ID,
    authorType: 'agent',
    authorID: agentID,
    content: { turnReport: true, text: 'done' },
  };
}

function buildRack(frames = []) {
  let rack = document.createElement('kikx-thinking-rack');
  assert.ok(rack instanceof KikxThinkingRack,
    'mini-dom must construct the real rack; a stub would make every assertion vacuous');
  let app = {
    _state: {
      selectedSessionID: SESSION_ID,
      framesBySessionID: { [SESSION_ID]: frames },
    },
    _thinking: { order: [], byResponse: new Map(), agentByResponse: new Map() },
    querySelector() { return null; },
    _requestRender() {},
  };
  rack.configure({ app });
  document.body.appendChild(rack);
  return { rack, app };
}

function panelFor(rack, agentID) {
  return [ ...rack.querySelectorAll('kikx-thinking-panel') ]
    .find((panel) => panel.dataset.thinkingId === agentID) || null;
}

// The sprite element is what the person sees; reading its applied state is the
// only way to know WHICH cell of the sheet is on screen.
function renderedEmotion(panel) {
  if (!panel)
    return null;
  let node = panel.querySelector('.kikx-thinking-brain__sprite');
  return node ? node.dataset.emotion || '' : null;
}

// ---------------------------------------------------------------------------
// 1. The swap itself
// ---------------------------------------------------------------------------

test('the shaking brain icon is replaced by the emotion character sprite', () => {
  let { rack } = buildRack([ progress('agent_A', 1, 'Happy') ]);
  rack.update([ { id: 'agent_A', agentID: 'agent_A', sessionID: SESSION_ID, name: 'Alpha', text: 'x' } ]);

  let panel = panelFor(rack, 'agent_A');
  assert.ok(panel, 'the rack still builds one panel per agent');

  let button = panel.querySelector('.kikx-thinking-brain');
  assert.ok(button, 'the panel keeps its single affordance element (hover/STOP wiring lives here)');
  assert.equal(button.querySelector('svg'), null,
    'the brain SVG is gone: an SVG glyph cannot show a mood, which is the whole point of the swap');
  assert.ok(button.querySelector('.kikx-thinking-brain__sprite'),
    'the character sprite occupies the affordance');
});

test('the sprite carries the CSS the sheet needs, and no chroma-key green can leak', () => {
  let rule = CSS.slice(CSS.indexOf('.kikx-thinking-brain__sprite'));
  rule = rule.slice(0, rule.indexOf('}'));
  assert.match(rule, /background-repeat:\s*no-repeat/,
    'without no-repeat the neighbouring cells tile into the cell and the character shows fragments of other moods');
  assert.match(rule, /(width|height):/,
    'the sprite needs a positive box or background-position percentages resolve to nothing');
  // The key is removed at PREP time. Keying in the browser (mix-blend-mode /
  // mask) is what this line forbids: it is unreliable against anti-aliased
  // glyph edges and would tint the character green at small sizes.
  assert.doesNotMatch(rule, /mix-blend-mode|mask-image/,
    'the transparent key must be baked into the asset at prep time, not approximated in CSS');
});

// ---------------------------------------------------------------------------
// 2. Mood drives the character
// ---------------------------------------------------------------------------

test('a progress frame with mood:1 + Happy renders the happy character', () => {
  let { rack } = buildRack([ progress('agent_A', 1, 'Happy') ]);
  rack.update([ { id: 'agent_A', agentID: 'agent_A', sessionID: SESSION_ID, name: 'Alpha', text: 'x' } ]);

  assert.equal(renderedEmotion(panelFor(rack, 'agent_A')), 'happy',
    'the mood the agent reported is the character the person sees');
});

test('moodWord drives the character, and an unusable frame falls back to thinking', () => {
  // The registry's precedence (emotion-states.mjs mapEmotionForMood): a known
  // word wins; an UNKNOWN word falls through to the numeric mood; with neither
  // usable, the centred default. Asserted here against the mapping function
  // itself so this spec cannot quietly disagree with the registry.
  let { rack } = buildRack([
    progress('agent_A', 2, 'Ecstatic'),   // unknown word → numeric mood 2
    progress('agent_B', -1, 'Cranky'),    // known alias → grumpy
    progress('agent_C', undefined, 'nonexistentword'), // nothing usable
  ]);
  rack.update([
    { id: 'agent_A', agentID: 'agent_A', sessionID: SESSION_ID, name: 'Alpha', text: 'x' },
    { id: 'agent_B', agentID: 'agent_B', sessionID: SESSION_ID, name: 'Beta', text: 'y' },
    { id: 'agent_C', agentID: 'agent_C', sessionID: SESSION_ID, name: 'Gamma', text: 'z' },
  ]);

  assert.equal(renderedEmotion(panelFor(rack, 'agent_A')),
    mapEmotionForMood({ mood: 2, moodWord: 'Ecstatic' }),
    'an unmapped word must not invent a cell; it defers to the numeric mood');
  assert.equal(renderedEmotion(panelFor(rack, 'agent_B')), 'grumpy',
    'a mapped word such as Cranky resolves through the registry');
  assert.equal(renderedEmotion(panelFor(rack, 'agent_C')), 'thinking',
    'with neither a usable word nor a mood, the character shows the default face');
});

test('each agent renders its own mood, never a shared one', () => {
  let { rack } = buildRack([
    progress('agent_A', 2, 'Elated'),
    progress('agent_B', -2, 'Stressed'),
  ]);
  rack.update([
    { id: 'agent_A', agentID: 'agent_A', sessionID: SESSION_ID, name: 'Alpha', text: 'x' },
    { id: 'agent_B', agentID: 'agent_B', sessionID: SESSION_ID, name: 'Beta', text: 'y' },
  ]);

  let a = renderedEmotion(panelFor(rack, 'agent_A'));
  let b = renderedEmotion(panelFor(rack, 'agent_B'));
  assert.notEqual(a, b, 'two agents with different moods must not share one face');
});

// ---------------------------------------------------------------------------
// 3. Persistence — the part that a live-only buffer cannot do
// ---------------------------------------------------------------------------

test('the character persists between turns showing the last mood after the turn ends', () => {
  let { rack } = buildRack([ progress('agent_A', 2, 'Elated'), turnReport('agent_A') ]);

  // No live thinking at all: the buffer is empty because the turn finished.
  rack.update([]);

  let panel = panelFor(rack, 'agent_A');
  assert.ok(panel, 'the character must NOT vanish at end of turn — it has to persist between turns');
  assert.equal(renderedEmotion(panel), 'sleeping',
    'turn end flips the character to sleeping, so an idle agent reads as asleep rather than as still working');
  assert.equal(rack.hidden, false, 'the rack stays on screen while a character is asleep in it');
});

test('the next progress frame flips the sleeping character back awake', () => {
  let frames = [ progress('agent_A', 2, 'Elated'), turnReport('agent_A') ];
  let { rack, app } = buildRack(frames);

  rack.update([]);
  assert.equal(renderedEmotion(panelFor(rack, 'agent_A')), 'sleeping', 'precondition: the character is asleep');

  // A new turn's progress frame lands in the session's frames.
  frames.push(progress('agent_A', 0, 'Meh'));
  rack.update([ { id: 'agent_A', agentID: 'agent_A', sessionID: SESSION_ID, name: 'Alpha', text: 'y' } ]);

  assert.equal(renderedEmotion(panelFor(rack, 'agent_A')), 'meh',
    'a new mood must wake the character and show that mood — a character stuck asleep is worse than no character');
  assert.equal(app._state.selectedSessionID, SESSION_ID);
});

test('a turn end after a live mood does not leave the character awake', () => {
  // The end-turn frame itself carries the turn report; a report can inherit the
  // last update's mood, and inheriting it must not keep the character awake.
  let { rack } = buildRack([ progress('agent_A', 1, 'Happy'), endTurnFrame('agent_A') ]);
  rack.update([]);

  assert.equal(renderedEmotion(panelFor(rack, 'agent_A')), 'sleeping',
    'EndTurnToolFrame is turn end, whatever mood its own content carries');
});

test('a final message without a mood does not reset the character to thinking', () => {
  let { rack } = buildRack([
    progress('agent_A', 2, 'Elated'),
    { id: 'a1', type: 'AgentMessage', sessionID: SESSION_ID, authorID: 'agent_A', content: { status: 'complete', text: 'final answer' } },
  ]);
  rack.update([]);

  assert.equal(renderedEmotion(panelFor(rack, 'agent_A')), mapEmotionForMood({ moodWord: 'Elated' }),
    'a plain closing message carries no mood, so the last known mood must survive it');
});

test('an agent with no mood history shows the default face, not a blank panel', () => {
  let { rack } = buildRack([]);
  rack.update([ { id: 'agent_C', agentID: 'agent_C', sessionID: SESSION_ID, name: 'Gamma', text: 'z' } ]);

  assert.equal(renderedEmotion(panelFor(rack, 'agent_C')), mapEmotionForMood({}),
    'a thinking agent with no reported mood yet still needs a face to show');
});

test('frames for another session never put a character in this rack', () => {
  let { rack } = buildRack([
    { id: 'x', type: 'AgentProgress', sessionID: 'other_session', authorID: 'agent_X', content: { mood: 1, moodWord: 'Happy' } },
  ]);
  rack.update([]);

  assert.equal([ ...rack.querySelectorAll('kikx-thinking-panel') ].length, 0,
    'another session\'s agents must not appear here');
  assert.equal(rack.hidden, true, 'with nothing to show, the rack hides');
});

// ---------------------------------------------------------------------------
// 4. Hover + STOP survive the swap
// ---------------------------------------------------------------------------

test('hover and STOP still work on the character', async () => {
  let { rack } = buildRack([ progress('agent_A', 1, 'Happy') ]);
  rack.update([ { id: 'agent_A', agentID: 'agent_A', sessionID: SESSION_ID, name: 'Alpha', text: 'reading the map' } ]);

  let panel = panelFor(rack, 'agent_A');
  if (!panel._tip)
    panel.connectedCallback();

  let targets = [];
  panel.configure({ onStop: async (target) => { targets.push(target); return { count: 1 }; } });

  panel._positionTip();
  assert.equal(panel._tip.hidden, false, 'hovering the character still opens its window');
  assert.ok(panel._tip.querySelector('.kikx-thinking-tip__line'),
    'the window still shows the live thinking text');

  await panel._stopAgent();
  assert.deepEqual(targets, [ 'agent_A' ],
    'the STOP still names the agent whose character it belongs to — never the whole team');
});

// ---------------------------------------------------------------------------
// 5. Provenance of the sheet: generated from the registry, not hand-edited
// ---------------------------------------------------------------------------

test('the sprite sheet data covers exactly the registry, with manifest crop rects', () => {
  let registryIDs = EMOTION_STATES.map((state) => state.id).sort();
  let sheetIDs = Object.keys(spriteData.EMOTION_CELLS).sort();

  assert.deepEqual(sheetIDs, registryIDs,
    'the sheet must index exactly the registry ids; a state with no cell renders as an empty character');

  for (let state of EMOTION_STATES) {
    let cell = spriteData.EMOTION_CELLS[state.id];
    assert.equal(cell.x, state.col * spriteData.EMOTION_CELL_SIZE,
      `${state.id}: the crop x must come from the manifest cell, not a hardcoded size`);
    assert.equal(cell.y, state.row * spriteData.EMOTION_CELL_SIZE,
      `${state.id}: the crop y must come from the manifest cell`);
  }
});

test('every state resolves to a background-position inside the sheet', () => {
  for (let state of EMOTION_STATES) {
    let style = sprite.emotionSpriteStyle(state.id);
    assert.ok(style, `${state.id} must have a sprite style`);
    assert.match(style.backgroundImage, /emotion-tiles\.png/,
      'the sheet is served from the client assets route');
    let position = style.backgroundPosition || '';
    assert.match(position, /^-?\d/,
      `${state.id}: background-position must be a resolved offset, got "${position}"`);
    assert.doesNotMatch(position, /NaN|undefined/,
      `${state.id}: a malformed offset paints a fragment of a neighbouring mood`);
  }
});

test('an unknown state id falls back instead of painting an empty box', () => {
  let style = sprite.emotionSpriteStyle('not_a_state');
  let fallback = sprite.emotionSpriteStyle(mapEmotionForMood({}));
  assert.deepEqual(style, fallback,
    'an unknown id must fall back to the default face rather than an empty character');
});
