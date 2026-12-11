import assert from 'node:assert/strict';
import { test } from 'node:test';

import app from '../src/app.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { closeNodeStateStores } from '../src/config/state-backend.ts';
import { AGENT_RECIPE_PATHS, withAgentRecipeHandoff } from '../src/management/agent-recipe-handoff.ts';
import { stopNodeTurnRelay } from '../src/slack/node-turn-relay.ts';

const ENV = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: 'inst_a' });

test('the app serves the recipe routes to a host handoff and to nothing else', async (t) => {
  t.after(async () => { await stopNodeTurnRelay(); closeNodeStateStores(); });
  t.mock.method(console, 'error', () => undefined);
  const call = (path: string, env: object | undefined, init: RequestInit = {}) => app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: 'chickpea.session_token=member', 'x-slack-user-id': 'U0MEMBER1' },
    body: JSON.stringify({ services: [], slackUserId: 'U0MEMBER1' }),
    ...init,
  }, env);
  for (const path of AGENT_RECIPE_PATHS) {
    // A self-hosted Core, and a hosted one reached without the host's handoff.
    for (const env of [undefined, {}, ENV, { ...ENV, slackUserId: 'U0MEMBER1' }]) {
      assert.equal((await call(path, env)).status, 404, path);
    }
    assert.equal((await call(path, ENV, { method: 'GET', body: null })).status, 404, path);
    // With the handoff the route exists. This env has no installation behind it, so the call fails past the gate.
    assert.notEqual((await call(path, withAgentRecipeHandoff(ENV, { slackUserId: 'U0MEMBER1', slackTeamId: 'T0ACME', installationId: 'inst_a' }))).status, 404, path);
  }
});
