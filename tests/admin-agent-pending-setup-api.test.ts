/**
 * Admin's API for the setup that waits on an Agent a recipe created: the
 * creator alone reads it, starts its schedules and changes it.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createAgentPendingSetupAdminApi } from '../src/admin/agent-pending-setup-api.ts';
import { createAdminRoutes } from '../src/admin/routes.ts';
import { startAgentPendingSetup } from '../src/management/agent-pending-setup.ts';
import type { SlackChannel, SlackTransport } from '../src/slack/transport/types.ts';
import { testAdminAuthority, testAdminHeaders } from './helpers/admin-auth.ts';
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

const liveRoutines = (kit: RecipeKit) => kit.allRoutines().filter(({ deletedAt }) => deletedAt === null);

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
  await kit.config.deleteAgentChannelGrant(WORKSPACE, CHANNEL, AGENT, 'system');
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

// The routes as Admin mounts them, with their own Channel check over Slack's answers.

const TOKEN = 'recipe-admin-token';

/** Admin's whole app over the kit's stores, signed in as one member, with Slack answering from `slack`. */
function mounted(kit: RecipeKit, membershipId: string, slack: { channel: Partial<SlackChannel>; joined: readonly string[] }) {
  const person = kit.people.get(membershipId)!;
  const authority = testAdminAuthority(TOKEN, undefined, kit.dependencies.identity, {
    userId: person.userId, membershipId, organizationId: 'org_recipe', role: person.role,
    authenticatorKind: 'test_slack_session', credentialId: 'session_recipe', correlationId: 'request_recipe', machine: false,
  });
  // The kit's own workspace, which the test authority would replace with its default.
  const identity = new Proxy(authority.identity, {
    get(target, property, receiver) {
      if (property === 'getOrganization') return async () => ({ ...await target.getOrganization(), slackTeamId: WORKSPACE });
      if (property === 'recordAuthAudit') return async () => undefined;
      return Reflect.get(target, property, receiver) as unknown;
    },
  });
  const app = createAdminRoutes({
    store: kit.config,
    routines: kit.routines,
    slackTransport: {
      mode: 'direct',
      lookupChannel: async (channelId: string) => ({ id: channelId, private: false, member: true, archived: false, ...slack.channel }),
      listMemberChannels: async () => new Set(slack.joined),
    } as unknown as SlackTransport,
    routineCapability: () => ({ target: 'cloudflare', available: true, enabled: true, reason: 'enabled' }),
    ...authority,
    identity,
  });
  const path = `http://localhost/admin/api/agents/${AGENT}/pending-setup`;
  return {
    read: () => app.request(path, { headers: testAdminHeaders(TOKEN) }),
    start: () => app.request(`${path}/start`, {
      method: 'POST', headers: testAdminHeaders(TOKEN, { 'content-type': 'application/json' }), body: '{}',
    }),
    get: (route: string) => app.request(`http://localhost/admin/api${route}`, { headers: testAdminHeaders(TOKEN) }),
  };
}

test('mounted in Admin, a start checks the conversation as a schedule\'s run would, and a member needs to be in the Channel', async () => {
  for (const [why, slack] of [
    ['the creator has not joined the public Channel', { channel: {}, joined: [] }],
    ['the bot is not in the Channel', { channel: { member: false }, joined: [CHANNEL] }],
    ['it is a group DM', { channel: { mpim: true as const, private: true }, joined: [CHANNEL] }],
    ['it is frozen', { channel: { frozen: true as const }, joined: [CHANNEL] }],
    ['it belongs to another workspace', { channel: { teamId: 'T0FOREIGN' }, joined: [CHANNEL] }],
  ] as const) {
    const kit = recipeKit();
    await kit.create();
    await kit.join();
    const admin = mounted(kit, CREATOR, slack);
    const refused = await admin.start();
    assert.equal(refused.status, 409, why);
    assert.deepEqual(await refused.json(), { error: 'channel_unavailable' }, why);
    assert.deepEqual(kit.allRoutines(), [], why);
    const read = await (await admin.read()).json() as { pendingSetup: { channel: { creatorMayPost: boolean } } };
    assert.equal(read.pendingSetup.channel.creatorMayPost, why === 'the bot is not in the Channel', why);
  }
  const kit = recipeKit();
  await kit.create();
  await kit.join();
  const started = await mounted(kit, CREATOR, { channel: {}, joined: [CHANNEL] }).start();
  assert.equal(started.status, 200);
  assert.deepEqual((await started.json() as { started: string[] }).started, ['changes']);
});

test('mounted in Admin, a creator who configures the workspace starts without joining, as Admin\'s schedules allow', async () => {
  const kit = recipeKit();
  kit.people.get(CREATOR)!.role = 'admin';
  await kit.create();
  await kit.join();
  const started = await mounted(kit, CREATOR, { channel: {}, joined: [] }).start();
  assert.equal(started.status, 200);
  assert.deepEqual((await started.json() as { started: string[] }).started, ['changes']);
});

test('mounted in Admin, a staged routine is in no schedules list, for an Admin or a member of its Channel', async () => {
  const kit = recipeKit();
  await kit.create();
  await kit.join();
  await assert.rejects(() => startAgentPendingSetup({
    ...kit.dependencies,
    betweenSteps: (step) => { if (step === 'saved') throw new Error('worker stopped'); },
  }, AGENT, { membershipId: CREATOR }), /worker stopped/);
  assert.equal(kit.allRoutines().length, 1);
  const answered: string[] = [];
  for (const membershipId of [ADMIN, BYSTANDER]) {
    const admin = mounted(kit, membershipId, { channel: {}, joined: [CHANNEL] });
    for (const route of [
      '/audit/scheduled_work/routines?state=all', `/audit/scheduled_work/routines?channelId=${CHANNEL}`, `/agents/${AGENT}/schedules`,
    ]) {
      const response = await admin.get(route);
      const text = await response.text();
      for (const secret of ['Post when the totals change.', 'Change watch', '30 14 * * *']) assert.ok(!text.includes(secret), route);
      // A list this person may not open says nothing either.
      if (response.status === 403) continue;
      assert.equal(response.status, 200, `${route}: ${text}`);
      const body = JSON.parse(text) as { routines?: unknown[]; schedules?: unknown[] };
      assert.deepEqual(body.routines ?? body.schedules, [], route);
      answered.push(`${membershipId}:${route}`);
      for (const secret of ['Post when the totals change.', 'Change watch', '30 14 * * *']) assert.ok(!text.includes(secret), route);
    }
    // Nor is the waiting setup theirs to read.
    assert.equal((await admin.read()).status, 403);
  }
  assert.equal(answered.length, 3, 'an Admin read each list');
});
