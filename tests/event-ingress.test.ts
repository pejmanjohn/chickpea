/**
 * The public address of an event trigger, from a signed request to a waiting
 * event, over the real store and encrypted secrets.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test, type TestContext } from 'node:test';

import { eventSourceOfferKey, eventSourceSecretKey } from '../src/config/connection-secret-keys.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import { SettingsStoreLogic, type SettingsStore } from '../src/config/settings-store.ts';
import { connectionSecretCustody, withConnectionSecretCustody, type CustodySettingsStore } from '../src/config/connection-secret-store.ts';
import { MAX_EVENT_REQUEST_BYTES } from '../src/events/answers.ts';
import { createEventIngressRoutes } from '../src/events/ingress-routes.ts';
import { ROUTINE_LIMITS } from '../src/routines/limits.ts';
import { EVENT_TRIGGER_SCHEDULE } from '../src/routines/schedule-signal.ts';
import { agentRoutineDeletion, RoutineStoreLogic } from '../src/routines/store.ts';
import type { RoutineEventSource } from '../src/routines/event-types.ts';
import type { RoutineStore } from '../src/routines/types.ts';
import type { AuthControl } from '../src/identity/types.ts';
import { promisify } from '../src/state/async-facade.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { TEST_CONNECTION_KEYRING } from './helpers/connection-secrets.ts';

const NOW = Date.UTC(2026, 10, 30, 8, 0);
const TRIGGER = 'trigger_triage';
const SECRET = 'whsec_a-very-secret-signing-key';
const OPENED = JSON.stringify({ action: 'opened', issue: { number: 7, title: 'It broke', body: 'details' } });
/** An installation that is not closed for the repair of its Slack app. */
const open = () => ({ getAuthControl: async () => undefined });
const signed = (body: string, secret = SECRET, event = 'issues') => ({
  'x-github-event': event, 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
});

async function address(t: TestContext, source: Partial<RoutineEventSource> = {}) {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const logic = new RoutineStoreLogic(db, () => NOW);
  logic.config.createAgent({ id: 'agent_triage', name: 'Triage', instructions: 'Triage.', enabled: true, lifecycle: 'active',
    model: 'local-stub/triage', skills: [], mcpServers: [], apiConnections: [], repositories: [] } as never);
  const save = (overrides: Partial<RoutineEventSource> = {}) => logic.saveEventTrigger({
    actorId: 'user_owner', actorClass: 'member', workspaceId: 'T_TEST', channelId: 'C_TEST', idempotencyKey: 'save',
    draft: { action: 'create', routineId: TRIGGER, nextRunAt: null, projectedDailyStarts: 0, reservations: [], definition: {
      name: 'Triage', description: '', taskText: 'Say what it is about.', triggerKind: 'event', ...EVENT_TRIGGER_SCHEDULE,
      timezone: 'UTC', outputPolicy: 'post', authorityMode: 'live_channel_v1' } },
  }, { scheme: 'github', filter: { types: [], conditions: [] }, ...overrides });
  await save(source);
  logic.config.putAgentScheduleReference({ scheduleId: TRIGGER, agentId: 'agent_triage', workspaceId: 'T_TEST', channelId: 'C_TEST',
    createdByMembershipId: 'membership_owner', runsAsMembershipId: 'membership_owner', authorityReceiptId: 'receipt',
    requiredConnectionAccountIds: [], state: 'active', boundRoutineVersion: 1 }, 0);
  const store = promisify(logic, { close() {} }) as unknown as RoutineStore;
  const settings = withConnectionSecretCustody(promisify(new SettingsStoreLogic(db), { close() {} }) as unknown as CustodySettingsStore,
    connectionSecretCustody(undefined, TEST_CONNECTION_KEYRING)) as SettingsStore;
  await settings.setSetting(eventSourceSecretKey(TRIGGER), SECRET);
  const auth: { control?: AuthControl; down?: boolean; reads: number } = { reads: 0 };
  const identity = () => ({ getAuthControl: async () => {
    auth.reads += 1;
    if (auth.down) throw new Error('no answer');
    return auth.control;
  } });
  const app = createEventIngressRoutes({ routines: () => store, settings: () => settings, identity, now: () => NOW });
  const post = async (body: string, headers: Record<string, string> = signed(body), path = `/webhooks/${TRIGGER}`, env?: object) => {
    const response = await app.request(path, { method: 'POST', headers, body }, env);
    return [response.status, response.headers.get('content-type')?.includes('json') ? await response.json() as unknown : undefined] as const;
  };
  const kept = () => db.all('SELECT * FROM routine_events');
  /** Every value in every table, as someone reading the disk would find it. */
  const disk = () => JSON.stringify(db.all("SELECT name FROM sqlite_master WHERE type = 'table'").map(({ name }) => db.all(`SELECT * FROM "${String(name)}"`)));
  return { db, logic, store, settings, auth, app, post, kept, disk, save };
}

