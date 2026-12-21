'use strict';

// REACHABILITY: proves the emotion character is actually driven by production
// code, not only by a hand-built fixture in emotion-character-spec.mjs.
//
// The failure this guards against is the one that looks like success: a rack
// that renders the correct character in a unit test whose app object was
// assembled by the test itself, while the real event path never hands it the
// frame. So this drives the genuine production flush —
//
//   frame.phantom runtime event
//     → flushFrameRuntimeEvents (kikx-runtime-events.mjs)
//       → upsertFrames into app._state.framesBySessionID
//       → syncThinkingRack (kikx-frame-scroll.mjs:264)
//         → KikxThinkingRack.update()
//           → emotionStateForAgent over the persisted frames
//             → panel.setEmotionStateID → sprite
//
// and asserts the character that lands on screen. Every link above is real code
// except the two stubs the existing rack specs also use (querySelector returning
// the rack, and the flush callback), which are the documented seams a headless
// DOM cannot provide.
//
// The second test is the one that matters for the owner's contract: an agent
// whose turn has ENDED must still have a character, asleep. That is exactly the
// case a live-buffer-driven rack cannot serve, so it is the case that proves the
// persistence wiring is doing its job rather than merely not crashing.

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

import { installDom } from './support/mini-dom.mjs';

register(new URL('./support/frame-item-loader.mjs', import.meta.url).href, import.meta.url);

const { document } = installDom();

const { queueFrameRuntimeEvent, flushFrameRuntimeEvents } =
  await import('../../src/client/components/kikx-runtime-events.mjs');
const { createThinkingBuffer } = await import('../../src/client/state/thinking-state.mjs');
const { KikxThinkingRack } = await import('../../src/client/components/kikx-thinking-rack.mjs');
// The real repaint entry point production uses from the thread sync.
const { syncThinkingRack } = await import('../../src/client/components/kikx-frame-scroll.mjs');

const SESSION_ID = 'session_reach';

function buildApp(rack) {
  return {
    _state: {
      selectedSessionID: SESSION_ID,
      frameFilters: {},
      sessionSearch: '',
      framesBySessionID: {},
    },
    _thinking: createThinkingBuffer(),
    _pendingFrameRuntimeEvents: [],
    _syncFrameThread() {},
    // syncFrameThreadBody (kikx-frame-scroll.mjs:302) calls syncThinkingRack on
    // every thread sync. That is the route a NON-live frame such as AgentProgress
    // takes to the rack: unlike BeginTyping it never joins `thinkingSessions`, so
    // the runtime-events repaint loop alone would never reach the rack. Stubbing
    // this to a no-op is what hid the wiring during the first run of this spec.
    _syncFrameThreadBound: null,
    _schedulePreviewRefresh() {},
    _requestRender() {},
    querySelector(selector) {
      return selector === 'kikx-thinking-rack' ? rack : null;
    },
    _flushFrameRuntimeEvents: null,
  };
}

function runtimeEvent(frame) {
  return {
    type: 'frame.phantom',
    sessionID: SESSION_ID,
    frame: { sessionID: SESSION_ID, ...frame },
  };
}

function progressFrame({ id, agentID, mood, moodWord }) {
  return {
    id,
    type: 'AgentProgress',
    authorType: 'agent',
    authorID: agentID,
    authorDisplayName: agentID,
    content: { text: 'working', mood, moodWord, status: 'progress' },
  };
}

function emotionShown(rack, agentID) {
  let panel = [ ...rack.querySelectorAll('kikx-thinking-panel') ]
    .find((candidate) => candidate.dataset.thinkingId === agentID);
  if (!panel)
    return null;
  return panel.querySelector('.kikx-thinking-brain__sprite')?.dataset.emotion || null;
}

