'use strict';

import '../support/test-env.mjs';

// End-to-end through createServer + the real properties facade/store. The plugin
// must use only its own relative namespace (an absolute read of a namespaced key
// is correctly denied), and a custom role + binding must survive a restart.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createServer } from '../../src/server/create-server.mjs';
import { AppContext } from '../../src/core/app/app-context.mjs';
import { buildStartBrief } from '../../src/core/plugins/agent-brief-template.mjs';

const silent = { warn() {}, info() {}, error() {}, debug() {}, log() {} };

async function boot(pluginPath, cwd, dbFile) {
  let server = await createServer({
    context: new AppContext({ aeordb: {} }),
    pluginPaths: [ pluginPath ],
    cwd,
    logger: silent,
    properties: { driver: 'sqlite', filename: dbFile },
  });
  return server;
}

test('social roles persist through the real plugin properties namespace', async (t) => {
  let tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kikx-social-roles-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  let pluginPath = path.resolve('plugins/social-roles');
  let dbFile = path.join(tmp, 'properties.db');

  let server = await boot(pluginPath, tmp, dbFile);
  let first = server.kikxContext.require('socialRoles');
  assert.equal(first.persistenceEnabled, true);
  await first.createRole({
    name: 'Engineer',
    briefBlock: 'Do engineering with proof.',
    rank: 3,
  });
  await first.bindRole({ agentID: 'agent_1', roleID: 'engineer' });

  let brief = buildStartBrief({
    agent: { id: 'agent_1', name: 'Engineer' },
    session: { id: 's1', participantAgentIDs: [ 'agent_1' ] },
    isCoordinator: false,
    services: { context: server.kikxContext },
  }).text;
  assert.match(brief, /\[ROLE: Engineer \(engineer\)\]/);
  assert.match(brief, /Do engineering with proof\./);
  await new Promise((resolve) => server.close(resolve));

  let reopened = await boot(pluginPath, tmp, dbFile);
  t.after(() => new Promise((resolve) => reopened.close(resolve)));
  let second = reopened.kikxContext.require('socialRoles');
  assert.equal(second.persistenceEnabled, true);
  assert.equal(second.getRole('engineer')?.briefBlock, 'Do engineering with proof.');
  assert.equal(second.getRole('engineer')?.rank, 3);
  assert.equal(second.resolveRole({ agentID: 'agent_1' }).roleID, 'engineer');
});