test('a signed event is answered 200 and starts a run that reads it', async (t) => {
  const { logic, store, post } = await address(t, { correlationPath: 'issue.number' });
  assert.deepEqual(await post(OPENED), [200, { status: 'queued' }]);
  const edited = OPENED.replace('opened', 'edited');
  assert.deepEqual(await post(edited), [200, { status: 'queued' }]);
  const { started: [run] } = await store.claimDueEvents(NOW);
  const events = await logic.occurrenceEvents(run!.id);
  assert.deepEqual(events.map(({ eventType }) => eventType).sort(), ['issues.edited', 'issues.opened'], 'two events about one issue share a run');
  assert.ok(events.every(({ body }) => (JSON.parse(body) as { issue: { title: string } }).issue.title === 'It broke'));
});

test('an address that does not exist, a wrong signature and a missing secret get one answer, and leave nothing', async (t) => {
  const { settings, post, kept, disk } = await address(t);
  const errors = t.mock.method(console, 'error', () => {});
  const answers = [
    await post(OPENED, signed(OPENED, 'another')), await post(OPENED, {}), await post(`${OPENED} `, signed(OPENED)),
    await post(OPENED, signed(OPENED), '/webhooks/trigger_unknown'), await post(OPENED, signed(OPENED), '/webhooks/not%20an%20id'),
  ];
  await settings.deleteSetting(eventSourceSecretKey(TRIGGER));
  answers.push(await post(OPENED), await post(OPENED, signed(OPENED, '')));
  for (const answer of answers) assert.deepEqual(answer, [401, { error: 'signature_refused' }]);
  assert.deepEqual(kept(), []);
  assert.ok(!disk().includes('It broke'));
  assert.equal(errors.mock.callCount(), 0);
});

test('a request with no signature at all costs the store nothing', async () => {
  let reads = 0;
  const app = createEventIngressRoutes({ now: () => NOW, identity: open, settings: () => ({ getSetting: async () => { reads += 1; return SECRET; } }), routines: () => ({
    getEventSource: async () => { reads += 1; return undefined; }, noteEventSourceHeard: async () => {}, keepEventOffer: async () => false, enqueueEvent: async () => 'queued' }) });
  const send = (headers: Record<string, string>) => app.request(`/webhooks/${TRIGGER}`, { method: 'POST', headers, body: OPENED });
  assert.deepEqual([(await send({})).status, (await send({ 'x-github-event': 'issues' })).status, reads], [401, 401, 0]);
  assert.deepEqual([(await send(signed(OPENED))).status, reads], [401, 1], 'and an unknown address costs one read');
});

test('a signed event the trigger does not want is answered 200 and not kept', async (t) => {
  const { store, logic, post, kept } = await address(t, { filter: { types: ['issues.opened'], conditions: [{ path: 'issue.number', op: 'is', value: '7' }] } });
  const closed = OPENED.replace('opened', 'closed');
  assert.deepEqual(await post(closed), [200, { status: 'filtered' }]);
  const other = OPENED.replace('7', '8');
  assert.deepEqual(await post(other), [200, { status: 'filtered' }]);
  const zen = '{"zen":"Design for failure.","hook_id":1}';
  assert.deepEqual(await post(zen, signed(zen, SECRET, 'ping')), [200, { status: 'ready' }]);
  assert.deepEqual(await post('not json'), [400, { error: 'not_json' }]);
  assert.deepEqual(kept(), []);
  assert.deepEqual([await post(OPENED), await post(OPENED)], [[200, { status: 'queued' }], [200, { status: 'duplicate' }]]);
  await store.control({ routineId: TRIGGER, expectedVersion: logic.getRoutineOrTrigger(TRIGGER)!.version, action: 'pause',
    actorId: 'user_owner', actorClass: 'member', idempotencyKey: 'pause' });
  const again = OPENED.replace('details', 'more');
  assert.deepEqual(await post(again), [200, { status: 'paused' }], 'so the sender does not switch the webhook off');
  assert.equal(kept().length, 1);
});