test('REACHABILITY: a committed AgentProgress runtime event renders its mood', async () => {
  let rack = document.createElement('kikx-thinking-rack');
  assert.ok(rack instanceof KikxThinkingRack,
    'mini-dom must construct the real rack; a stub element would make every assertion below vacuous');
  document.body.appendChild(rack);
  let app = buildApp(rack);
  rack.configure({ app });
  app._flushFrameRuntimeEvents = () => flushFrameRuntimeEvents(app);
  // Production: runtime event → upsertFrames → app._syncFrameThread →
  // syncFrameThreadBody → syncThinkingRack. Only the boundary is stubbed.
  app._syncFrameThread = () => syncThinkingRack(app);

  // A mood the registry maps to a specific state (moodWord wins in the registry).
  queueFrameRuntimeEvent(app, runtimeEvent(progressFrame({
    id: 'progress_1',
    agentID: 'agent_A',
    mood: 1,
    moodWord: 'Happy',
  })));
  flushFrameRuntimeEvents(app);

  // Premise guard: if the frame never reached client state, every assertion
  // below would be measuring the fixture rather than the path.
  assert.equal(app._state.framesBySessionID[SESSION_ID]?.length, 1,
    'the progress frame must land in the session frames — otherwise the rack has nothing to read and this spec is vacuous');

  assert.equal(emotionShown(rack, 'agent_A'), 'happy',
    'the mood carried by a real progress frame must reach the character through the production flush (runtime event → upsertFrames → syncThinkingRack → rack.update → emotionStateForAgent)');
});

test('REACHABILITY: an ended turn keeps the character, asleep, on the same path', () => {
  let rack = document.createElement('kikx-thinking-rack');
  assert.ok(rack instanceof KikxThinkingRack);
  document.body.appendChild(rack);
  let app = buildApp(rack);
  rack.configure({ app });
  app._flushFrameRuntimeEvents = () => flushFrameRuntimeEvents(app);
  // Production: runtime event → upsertFrames → app._syncFrameThread →
  // syncFrameThreadBody → syncThinkingRack. Only the boundary is stubbed.
  app._syncFrameThread = () => syncThinkingRack(app);

  queueFrameRuntimeEvent(app, runtimeEvent(progressFrame({
    id: 'progress_2',
    agentID: 'agent_B',
    mood: 2,
    moodWord: 'Elated',
  })));
  flushFrameRuntimeEvents(app);

  let awake = emotionShown(rack, 'agent_B');
  assert.ok(awake, 'the character exists while the agent is working');

  // The turn ends. This is the exact case the live buffer cannot serve: the
  // buffer entry is removed by these terminal frames, so if the character were
  // driven by the buffer it would disappear instead of sleeping.
  queueFrameRuntimeEvent(app, runtimeEvent({
    id: 'resp_end',
    type: 'EndTurnToolFrame',
    authorType: 'agent',
    authorID: 'agent_B',
    content: { turnReport: true, text: 'done', summary: 'done' },
  }));
  flushFrameRuntimeEvents(app);

  assert.equal(emotionShown(rack, 'agent_B'), 'sleeping',
    'after turn end the character must persist and sleep — not vanish and not stay awake');
  assert.equal(rack.hidden, false, 'the rack stays on screen while a character sleeps in it');
});

test('REACHABILITY: the next progress frame wakes the sleeping character', () => {
  let rack = document.createElement('kikx-thinking-rack');
  assert.ok(rack instanceof KikxThinkingRack);
  document.body.appendChild(rack);
  let app = buildApp(rack);
  rack.configure({ app });
  app._flushFrameRuntimeEvents = () => flushFrameRuntimeEvents(app);
  // Production: runtime event → upsertFrames → app._syncFrameThread →
  // syncFrameThreadBody → syncThinkingRack. Only the boundary is stubbed.
  app._syncFrameThread = () => syncThinkingRack(app);

  queueFrameRuntimeEvent(app, runtimeEvent(progressFrame({ id: 'p3', agentID: 'agent_C', mood: 1, moodWord: 'Happy' })));
  flushFrameRuntimeEvents(app);
  queueFrameRuntimeEvent(app, runtimeEvent({
    id: 'end3', type: 'EndTurnToolFrame', authorType: 'agent', authorID: 'agent_C',
    content: { turnReport: true, text: 'done' },
  }));
  flushFrameRuntimeEvents(app);
  assert.equal(emotionShown(rack, 'agent_C'), 'sleeping', 'precondition: asleep after turn end');

  queueFrameRuntimeEvent(app, runtimeEvent(progressFrame({ id: 'p4', agentID: 'agent_C', mood: -1, moodWord: 'Cranky' })));
  flushFrameRuntimeEvents(app);

  assert.equal(emotionShown(rack, 'agent_C'), 'grumpy',
    'the next turn wakes the character and shows the new mood — a character stuck asleep is worse than no character');
});
