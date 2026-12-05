'use strict';

// S8b-2 route seam (filter-system §1, spec 21 frame half):
// POST /api/v1/sessions/:id/frames/:frameID/acknowledge stamps
// acknowledged_at through the silent acknowledgeFrame merge. Absent until an
// action; rendering never calls this route; never hidden. Unknown frame = 404.

import assert from 'node:assert/strict';
import test from 'node:test';

import { handleSessionRoutes } from '../../src/server/routes/session-routes.mjs';
import { fakeContext, fakeRequest, fakeResponse } from '../support/fake-http.mjs';

function runtimeWith(frames) {
  const stored = new Map(frames.map((frame) => [ frame.id, frame ]));
  return {
    stored,
    async ensureSessionEntry() {
      return {
        frameEngine: {
          get: (id) => stored.get(id) || null,
          merge: (list) => {
            for (const frame of list)
              stored.set(frame.id, { ...(stored.get(frame.id) || {}), ...frame });
          },
        },
      };
    },
  };
}

const UPDATE = {
  id: 'f_up',
  type: 'AgentProgress',
  sessionID: 'ses_1',
  hidden: false,
  deleted: false,
  content: { text: 'Still going' },
};

async function call(runtime, method, pathname) {
  const response = fakeResponse();
  const handled = await handleSessionRoutes({
    request: fakeRequest({ method, url: pathname }),
    response,
    url: new URL(pathname, 'http://localhost'),
    context: fakeContext({ frameRuntime: runtime }),
  });
  return { handled, response };
}

test('POST acknowledge stamps acknowledged_at and answers 200', async () => {
  const runtime = runtimeWith([ { ...UPDATE } ]);
  const { handled, response } = await call(
    runtime, 'POST', '/api/v1/sessions/ses_1/frames/f_up/acknowledge',
  );

  assert.equal(handled, true, 'the route handled the request');
  assert.equal(response.statusCode, 200);

  const frame = runtime.stored.get('f_up');
  assert.ok(frame.acknowledged_at > 0, 'the timestamp appears at the action moment');
  assert.equal(frame.hidden, false, 'never stored as hidden');
  assert.equal(frame.content.text, 'Still going', 'content survives the merge');

  const payload = JSON.parse(response.body);
  assert.equal(payload.data.acknowledged, true, 'the response reports the action');
});

test('an unknown frame is a 404, not a 500', async () => {
  const runtime = runtimeWith([]);
  await assert.rejects(
    () => call(runtime, 'POST', '/api/v1/sessions/ses_1/frames/nope/acknowledge'),
    (error) => error?.status === 404,
    'unknown frame -> 404',
  );
});

test('GET does not acknowledge (method gate)', async () => {
  const runtime = runtimeWith([ { ...UPDATE } ]);
  const { handled } = await call(
    runtime, 'GET', '/api/v1/sessions/ses_1/frames/f_up/acknowledge',
  );

  assert.ok(!handled, 'GET falls through untouched');
  assert.equal(runtime.stored.get('f_up').acknowledged_at, undefined, 'nothing stamped');
});