test('a full inbox asks the sender to come back, and a body too large is never read to its end', async (t) => {
  const { app, post } = await address(t);
  for (let n = 0; n < ROUTINE_LIMITS.waitingEventsPerTrigger; n += 1) await post(JSON.stringify({ n }));
  const response = await app.request(`/webhooks/${TRIGGER}`, { method: 'POST', headers: signed(OPENED), body: OPENED });
  assert.deepEqual([response.status, response.headers.get('retry-after')], [429, '30']);

  const endless = async (headers: Record<string, string>) => {
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({ pull(controller) { sent += 65_536; controller.enqueue(new Uint8Array(65_536)); } });
    const { status } = await app.request(new Request(`http://x/webhooks/${TRIGGER}`, { method: 'POST', headers, body, duplex: 'half' } as RequestInit));
    return { status, sent };
  };
  const large = await endless(signed(OPENED));
  assert.equal(large.status, 413);
  assert.ok(large.sent <= MAX_EVENT_REQUEST_BYTES + 3 * 65_536, String(large.sent));
  const unsigned = await endless({});
  assert.equal(unsigned.status, 401);
  assert.ok(unsigned.sent <= 65_536, 'and one with no signature is not read at all');
});

test('an address answers only for the installation its host scoped, and each kind of deployment has one form', async (t) => {
  const { app, post, kept } = await address(t);
  const hosted = { CHICKPEA_TENANCY: 'installation' };
  const mine = scopeInstallationEnv(hosted, { installationId: 'inst_mine' });
  const path = `/webhooks/i/inst_mine/${TRIGGER}`;
  for (const [name, answer] of Object.entries({
    'not scoped': await post(OPENED, signed(OPENED), path, hosted),
    'another installation': await post(OPENED, signed(OPENED), path, scopeInstallationEnv(hosted, { installationId: 'inst_other' })),
    'the standalone form on a host': await post(OPENED, signed(OPENED), `/webhooks/${TRIGGER}`, mine),
    'the hosted form on a standalone': await post(OPENED, signed(OPENED), path),
  })) assert.equal(answer[0], 404, name);
  assert.equal((await app.request(`/webhooks/${TRIGGER}`)).status, 404, 'and only to a POST');
  assert.deepEqual(kept(), []);
  assert.deepEqual(await post(OPENED, signed(OPENED), path, mine), [200, { status: 'queued' }]);
});

test('an installation closed for the repair of its Slack app answers as an unknown address does', async (t) => {
  const { app, auth, post, kept } = await address(t);
  const raw = async (path: string, headers: Record<string, string> = signed(OPENED)) => {
    const response = await app.request(path, { method: 'POST', headers, body: OPENED });
    return [response.status, response.headers.get('content-type'), response.headers.get('retry-after'), await response.text()];
  };
  const unknown = await raw('/webhooks/trigger_unknown');
  auth.control = { healthGate: 'recovery_only' } as AuthControl;
  assert.deepEqual(await raw(`/webhooks/${TRIGGER}`), unknown);
  assert.deepEqual(kept(), []);
  auth.reads = 0;
  assert.deepEqual([await raw(`/webhooks/${TRIGGER}`, {}), auth.reads], [unknown, 0], 'and an unsigned request does not even ask');
  auth.down = true;
  assert.equal((await post(OPENED))[0], 503, 'the sender may try again when nobody can say');
  Object.assign(auth, { down: false, control: { healthGate: 'normal' } });
  assert.deepEqual(await post(OPENED), [200, { status: 'queued' }]);
});

