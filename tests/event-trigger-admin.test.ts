/**
 * Admin's trigger routes over the real stores, with the address they hand out
 * answered by the real endpoint.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import { Hono } from 'hono';

import { handleEventTriggerRoute } from '../src/admin/event-triggers-api.ts';
import { createAdminRoutes } from '../src/admin/routes.ts';
import type { AuthPrincipal } from '../src/auth/types.ts';
import { eventSourceSecretKey } from '../src/config/connection-secret-keys.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { SqliteConfigStore } from '../src/config/store.ts';
import { createEventIngressRoutes } from '../src/events/ingress-routes.ts';
import type { IdentityStore } from '../src/identity/types.ts';
import { isEventTriggerId } from '../src/routines/ids.ts';
import { agentRoutineDeletion, SqliteRoutineStore } from '../src/routines/store.ts';
import type { SlackTransport } from '../src/slack/transport/types.ts';
import { testAdminAuthority, testAdminHeaders } from './helpers/admin-auth.ts';
import { encryptedSettingsStore } from './helpers/connection-secrets.ts';

const TOKEN = 'event-trigger-admin-token';
const AGENT = 'agent_triage';
const PEOPLE = { maker: 'member', admin: 'admin', stranger: 'member' } as const;
type Person = keyof typeof PEOPLE;
type Answer = Record<string, any>;

const FORM = {
  name: 'Triage new issues', task: 'Say what the issue is about, and who should look.', sender: 'github', channelId: 'C_OPEN',
  filter: { types: ['issues.opened'], conditions: [] }, groupBy: 'issue.number', connectionAccountIds: ['connection_tracker'], timezone: 'Europe/Paris',
};
const { sender: _sender, channelId: _channel, timezone: _timezone, ...EDITABLE } = FORM;

async function admin(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-trigger-admin-'));
  const path = join(directory, 'state.db');
  const routines = new SqliteRoutineStore(path);
  const config = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
  const raw = new SqliteSettingsStore(path);
  const settings = encryptedSettingsStore({ raw });
  t.after(() => {
    for (const store of [routines, config, raw]) store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const agent = await config.createAgent({
    id: AGENT, name: 'Triage', instructions: 'Triage.', enabled: true, lifecycle: 'active', creatorMembershipId: 'membership_maker',
    editPolicy: 'creator_and_admins', model: 'local-stub/triage', skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  for (const channelId of ['C_OPEN', 'C_CLOSED', 'C_ARCHIVED']) {
    await config.putAgentChannelGrant({ workspaceId: 'T_TEST', channelId, agentId: agent.id, status: 'active',
      createdByMembershipId: 'membership_maker', channelLabel: channelId, channelIsPrivate: channelId === 'C_CLOSED' } as never);
  }
  for (const [id, lifecycle] of [['connection_tracker', 'ready'], ['connection_broken', 'needs_attention']] as const) {
    await config.putConnectionAccount({ id, workspaceId: 'T_TEST', ownerKind: 'team', createdByMembershipId: 'membership_maker', providerId: id,
      label: id === 'connection_tracker' ? 'Tracker' : 'Broken', secretRefId: `secret_${id}`, lifecycle,
      policy: { kind: 'api', authMode: 'credential', allowedHosts: ['api.example.com'], pathPrefixes: ['/'], allowedMethods: ['GET'], headerName: 'Authorization' } } as never, 0);
    await config.putAgentConnectionBinding({ agentId: agent.id, connectionAccountId: id, providerId: id, allowedCapabilities: ['GET'], enabled: true });
  }
  const user = (id: string) => ({ id, slackTeamId: 'T_TEST', slackUserId: `U_${id.slice(5).toUpperCase()}`, displayName: id, contactEmail: null, createdAt: 1, updatedAt: 1 });
  const membership = (id: string) => ({ id, organizationId: 'org_oss', userId: id.replace('membership', 'user'), role: PEOPLE[id.slice(11) as Person], status: 'active', createdAt: 1, updatedAt: 1 });
  const identity = {
    getUser: async (id: string) => user(id), getMembership: async (id: string) => membership(id),
    getMembershipAccessOverlay: async () => undefined, listMemberships: async () => [], recordAuthAudit: async () => undefined,
    resolveSlackIdentity: async (_team: string, slackUserId: string) => {
      const who = slackUserId.slice(2).toLowerCase();
      return { user: user(`user_${who}`), membership: membership(`membership_${who}`), binding: { membershipId: `membership_${who}` } };
    },
  } as unknown as IdentityStore;
  const slack = { down: false };
  const transport = {
    mode: 'direct',
    lookupChannel: async (id: string) => {
      if (slack.down) throw new Error('slack is down');
      return { id, name: id.toLowerCase(), private: id === 'C_CLOSED', member: true, archived: id === 'C_ARCHIVED' };
    },
    channelHasMember: async (id: string, user: string) => id === 'C_CLOSED' && user === 'U_MAKER',
    listMemberChannels: async () => new Set<string>(), listChannels: async () => ({ channels: [] }),
  } as unknown as SlackTransport;
  let keys = 0;
  const ask = async (who: Person, method: string, at = '', body?: object, options: { key?: string; headers?: object; scheduling?: boolean; stores?: object; env?: object } = {}) => {
    const principal: AuthPrincipal = { userId: `user_${who}`, membershipId: `membership_${who}`, organizationId: 'org_oss', role: PEOPLE[who],
      authenticatorKind: 'test_slack_session', credentialId: `session_${who}`, correlationId: `request_${who}`, machine: false };
    const scheduling = options.scheduling ?? true;
    const app = createAdminRoutes({ store: config, settings, routines, slackTransport: transport, knownProviders: new Set(['local-stub']),
      routineCapability: () => scheduling ? { target: 'cloudflare', available: true, enabled: true, reason: 'enabled' }
        : { target: 'node', available: false, enabled: false, reason: 'unsupported_target' },
      ...options.stores, ...testAdminAuthority(TOKEN, undefined, identity, principal) });
    const response = await app.request(`http://localhost/admin/api/agents/${AGENT}/triggers${at}`, { method,
      headers: testAdminHeaders(TOKEN, { 'content-type': 'application/json', 'idempotency-key': options.key ?? `key-${keys += 1}`, ...options.headers }),
      ...(body ? { body: JSON.stringify(body) } : {}) }, options.env);
    return [response.status, await response.json() as Answer, response] as const;
  };
  /** A trigger, and its secret when Chickpea made one. */
  const made = async (overrides: object = {}) => {
    const [status, body] = await ask('maker', 'POST', '', { ...FORM, ...overrides });
    assert.equal(status, 201, JSON.stringify(body));
    return { id: body.trigger.id as string, trigger: body.trigger as Answer, secret: body.secret as string };
  };
  const shown = async (who: Person) => (await ask(who, 'GET'))[1].triggers as Answer[];
  const endpoint = createEventIngressRoutes({ routines: () => routines, settings: () => settings });
  /** What a sender that signs with `secret` is answered at `address`. */
  const deliver = async (address: string, secret: string, action = 'opened', number = 7) => {
    const body = JSON.stringify({ action, issue: { number, title: 'It broke' } });
    const response = await endpoint.request(new URL(address).pathname, { method: 'POST', body, headers: {
      'x-github-event': 'issues', 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` } });
    return [response.status, await response.json() as unknown];
  };
  const disk = () => ['', '-wal'].map((suffix) => { try { return readFileSync(path + suffix).toString('latin1'); } catch { return ''; } }).join('');
  return { config, routines, settings, slack, ask, made, shown, deliver, disk };
}

test('a trigger made in Admin takes its sender\'s events at the address it was given, and starts a run', async (t) => {
  const { ask, deliver, routines, shown, disk } = await admin(t);
  const [status, body, response] = await ask('maker', 'POST', '', FORM);
  assert.equal(status, 201, JSON.stringify(body));
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const { trigger, secret } = body;
  assert.ok(isEventTriggerId(trigger.id));
  assert.deepEqual({ ...trigger, id: 'ID', address: trigger.address.replace(trigger.id, 'ID') }, {
    id: 'ID', version: 1, status: 'active', needs: null, lastRunAt: null, channel: { id: 'C_OPEN', name: 'c_open' },
    ...EDITABLE, sender: 'github', address: 'http://localhost/webhooks/ID',
    actions: { edit: true, replaceSecret: true, pause: true, resume: false, delete: true },
  });
  assert.deepEqual(await deliver(trigger.address, secret), [200, { status: 'queued' }]);
  assert.deepEqual(await deliver(trigger.address, secret, 'closed'), [200, { status: 'filtered' }], 'its filter is in force');
  assert.deepEqual(await deliver(trigger.address, 'another'), [401, { error: 'signature_refused' }]);
  const { started: [run] } = await routines.claimDueEvents(Date.now());
  assert.equal(run?.routineId, trigger.id, 'it is bound to its Agent, so its event runs');
  const [revision] = await routines.listRevisions(trigger.id);
  assert.deepEqual([revision?.definition?.timezone, revision?.saveSurface], ['Europe/Paris', 'admin']);

  const [, listed] = await ask('maker', 'GET');
  assert.deepEqual([listed.available, listed.connections], [true, [{ id: 'connection_tracker', label: 'Tracker', personal: false }]], 'only what works can be chosen');
  assert.ok(!JSON.stringify(await shown('maker')).includes(secret), 'a secret is shown once');
  assert.ok(disk().includes(trigger.id) && !disk().includes(secret), 'and kept encrypted');
});

test('a repeated request makes one trigger and shows its secret once', async (t) => {
  const { ask, deliver, shown } = await admin(t);
  const [, first] = await ask('maker', 'POST', '', FORM, { key: 'same' });
  const [status, again] = await ask('maker', 'POST', '', { ...FORM, name: 'Changed', filter: { types: [], conditions: [] } }, { key: 'same' });
  assert.deepEqual([status, again.trigger, 'secret' in again], [201, first.trigger, false]);
  assert.equal((await shown('maker')).length, 1);
  assert.deepEqual(await deliver(first.trigger.address, first.secret), [200, { status: 'queued' }], 'the first secret still opens it');
  assert.deepEqual(await deliver(first.trigger.address, first.secret, 'closed'), [200, { status: 'filtered' }], 'and the first filter still holds');
  assert.equal((await ask('admin', 'POST', '', FORM, { key: 'same' }))[1].trigger.id === first.trigger.id, false, 'another person\'s key is their own');

  await ask('maker', 'POST', `/${first.trigger.id}/control`, { action: 'delete', expectedVersion: 1 });
  assert.equal((await ask('maker', 'POST', '', FORM, { key: 'same' }))[0], 404, 'a repeat does not bring back what was deleted');
});

test('a sender that makes its own secret has it pasted, and it is not shown back', async (t) => {
  const { ask, made } = await admin(t);
  const pasted = 'whsec_pasted-from-the-sender';
  for (const sender of ['stripe', 'sentry', 'linear', 'zendesk']) {
    const without = await ask('maker', 'POST', '', { ...FORM, sender });
    assert.deepEqual([without[0], without[1].error], [400, 'secret_not_usable'], sender);
    assert.equal((await made({ sender, secret: pasted })).secret, undefined, sender);
  }
  for (const sender of ['github', 'standard_webhooks']) {
    assert.equal((await ask('maker', 'POST', '', { ...FORM, sender, secret: pasted }))[0], 400, `${sender}: Chickpea makes it`);
    assert.ok((await made({ sender })).secret, sender);
  }
});

test('whoever may edit the Agent may stop a trigger; only the person it runs as may change it', async (t) => {
  const { ask, made, shown } = await admin(t);
  const { id } = await made();
  const [trigger] = await shown('admin');
  assert.deepEqual([trigger!.name, trigger!.actions], [FORM.name, { edit: false, replaceSecret: false, pause: true, resume: false, delete: true }]);
  for (const [method, at, body] of [['PUT', '', { ...EDITABLE, expectedVersion: 1 }], ['POST', '/secret', {}]] as const) {
    const [status, { error }] = await ask('admin', method, `/${id}${at}`, body);
    assert.deepEqual([status, error], [403, 'not_the_owner'], at);
  }
  for (const [method, at, body] of [
    ['GET', '', undefined], ['POST', '', FORM], ['PUT', `/${id}`, { ...EDITABLE, expectedVersion: 1 }],
    ['POST', `/${id}/control`, { action: 'pause', expectedVersion: 1 }], ['POST', `/${id}/secret`, {}],
  ] as const) assert.equal((await ask('stranger', method, at, body))[0], 403, `${method} ${at}`);
  const [status, paused] = await ask('admin', 'POST', `/${id}/control`, { action: 'pause', expectedVersion: 1 });
  assert.deepEqual([status, paused.trigger.status, paused.trigger.version], [200, 'paused', 2]);
  assert.equal((await ask('admin', 'POST', `/${id}/control`, { action: 'resume', expectedVersion: 2 }))[1].trigger.status, 'active');
  assert.deepEqual((await ask('admin', 'POST', `/${id}/control`, { action: 'delete', expectedVersion: 3 })).slice(0, 2), [200, { deleted: id }]);
  assert.deepEqual(await shown('maker'), []);
  assert.equal((await ask('maker', 'POST', `/${id}/control`, { action: 'resume', expectedVersion: 4 }))[0], 404);
});

test('a trigger in a private Channel tells an editor outside it nothing, and they may still stop it', async (t) => {
  const { ask, made, shown, slack } = await admin(t);
  const { id } = await made({ channelId: 'C_CLOSED' });
  const hidden = { id, version: 1, status: 'active', needs: null, lastRunAt: null, channel: null, name: null,
    actions: { edit: false, replaceSecret: false, pause: true, resume: false, delete: true } };
  assert.deepEqual(await shown('admin'), [hidden]);
  assert.equal((await ask('admin', 'POST', `/${id}/control`, { action: 'pause', expectedVersion: 1 }))[0], 200);
  assert.equal((await ask('admin', 'POST', `/${id}/control`, { action: 'resume', expectedVersion: 2 }))[0], 403, 'but not start it');
  assert.equal((await ask('maker', 'POST', `/${id}/control`, { action: 'resume', expectedVersion: 2 }))[0], 200);
  // When Slack does not say who may read it, nobody does.
  slack.down = true;
  assert.deepEqual(await shown('maker'), [{ ...hidden, version: 3 }]);
  assert.equal((await ask('maker', 'PUT', `/${id}`, { ...EDITABLE, expectedVersion: 3 }))[0], 403);
});

test('an edit changes the task and the filter together, and only from the version it was made from', async (t) => {
  const { ask, made, deliver, routines, config } = await admin(t);
  const { id, trigger, secret } = await made();
  const change = { ...EDITABLE, task: 'Say who should fix it.', filter: { types: ['issues.closed'], conditions: [] }, groupBy: null, connectionAccountIds: [] };
  const [status, edited] = await ask('maker', 'PUT', `/${id}`, { ...change, expectedVersion: 1 }, { key: 'edit' });
  assert.equal(status, 200, JSON.stringify(edited));
  assert.deepEqual({ ...trigger, ...change, version: 2 }, edited.trigger, 'its address, sender and Channel stay');
  assert.deepEqual(await deliver(trigger.address, secret), [200, { status: 'filtered' }]);
  assert.deepEqual(await deliver(trigger.address, secret, 'closed'), [200, { status: 'queued' }]);
  assert.equal((await routines.claimDueEvents(Date.now())).started.length, 1, 'the edited trigger is bound and runs');
  assert.deepEqual((await config.getAgentScheduleReference(id))?.requiredConnectionAccountIds, []);
  assert.equal((await routines.getRoutineOrTrigger(id))?.timezone, 'Europe/Paris');

  const [stale, { error, message }] = await ask('maker', 'PUT', `/${id}`, { ...EDITABLE, expectedVersion: 1 });
  assert.deepEqual([stale, error, message], [409, 'routine_version_conflict', 'This trigger changed since you opened it. Reload and try again.']);
  await ask('maker', 'PUT', `/${id}`, { ...EDITABLE, expectedVersion: 2 });
  await ask('maker', 'PUT', `/${id}`, { ...change, expectedVersion: 1 }, { key: 'edit' });
  assert.deepEqual((await routines.getEventSource(id))?.filter, FORM.filter, 'a late repeat of the first edit does not undo the second');
});

test('a new secret replaces the old one at once', async (t) => {
  const { ask, made, deliver } = await admin(t);
  const { id, trigger, secret } = await made();
  const [status, body] = await ask('maker', 'POST', `/${id}/secret`, {});
  assert.deepEqual([status, body.trigger], [200, trigger]);
  assert.equal((await deliver(trigger.address, secret))[0], 401);
  assert.equal((await deliver(trigger.address, body.secret))[0], 200);
  const stripe = await made({ sender: 'stripe', secret: 'whsec_pasted-from-the-sender' });
  assert.equal((await ask('maker', 'POST', `/${stripe.id}/secret`, {}))[1].error, 'secret_not_usable');
  assert.equal('secret' in (await ask('maker', 'POST', `/${stripe.id}/secret`, { secret: 'whsec_another-from-the-sender' }))[1], false);
});

test('what cannot work is refused before anything is saved', async (t) => {
  const { ask, shown, slack, routines } = await admin(t);
  const refused = async (overrides: object, expected: [number, string], options: Parameters<typeof ask>[4] = {}) => {
    const [status, { error }] = await ask('maker', 'POST', '', { ...FORM, ...overrides }, options);
    assert.deepEqual([status, error], expected, JSON.stringify([overrides, options]));
  };
  await refused({ channelId: 'C_ARCHIVED' }, [409, 'channel_unavailable']);
  await refused({ channelId: 'C_ELSEWHERE' }, [409, 'destination_unavailable']);
  await refused({ connectionAccountIds: ['connection_broken'] }, [409, 'connection_unavailable']);
  await refused({ connectionAccountIds: ['connection_unknown'] }, [409, 'connection_unavailable']);
  await refused({ task: 'Use ghp_0123456789abcdefghijklmnopqrstuvwxyz12 to look.' }, [400, 'routine_credential_rejected']);
  await refused({ timezone: 'Mars/Olympus' }, [400, 'routine_invalid_timezone']);
  await refused({ filter: { types: [], conditions: [{ path: 'a..b', op: 'exists' }] } }, [400, 'invalid_request']);
  await refused({ sender: 'hubspot' }, [400, 'invalid_request']);
  await refused({ runsAsMembershipId: 'membership_admin' }, [400, 'invalid_request']);
  await refused({}, [409, 'triggers_unavailable'], { scheduling: false });
  await refused({}, [400, 'idempotency_key_required'], { headers: { 'idempotency-key': '' } });
  const [crossOrigin] = await ask('maker', 'POST', '', FORM, { headers: { origin: 'https://evil.test', 'sec-fetch-site': 'cross-site' } });
  assert.equal(crossOrigin, 403);
  slack.down = true;
  await refused({}, [503, 'slack_unavailable']);
  assert.deepEqual([await shown('maker'), await routines.listAuditEvents()], [[], []]);
});

test('a trigger whose secret could not be kept says so, and a new one mends it', async (t) => {
  const { ask, settings, deliver, shown } = await admin(t);
  t.mock.method(console, 'error', () => {});
  const failing = new Proxy(settings, { get: (target, key) => key === 'setSetting' ? async () => { throw new Error('no keyring'); } : Reflect.get(target, key) });
  const [status, body] = await ask('maker', 'POST', '', FORM, { stores: { settings: failing } });
  assert.deepEqual([status, body.trigger.status, body.trigger.needs, 'secret' in body], [201, 'needs_attention', 'secret', false]);
  assert.equal((await shown('maker'))[0]!.needs, 'secret');
  const [, mended] = await ask('maker', 'POST', `/${body.trigger.id}/secret`, {});
  assert.deepEqual([mended.trigger.status, (await deliver(body.trigger.address, mended.secret))[0]], ['active', 200]);
});

test('a trigger that could not be bound to its Agent starts nothing, and a repeat of the request finishes it', async (t) => {
  const { ask, config, routines, shown } = await admin(t);
  t.mock.method(console, 'error', () => {});
  const failing = new Proxy(config, { get: (target, key) => key === 'putAgentScheduleReference' ? async () => { throw new Error('store is away'); }
    : typeof Reflect.get(target, key) === 'function' ? (Reflect.get(target, key) as () => unknown).bind(target) : Reflect.get(target, key) });
  assert.equal((await ask('maker', 'POST', '', FORM, { key: 'once', stores: { store: failing } }))[0], 500);
  assert.deepEqual(await shown('maker'), []);
  const [status, { trigger, secret }] = await ask('maker', 'POST', '', FORM, { key: 'once' });
  assert.deepEqual([status, trigger.status, Boolean(secret)], [201, 'paused', true]);
  assert.equal((await routines.getRoutineOrTrigger(trigger.id))?.pausedReason, 'schedule_authority_missing');
  assert.equal((await ask('maker', 'POST', `/${trigger.id}/control`, { action: 'resume', expectedVersion: 2 }))[1].trigger.status, 'active');
});

test('a trigger that waits for a connection is not resumed, and an edit without that connection frees it', async (t) => {
  const { ask, made, config, shown } = await admin(t);
  const { id } = await made();
  const reference = (await config.getAgentScheduleReference(id))!;
  await config.putAgentScheduleReference({ ...reference, state: 'needs_attention', connectionPauseAccountIds: ['connection_tracker'] }, reference.revision);
  const [waiting] = await shown('maker');
  assert.deepEqual([waiting!.status, waiting!.needs, waiting!.actions.resume], ['needs_attention', 'connection', false]);
  await ask('maker', 'POST', `/${id}/control`, { action: 'pause', expectedVersion: 1 });
  assert.equal((await ask('maker', 'POST', `/${id}/control`, { action: 'resume', expectedVersion: 2 }))[1].error, 'trigger_needs_attention');
  const [, { trigger }] = await ask('maker', 'PUT', `/${id}`, { ...EDITABLE, connectionAccountIds: [], expectedVersion: 2 });
  assert.deepEqual([trigger.status, trigger.needs, trigger.actions.resume], ['paused', null, true]);
});

test('a host that serves many installations makes no trigger until it routes their addresses', async (t) => {
  const { config, routines, settings } = await admin(t);
  const app = new Hono();
  app.all('/:id', (c) => handleEventTriggerRoute(c, {
    principal: { membershipId: 'membership_maker', role: 'member' } as AuthPrincipal, env: c.env as never, config, routines, settings,
    capability: { target: 'cloudflare', available: true, enabled: true, reason: 'enabled' }, identity: {} as IdentityStore,
    person: async () => ({ slackTeamId: 'T_TEST', slackUserId: 'U_MAKER' }), transport: async () => { throw new Error('not asked'); }, origin: async () => 'http://localhost',
  }, c.req.method === 'GET' ? 'list' : 'create'));
  const env = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: 'inst_mine' });
  const headers = { origin: 'http://localhost', 'content-type': 'application/json', 'idempotency-key': 'one' };
  assert.equal((await (await app.request(`http://localhost/${AGENT}`, {}, env)).json() as Answer).available, false);
  const refused = await app.request(`http://localhost/${AGENT}`, { method: 'POST', headers, body: JSON.stringify(FORM) }, env);
  assert.deepEqual([refused.status, (await refused.json() as Answer).error], [409, 'triggers_unavailable']);
  const unproven = await app.request(`http://localhost/${AGENT}`, { method: 'POST', headers: { ...headers, origin: 'https://evil.test' }, body: JSON.stringify(FORM) }, env);
  assert.deepEqual([unproven.status, await unproven.json()], [403, { error: 'cross_origin_denied' }]);
});

test('no count of schedules includes a trigger', async (t) => {
  const { made, config } = await admin(t);
  assert.equal((await config.summarizeAdoptionInventory()).enabledScheduleCount, 0);
  const { id } = await made();
  assert.equal((await config.getAgentScheduleReference(id))?.state, 'active');
  assert.equal((await config.summarizeAdoptionInventory()).enabledScheduleCount, 0);
});

test('one Agent\'s address names no other Agent\'s trigger, and no schedule', async (t) => {
  const { ask, made, shown, settings, routines, config } = await admin(t);
  const other = await made();
  const reference = (await config.getAgentScheduleReference(other.id))!;
  const at = Date.now() + 3_600_000;
  await routines.save({ actorId: 'U_MAKER', actorClass: 'member', workspaceId: 'T_TEST', channelId: 'C_OPEN', idempotencyKey: 'schedule', draft: {
    action: 'create', routineId: 'routine_schedule', nextRunAt: at, projectedDailyStarts: 1, reservations: [{ windowStart: at, count: 1 }], definition: {
      name: 'Daily', description: '', taskText: 'Report.', triggerKind: 'schedule', scheduleInput: '0 8 * * *',
      scheduleJson: '{"version":1,"kind":"cron","expression":"0 8 * * *"}', timezone: 'UTC', outputPolicy: 'post', authorityMode: 'live_channel_v1' } } });
  await config.putAgentScheduleReference({ ...reference, scheduleId: 'routine_schedule' }, 0);
  await config.createAgent({ id: 'agent_other', name: 'Other', instructions: 'x', enabled: true, lifecycle: 'active', skills: [], mcpServers: [], apiConnections: [], repositories: [] });
  const { definition } = (await routines.listRevisions(other.id))[0]!;
  await routines.saveEventTrigger({ actorId: 'U_MAKER', actorClass: 'member', workspaceId: 'T_TEST', channelId: 'C_OPEN', idempotencyKey: 'another',
    draft: { action: 'create', routineId: 'trigger_of_another', nextRunAt: null, projectedDailyStarts: 0, reservations: [], definition: definition! } },
  (await routines.getEventSource(other.id))!);
  await config.putAgentScheduleReference({ ...reference, scheduleId: 'trigger_of_another', agentId: 'agent_other' }, 0);
  assert.deepEqual((await shown('maker')).map(({ id }) => id), [other.id]);
  for (const id of ['routine_schedule', 'trigger_of_another', `trigger_${'0'.repeat(32)}`]) {
    assert.equal((await ask('maker', 'POST', `/${id}/control`, { action: 'pause', expectedVersion: 1 }))[0], 404);
    assert.equal((await ask('maker', 'POST', `/${id}/secret`, {}))[0], 404);
    assert.equal(await settings.getSetting(eventSourceSecretKey(id)), undefined);
  }
});
