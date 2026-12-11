/**
 * Admin's API for the setup that waits on an Agent a recipe created: the
 * creator alone reads it, starts its schedules and changes it.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createAgentPendingSetupAdminApi } from '../src/admin/agent-pending-setup-api.ts';
import type { AuthPrincipal } from '../src/auth/types.ts';
import {
  ADMIN, AGENT, BYSTANDER, CHANNEL, CREATOR, OTHER_CHANNEL, SERVICE, WORKSPACE, recipeKit, type RecipeKit,
} from './helpers/agent-recipe-setup.ts';

const ORIGIN = 'https://chickpea.example.com';
const BASE = `${ORIGIN}/agents/${AGENT}/pending-setup`;

function principal(membershipId: string, overrides: Partial<AuthPrincipal> = {}): AuthPrincipal {
  return {
    userId: `user_of_${membershipId}`,
    membershipId,
    organizationId: 'org_recipe',
    // The session's role is never trusted: the routes read the membership again.
    role: 'owner',
    authenticatorKind: 'session',
    credentialId: 'credential_test',
    correlationId: 'correlation_test',
    machine: false,
    ...overrides,
  };
}

async function api(signedIn: AuthPrincipal | 'signed_out' = principal(CREATOR)) {
  const kit = recipeKit();
  await kit.create();
  await kit.join();
  const app = createAgentPendingSetupAdminApi({
    principal: () => signedIn === 'signed_out' ? undefined : signedIn,
    dependencies: () => kit.dependencies,
  });
  const post = (path: string, body?: unknown, headers: Record<string, string> = { origin: ORIGIN }) => app.request(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { kit, app, post };
}

const liveRoutines = (kit: RecipeKit) => kit.routineLogic.listRoutines(WORKSPACE).filter(({ deletedAt }) => deletedAt === null);

test('the creator reads the record with each item\'s state, and the response is never cached', async () => {
  const { app, kit } = await api();
  const response = await app.request(BASE);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const { pendingSetup } = await response.json() as { pendingSetup: Record<string, unknown> };
  assert.deepEqual(pendingSetup.channel, { id: CHANNEL, label: CHANNEL.toLowerCase(), agentAnswers: true, creatorMayPost: true });
  assert.deepEqual(pendingSetup.services, [{ service: SERVICE, required: true, state: 'not_connected' }]);
  assert.equal((pendingSetup.schedules as unknown[]).length, 2);
  // It holds what helps the creator finish, and no recipe to go back to.
  assert.deepEqual(Object.keys(pendingSetup).sort(), ['agentRevision', 'channel', 'schedules', 'services', 'starting']);
  assert.deepEqual(liveRoutines(kit), []);
});

test('the creator starts the schedules, and a second press makes nothing more', async () => {
  const { kit, post } = await api();
  const started = await post('/start');
  assert.equal(started.status, 200);
  const body = await started.json() as { started: string[]; pendingSetup: { schedules: Array<{ key: string }> } };
  assert.deepEqual(body.started, ['changes']);
  assert.deepEqual(body.pendingSetup.schedules.map(({ key }) => key), ['weekly']);
  assert.deepEqual(liveRoutines(kit).map(({ state, channelId }) => [state, channelId]), [['active', CHANNEL]]);
  await kit.connect();
  assert.deepEqual(await (await post('/start')).json(), { started: ['weekly'], pendingSetup: null });
  assert.deepEqual(await (await post('/start')).json(), { started: [], pendingSetup: null });
  assert.equal(liveRoutines(kit).length, 2);
});

test('nobody but the creator gets the record or starts it, whatever their role', async () => {
  for (const signedIn of [principal(ADMIN), principal(BYSTANDER), principal(CREATOR, { machine: true, authenticatorKind: 'personal_token' }), 'signed_out' as const]) {
    const { app, kit, post } = await api(signedIn);
    const stored = kit.stored();
    for (const response of [
      await app.request(BASE),
      await post('/start'),
      await post('/change', { kind: 'dismiss' }),
      await post('/change', { kind: 'channel', channelId: OTHER_CHANNEL }),
    ]) {
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), { error: 'forbidden' });
    }
    assert.equal(kit.stored(), stored);
    assert.deepEqual(liveRoutines(kit), []);
  }
});

test('a creator whose membership ended is refused, though their session is still signed in', async () => {
  const { app, kit, post } = await api();
  kit.people.get(CREATOR)!.status = 'removed';
  assert.equal((await app.request(BASE)).status, 403);
  assert.equal((await post('/start')).status, 403);
  assert.deepEqual(liveRoutines(kit), []);
});

test('a start is refused with its reason when the Channel or Slack does not allow it', async () => {
  const { kit, post } = await api();
  kit.views.set(`${CHANNEL}:U0CREATOR`, 'hidden');
  const hidden = await post('/start');
  assert.equal(hidden.status, 409);
  assert.deepEqual(await hidden.json(), { error: 'channel_unavailable' });
  kit.views.set(`${CHANNEL}:U0CREATOR`, 'unavailable');
  const unavailable = await post('/start');
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { error: 'slack_unavailable' });
  kit.views.delete(`${CHANNEL}:U0CREATOR`);
  await kit.config.deleteAgentChannelGrant(WORKSPACE, CHANNEL, AGENT);
  const absent = await post('/start');
  assert.equal(absent.status, 409);
  assert.deepEqual(await absent.json(), { error: 'agent_not_in_channel' });
  assert.deepEqual(liveRoutines(kit), []);
});

test('a change chooses another Channel, removes a waiting schedule or dismisses the accounts, and refuses anything else', async () => {
  const { kit, post } = await api();
  const moved = await post('/change', { kind: 'channel', channelId: OTHER_CHANNEL });
  assert.equal(moved.status, 200);
  const movedBody = await moved.json() as { startedBeforeChange: string[]; pendingSetup: { channel: { id: string } } };
  assert.deepEqual(movedBody.startedBeforeChange, []);
  assert.equal(movedBody.pendingSetup.channel.id, OTHER_CHANNEL);
  assert.equal((await post('/change', { kind: 'remove_schedule', key: 'weekly' })).status, 200);
  assert.equal((await post('/change', { kind: 'remove_schedule', key: 'weekly' })).status, 404);
  assert.equal((await post('/change', { kind: 'dismiss' })).status, 200);
  const stored = kit.stored();

  for (const body of [
    undefined,
    {},
    { kind: 'edit_schedule', key: 'changes', task: 'Post something else.' },
    { kind: 'remove_schedule', key: 'changes', extra: true },
    { kind: 'channel', channelId: 'not a channel' },
    { kind: 'channel' },
    { kind: 'dismiss', padding: 'x'.repeat(2_000) },
  ]) {
    const response = await post('/change', body);
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  assert.equal(kit.stored(), stored);
});

test('a mutation from another origin is refused before anything is read', async () => {
  const { kit, post } = await api();
  for (const path of ['/start', '/change']) {
    const response = await post(path, { kind: 'dismiss' }, { origin: 'https://elsewhere.example.com' });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'cross_origin_denied' });
  }
  assert.deepEqual(liveRoutines(kit), []);
  assert.ok(kit.stored());
});

test('an Agent that does not exist, or one no recipe made, answers without a record', async () => {
  const { app, kit } = await api();
  assert.equal((await app.request(`${ORIGIN}/agents/agent_missing/pending-setup`)).status, 404);
  await kit.config.createAgent({
    id: 'agent_plain', name: 'Plain', instructions: 'Answer.', enabled: true, lifecycle: 'active',
    creatorMembershipId: CREATOR, skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  const response = await app.request(`${ORIGIN}/agents/agent_plain/pending-setup`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { pendingSetup: null });
});