test('when the store does not answer, the sender may try again and nothing of the event is logged', async (t) => {
  const logged: unknown[] = [];
  t.mock.method(console, 'error', (...line: unknown[]) => { logged.push(line); });
  const app = createEventIngressRoutes({ now: () => NOW, identity: open, settings: () => ({ getSetting: async () => SECRET }), routines: () => ({
    getEventSource: async () => ({ routineId: TRIGGER, scheme: 'github', filter: { types: [], conditions: [] }, secretRevision: 'cs_1' }),
    noteEventSourceHeard: async () => {}, keepEventOffer: async () => false, enqueueEvent: async () => { throw new Error(`lost ${OPENED} ${SECRET}`); },
  }) });
  const response = await app.request(`/webhooks/${TRIGGER}`, { method: 'POST', headers: signed(OPENED), body: OPENED });
  assert.deepEqual([response.status, response.headers.get('retry-after'), await response.json()], [503, '30', { error: 'unavailable' }]);
  assert.doesNotMatch(JSON.stringify(logged), /It broke|whsec/);
  assert.equal(logged.length, 1);
});

test('a signing secret is never on disk as itself, and goes with its trigger however that goes', async (t) => {
  for (const [how, remove] of Object.entries({
    'the trigger is deleted': async ({ store }: Awaited<ReturnType<typeof address>>) => {
      const draft = { action: 'delete' as const, routineId: TRIGGER, expectedVersion: 1 };
      const by = { actorId: 'user_owner', workspaceId: 'T_TEST', channelId: 'C_TEST', tokenHash: 'a'.repeat(64), previewHash: 'b'.repeat(64) };
      await store.putConfirmation({ ...by, confirmationId: 'rconfirm_1', actorClass: 'member', draft });
      await store.confirm({ ...by, idempotencyKey: 'delete' });
    },
    'its Agent is deleted': async ({ db }: Awaited<ReturnType<typeof address>>) => { agentRoutineDeletion(db).deleteAgentRoutines('agent_triage'); },
  })) {
    const kit = await address(t);
    assert.equal(await kit.settings.getSetting(eventSourceSecretKey(TRIGGER)), SECRET);
    assert.ok(!kit.disk().includes(SECRET), `${how}: encrypted`);
    const sealed = () => kit.db.get('SELECT COUNT(*) AS n FROM app_encrypted_credential_revisions')?.n;
    assert.equal(sealed(), 1);
    await kit.post(OPENED);
    await remove(kit);
    assert.deepEqual([sealed(), await kit.store.getEventSource(TRIGGER)], [0, undefined], how);
    assert.ok(!kit.disk().includes('It broke'), `${how}: with what was waiting`);
    assert.equal((await kit.post(OPENED))[0], 401, how);
    await kit.save();
    assert.equal(await kit.store.getEventSource(TRIGGER), undefined, `${how}: and a repeat of its save brings nothing back`);
    const waiting = await unverified(t);
    await waiting.post(offer(), {});
    assert.equal(await waiting.offered(), TOKEN);
    await remove(waiting);
    assert.equal(waiting.db.get('SELECT COUNT(*) AS n FROM app_encrypted_credential_revisions')?.n, 0, `${how}: with what was offered`);
    await waiting.post(offer(), {});
    assert.equal(await waiting.offered(), undefined, how);
  }
});

test('each event of one request is taken or left by itself, and a full inbox asks for all of them again', async (t) => {
  const { store, logic, post, kept } = await address(t, { scheme: 'attio', filter: { types: ['note.created'], conditions: [{ path: 'id.list', op: 'is_not', value: 'private' }] }, correlationPath: 'id.record' });
  const send = (events: object[]) => {
    const body = JSON.stringify({ webhook_id: 'w', events });
    return post(body, { 'attio-signature': createHmac('sha256', SECRET).update(body).digest('hex') });
  };
  const note = (record: number, more: object = {}) => ({ event_type: 'note.created', id: { record, ...more } });
  assert.deepEqual(await send([]), [200, { status: 'filtered' }]);
  assert.deepEqual(await send([{ event_type: 'record.created' }, note(1, { list: 'private' })]), [200, { status: 'filtered' }]);
  const mixed = [{ event_type: 'record.created' }, note(1), note(2), note(3, { list: 'private' })];
  assert.deepEqual([await send(mixed), await send(mixed)], [[200, { status: 'queued' }], [200, { status: 'duplicate' }]]);
  assert.deepEqual(kept().map(({ body }) => JSON.parse(String(body)).id.record), [1, 2], 'each is kept as itself, without the rest');
  assert.equal(new Set(kept().map(({ correlation_hash }) => correlation_hash)).size, 2);

  const many = Array.from({ length: ROUTINE_LIMITS.waitingEventsPerTrigger + 5 }, (_, record) => note(record + 10));
  assert.equal((await send(many))[0], 429);
  assert.equal(kept().length, ROUTINE_LIMITS.waitingEventsPerTrigger);
  await store.claimDueEvents(NOW);
  const waiting = () => kept().filter(({ status }) => status === 'pending').length;
  const room = ROUTINE_LIMITS.waitingEventsPerTrigger - waiting();
  assert.ok(room > 0);
  assert.equal((await send(many))[0], 429);
  assert.equal(kept().length, ROUTINE_LIMITS.waitingEventsPerTrigger + room, 'sent again, those kept are known and the next ones take the room');
  await store.control({ routineId: TRIGGER, expectedVersion: logic.getRoutineOrTrigger(TRIGGER)!.version, action: 'pause',
    actorId: 'user_owner', actorClass: 'member', idempotencyKey: 'pause' });
  assert.deepEqual(await send([note(900), note(901)]), [200, { status: 'paused' }]);
});

test('a large request that was kept before does not wait for the store once for each of its events', async () => {
  const asked: number[] = [];
  let waiting = 0;
  const app = createEventIngressRoutes({ now: () => NOW, identity: open, settings: () => ({ getSetting: async () => SECRET }), routines: () => ({
    getEventSource: async () => ({ routineId: TRIGGER, scheme: 'attio', filter: { types: [], conditions: [] }, secretRevision: 'cs_1' }),
    noteEventSourceHeard: async () => {},
    keepEventOffer: async () => false,
    enqueueEvent: async () => {
      waiting += 1;
      if (waiting === 1) asked.push(0);
      asked[asked.length - 1]! += 1;
      await new Promise((resolve) => setImmediate(resolve));
      waiting -= 1;
      return 'duplicate';
    },
  }) });
  const body = JSON.stringify({ webhook_id: 'w', events: Array.from({ length: 410 }, (_, record) => ({ event_type: 'note.created', id: { record } })) });
  const response = await app.request(`/webhooks/${TRIGGER}`, { method: 'POST', body, headers: { 'attio-signature': createHmac('sha256', SECRET).update(body).digest('hex') } });
  assert.deepEqual([response.status, await response.json()], [200, { status: 'duplicate' }]);
  assert.deepEqual(asked, [...Array<number>(20).fill(20), 10], 'each is asked about, twenty together');
});

test('one request asks for no event twice, and for no more than any sender puts in one', async (t) => {
  const { post, kept } = await address(t, { scheme: 'klaviyo' });
  const time = new Date(NOW).toUTCString();
  const send = (data: object[]) => {
    const body = JSON.stringify({ data, meta: {} });
    return post(body, { 'klaviyo-signature': createHmac('sha256', SECRET).update(body + time).digest('hex'), 'klaviyo-timestamp': time });
  };
  const same = Array.from({ length: 1_000 }, () => ({ external_id: 'a', topic: 'event:klaviyo.sent_sms' }));
  assert.deepEqual(await send(same), [200, { status: 'queued' }]);
  assert.equal(kept().length, 1);
  assert.deepEqual(await send([...same, { external_id: 'b' }]), [413, { error: 'too_many_events' }]);
  assert.equal(kept().length, 1);
});

test('HubSpot is let in by the password in its Authorization header, which nothing else on the way reads', async (t) => {
  const { post, kept, disk } = await address(t, { scheme: 'hubspot', filter: { types: ['deal.won'], conditions: [] }, correlationPath: 'id' });
  const deal = (changed: string, event = 'deal.won') => JSON.stringify({ event, id: '1', changed_at: changed, name: 'Acme renewal' });
  const field = JSON.stringify({ ...JSON.parse(deal('0', 'deal.lost')), verification_token: TOKEN });
  assert.deepEqual(await post(field, { authorization: SECRET }), [200, { status: 'filtered' }], 'a field with that name does not make it Notion\'s offer');
  for (const wrong of [`Bearer ${SECRET}`, 'another']) assert.deepEqual(await post(deal('1'), { authorization: wrong }), [401, { error: 'signature_refused' }]);
  const answers = [];
  for (const body of [deal('1'), deal('1'), deal('2'), deal('3', 'deal.lost')]) answers.push((await post(body, { authorization: SECRET }))[1] as { status: string });
  assert.deepEqual(answers.map(({ status }) => status), ['queued', 'duplicate', 'queued', 'filtered']);
  assert.equal(kept().length, 2);
  assert.ok(!disk().includes(SECRET));
});

test('a sender that cannot sign is let in by its password, and one without it learns nothing', async (t) => {
  const { post, kept, disk } = await address(t, { scheme: 'datadog', filter: { types: ['monitor.triggered'], conditions: [] }, correlationPath: 'monitor_id' });
  const alert = (transition: string, id = '1') => JSON.stringify({ id, transition, monitor_id: '4321', title: 'Checkout is slow' });
  const headers = { 'x-chickpea-secret': SECRET };
  assert.deepEqual(await post(alert('Triggered'), { 'x-chickpea-secret': 'another' }), [401, { error: 'signature_refused' }]);
  assert.deepEqual(await post(alert('Triggered'), signed(alert('Triggered'))), [401, { error: 'signature_refused' }]);
  assert.deepEqual([await post(alert('Triggered'), headers), await post(alert('Triggered'), headers), await post(alert('Recovered'), headers), await post(alert('Triggered', '2'), headers)]
    .map(([, answer]) => (answer as { status: string }).status), ['queued', 'duplicate', 'filtered', 'queued']);
  assert.equal(new Set(kept().map(({ correlation_hash }) => correlation_hash)).size, 1);
  assert.ok(!disk().includes(SECRET));
});

const TOKEN = `secret_first${'aB3'.repeat(13)}`;
const offer = (token = TOKEN) => JSON.stringify({ verification_token: token });
const READY = [200, { status: 'ready' }];
/** What is kept after an answer. */
const later = () => new Promise((resolve) => setTimeout(resolve, 20));
/** A Notion trigger that has no secret yet. */
async function unverified(t: TestContext, source: Partial<RoutineEventSource> = {}) {
  const kit = await address(t, { scheme: 'notion', ...source });
  await kit.settings.deleteSetting(eventSourceSecretKey(TRIGGER));
  const offered = async () => { await later(); return kit.settings.getSetting(eventSourceOfferKey(TRIGGER)); };
  return { ...kit, offered };
}

test('what Notion offers is kept for its owner, encrypted, and no later one takes its place', async (t) => {
  const { post, offered, disk, kept, settings } = await unverified(t);
  assert.deepEqual(await post(offer(), {}), READY);
  assert.equal(await offered(), TOKEN);
  assert.ok(!disk().includes(TOKEN));
  const next = TOKEN.replace('first', 'next');
  assert.deepEqual(await post(offer(next), { 'x-notion-signature': 'sha256=00' }), READY, 'with a signature that nothing can check yet');
  assert.equal(await offered(), TOKEN, 'its owner may have taken the first to Notion by now');
  // Until its owner says that Notion took it, neither opens anything.
  const event = JSON.stringify({ id: 'e1', type: 'page.created', timestamp: new Date(NOW).toISOString() });
  for (const token of [TOKEN, next]) {
    assert.deepEqual(await post(event, { 'x-notion-signature': `sha256=${createHmac('sha256', token).update(event).digest('hex')}` }), [401, { error: 'signature_refused' }]);
  }
  assert.deepEqual(kept(), []);
  await settings.deleteSetting(eventSourceOfferKey(TRIGGER));
  await post(offer(next), {});
  assert.equal(await offered(), next, 'once the first was refused');
});

test('whoever offers a secret gets one answer, whatever is at the address and whatever becomes of it', async (t) => {
  const answered = async (kit: Awaited<ReturnType<typeof address>>, path?: string) => {
    const response = await kit.app.request(path ?? `/webhooks/${TRIGGER}`, { method: 'POST', body: offer() });
    await later();
    return JSON.stringify([response.status, [...response.headers], await response.text()]);
  };
  const waiting = await unverified(t);
  const right = await answered(waiting);
  assert.equal(await waiting.offered(), TOKEN);
  assert.equal(await answered(waiting, '/webhooks/trigger_unknown'), right);

  const verified = await address(t, { scheme: 'notion' });
  assert.equal(await answered(verified), right, 'one that has a secret');
  assert.equal(await verified.settings.getSetting(eventSourceOfferKey(TRIGGER)), undefined);
  assert.equal(await verified.settings.getSetting(eventSourceSecretKey(TRIGGER)), SECRET);

  for (const scheme of ['github', 'datadog', 'standard_webhooks'] as const) {
    const other = await unverified(t, { scheme });
    assert.equal(await answered(other), right, scheme);
    assert.equal(await other.offered(), undefined, scheme);
  }
  const closed = await unverified(t);
  closed.auth.control = { healthGate: 'recovery_only' } as AuthControl;
  assert.equal(await answered(closed), right, 'one that is closed for repair');
  assert.equal(await closed.offered(), undefined);

  const lines = t.mock.method(console, 'error', () => {});
  const down = await unverified(t);
  down.auth.down = true;
  assert.equal(await answered(down), right, 'one whose store does not answer');
  assert.doesNotMatch(JSON.stringify(lines.mock.calls.map((call) => call.arguments)), /secret_/);
  assert.equal(lines.mock.callCount(), 1);
});

test('what is nearly an offer is refused as any unsigned request is, and is not read past a kilobyte', async (t) => {
  const { post, offered } = await unverified(t);
  const padded = (size: number) => `${offer()}${' '.repeat(size - offer().length)}`;
  for (const wrong of ['', '{}', 'not json', offer('https://evil.example/open_this_page'), offer('short'), JSON.stringify({ verification_token: TOKEN, type: 'page.created' }), padded(1_025), padded(300_000)]) {
    assert.deepEqual(await post(wrong, {}), [401, { error: 'signature_refused' }], wrong.slice(0, 80));
  }
  assert.equal(await offered(), undefined);
  assert.deepEqual(await post(padded(1_024), {}), READY);
  assert.equal(await offered(), TOKEN);
});

test('an offer goes when the trigger gets its secret, and none is kept beside one', async (t) => {
  const { logic, settings, post, offered } = await unverified(t);
  await post(offer(), {});
  assert.equal(await offered(), TOKEN);
  const seal = (key: string, value: string) => (settings as unknown as { seal(key: string, value: string): Promise<never> }).seal(key, value);
  assert.equal(await logic.saveEventSecret({ routineId: TRIGGER, replaces: 'cs_other', secret: await seal(eventSourceSecretKey(TRIGGER), TOKEN) }), false);
  assert.equal(await offered(), TOKEN, 'a secret that was not saved leaves it');
  assert.equal(await logic.saveEventSecret({ routineId: TRIGGER, replaces: null, secret: await seal(eventSourceSecretKey(TRIGGER), TOKEN) }), true);
  assert.equal(await offered(), undefined);
  // One that was on its way when the secret was saved.
  assert.equal(await logic.keepEventOffer(TRIGGER, await seal(eventSourceOfferKey(TRIGGER), TOKEN)), false);
  await assert.rejects(async () => logic.keepEventOffer(TRIGGER, await seal(eventSourceSecretKey(TRIGGER), TOKEN)), /something else/, 'an offer is never written where the secret goes');
  assert.equal(await logic.keepEventOffer('trigger_gone', await seal(eventSourceOfferKey('trigger_gone'), TOKEN)), false);
  assert.equal(await offered(), undefined);
  const event = JSON.stringify({ id: 'e1', type: 'page.created', timestamp: new Date(NOW).toISOString() });
  assert.deepEqual(await post(event, { 'x-notion-signature': `sha256=${createHmac('sha256', TOKEN).update(event).digest('hex')}` }), [200, { status: 'queued' }]);
});
