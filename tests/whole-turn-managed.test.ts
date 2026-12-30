import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { AppStores } from '../src/config/state-backend.ts';
import { createManagedConnectionProviderRegistry } from '../src/connections/managed.ts';
import { wholeTurnManagedReaders } from '../src/connections/whole-turn-readers.ts';
import { combineReads } from '../src/sandbox/antigravity/combine-reads.ts';
import { MAX_READS } from '../src/sandbox/antigravity/read-catalog.ts';
import { createReadSession, sessionCatalog } from '../src/sandbox/antigravity/read-session.ts';
import type { ConnectorUsageRecord } from '../src/usage/connectors/types.ts';
import type { UsageStore } from '../src/usage/types.ts';
import { withAdmissionFixture } from './helpers/admission-fixture.ts';

const workspaceId = 'T1', agentId = 'agent_support', connectionAccountId = 'connection_calendar';
const list = 'calendar.calendars.list', lookup = 'calendar.events.list';
const usageCorrelation = { operationId: 'operation_calendar', runId: 'run_calendar', runExecutionId: 'execution_calendar' };
const query = 'Crew briefing';
const answer = 'Crew briefing is in Room 24.';
const allow = async () => true;

for (const scenario of [
  'approved answer', 'initial provider stamp', 'stamp plus account change', 'answer declined',
  'binding narrowed during read',
  'account revoked before review', 'member suspended during review',
] as const) {
  test('whole-turn Calendar lookup with ' + scenario, async t => {
    await withAdmissionFixture(async ({ stores }) => {
      const { config, identity } = stores;
      const actorMembershipId = (await config.getAgent(agentId)).creatorMembershipId!;
      const allowedCapabilities = [list, lookup];
      const { account, binding } = await config.createAgentOwnedConnection({
        account: {
          id: connectionAccountId, workspaceId, ownerKind: 'team', createdByMembershipId: actorMembershipId,
          providerId: 'google', label: 'Crew', secretRefId: 'unused_calendar_slot', lifecycle: 'ready',
          policy: {
            kind: 'managed', adapterId: 'composio', toolkit: 'googlecalendar',
            principalRef: 'fixture_principal', accountRef: 'fixture_account', allowedCapabilities,
          },
        },
        binding: { agentId, connectionAccountId, providerId: 'google', enabled: true, allowedCapabilities },
      });
      // Observe rows only after the ordinary SQLite store has accepted them.
      const attempts: ConnectorUsageRecord[] = [];
      const record: UsageStore['recordConnectorUsage'] = async input => {
        const row = await stores.usage.recordConnectorUsage(input);
        attempts.push(row);
        return row;
      };
      const usage = new Proxy(stores.usage, {
        get(target, key) { return key === 'recordConnectorUsage' ? record : Reflect.get(target, key); },
      });
      const dispatched: string[] = [], screened: string[] = [], reviewed: string[] = [];
      let calendarId = '';
      const providers = createManagedConnectionProviderRegistry([{
        id: 'composio',
        async validate() { assert.fail('unexpected account validation'); },
        async revoke() { assert.fail('unexpected provider mutation'); },
        async execute(call) {
          assert.equal(call.policy.accountRef, 'fixture_account');
          assert.equal(call.mode, 'apply');
          assert.ok(call.revalidateAuthority);
          await call.revalidateAuthority();
          dispatched.push(call.capability);
          if (call.capability === list) {
            if (scenario === 'stamp plus account change') {
              assert(account.policy.kind === 'managed');
              await config.putConnectionAccount({
                ...account, label: 'Changed',
                policy: { ...account.policy, providerGeneration: 3, providerLineage: 'a'.repeat(24) },
              }, account.revision);
            }
            calendarId = randomUUID();
            return { data: { items: [{ id: calendarId, summary: 'Crew', description: 'internal notes' }] } };
          }
          assert.equal(call.capability, lookup);
          assert.deepEqual(call.arguments, { calendarId, query });
          if (scenario === 'binding narrowed during read') {
            await config.putAgentConnectionBinding({ ...binding, allowedCapabilities: [list] });
          }
          return { data: { items: [{ summary: query, location: 'Room 24', description: 'internal notes' }] } };
        },
      }], scenario.includes('stamp') ? { composio: { generation: 3, lineage: 'a'.repeat(24) } } : {});
      const allowed = scenario === 'approved answer' || scenario === 'initial provider stamp';
      // The runner and host grants stay current. Only the connection or member changes.
      const { catalog, discovery } = await wholeTurnManagedReaders({
        input: {
          workspaceId, agentId, actorMembershipId, providers, stores: { config, identity, usage }, usageCorrelation,
          requestText: 'Where is the crew briefing?',
        },
        authorized: allow,
        async execute({ capability, descriptor, args, read }) {
          assert.equal(descriptor?.target, 'managed_connector');
          assert.equal(descriptor?.effect, 'read');
          if (capability === lookup) assert.equal(args.calendarId, calendarId);
          return read();
        },
        async screen({ capability, raw }) {
          screened.push(capability);
          const [item] = JSON.parse(raw).items;
          assert.equal(item.description, 'internal notes');
          if (capability === list) return { output: JSON.stringify({ calendarId: item.id }), more: true };
          assert.equal(item.summary, query);
          return {
            output: JSON.stringify({ room: item.location }), replyOnly: true,
            async reviewReply(text) {
              reviewed.push(text);
              if (scenario === 'member suspended during review') {
                const member = await identity.getMembership(actorMembershipId);
                assert.ok(member);
                await identity.setMembershipAccessOverlay({
                  membershipId: actorMembershipId, organizationId: member.organizationId, accessStatus: 'suspended',
                });
              }
              return text === answer;
            },
          };
        },
      });
      const signal = new AbortController().signal;
      const session = createReadSession(catalog, { signal, authorize: allow });
      t.after(() => session.close());
      const guest = sessionCatalog(session.descriptor, session.exchange);
      const calendars = guest.prepare('google_calendar_list_calendars', {}, {
        callId: 'calendars', remainingAfter: MAX_READS - 1,
      });
      assert.ok(calendars);
      if (scenario === 'stamp plus account change') {
        await assert.rejects(calendars(signal), /Read session unavailable/);
        assert.deepEqual(dispatched, [list]);
        assert.deepEqual(screened, []);
        assert.equal(attempts[0]?.outcome, 'success');
        return;
      }
      const first = await calendars(signal);
      assert.ok(first.more && calendarId);
      if (scenario === 'initial provider stamp') {
        const [adopted] = await config.listConnectionAccounts(workspaceId);
        assert(adopted?.policy.kind === 'managed');
        assert.equal(adopted.revision, account.revision + 1);
        assert.equal(adopted.policy.providerGeneration, 3);
        assert.equal(adopted.policy.providerLineage, 'a'.repeat(24));
        assert(await discovery.declarationsCurrent(['google_calendar_list_events'], signal));
      }
      const selected = JSON.parse(first.output);
      assert.deepEqual(selected, { calendarId });
      const events = guest.prepare('google_calendar_list_events', { ...selected, query }, {
        callId: 'events', remainingAfter: MAX_READS - 2,
      });
      assert.ok(events);
      if (scenario === 'binding narrowed during read') {
        await assert.rejects(events(signal), /Read session unavailable/);
        const current = await config.getAgentConnectionBindingForAccount(connectionAccountId);
        assert.deepEqual(current?.allowedCapabilities, [list]);
        assert.deepEqual(screened, [list]);
        assert.deepEqual(reviewed, []);
      } else {
        const second = await events(signal);
        assert.deepEqual(screened, [list, lookup]);
        assert.ok(second.replyOnly && second.reviewReply);
        const facts = JSON.parse(second.output);
        assert.deepEqual(facts, { room: 'Room 24' });
        if (scenario === 'account revoked before review') {
          await config.putConnectionAccount({ ...account, lifecycle: 'revoked' }, account.revision);
          // Even a page with no matches still depends on the account already used.
          assert.equal(await discovery.declarationsCurrent([], signal), false);
        }
        const proposed = scenario === 'answer declined' ? 'It was cancelled.' : 'Crew briefing is in ' + facts.room + '.';
        const review = second.reviewReply(proposed, signal);
        if (allowed) assert.equal(await review, true);
        else await assert.rejects(Promise.resolve(review), /Read session unavailable/);
        if (scenario === 'member suspended during review') {
          assert.equal((await identity.getMembershipAccessOverlay(actorMembershipId))?.accessStatus, 'suspended');
        }
        assert.deepEqual(reviewed, scenario === 'account revoked before review' ? [] : [proposed]);
        assert.equal(session.approved(proposed), allowed);
      }
      assert.equal(session.approved(answer), allowed);
      assert.deepEqual(dispatched, [list, lookup]);
      // A withdrawn result still incurred a provider call. Both reads remain correlated.
      assert.deepEqual(attempts.map(row => row.capability), [list, lookup]);
      assert.equal(new Set(attempts.map(row => row.attemptId)).size, 2);
      for (const { operationId, runId, runExecutionId, ...row } of attempts) {
        assert.deepEqual({ operationId, runId, runExecutionId }, usageCorrelation);
        assert.deepEqual([row.workspaceId, row.agentId, row.connectionAccountId], [workspaceId, agentId, connectionAccountId]);
        assert.deepEqual([row.effectClass, row.outcome, row.providerToolCallCount], ['read', 'success', 1]);
      }
    });
  });
}

async function addChannels(config: AppStores['config'], actorMembershipId: string) {
  const id = 'connection_channel';
  const allowedCapabilities = ['youtube.channels.get', 'youtube.videos.upload'];
  return config.createAgentOwnedConnection({
    account: {
      id, workspaceId, ownerKind: 'team', createdByMembershipId: actorMembershipId,
      label: 'Channels', providerId: 'google', secretRefId: 'unused_slot', lifecycle: 'ready',
      policy: {
        kind: 'managed', adapterId: 'composio', toolkit: 'youtube', principalRef: 'fixture_principal',
        accountRef: 'fixture_account', allowedCapabilities, resourceConstraints: { channelIds: [
          { handle: 'garden', providerRef: 'UCgarden', label: 'Community' },
          { handle: 'studio', providerRef: 'UCstudio', label: 'Studio' },
        ] },
      },
    },
    binding: {
      agentId, connectionAccountId: id, providerId: 'google', enabled: true, allowedCapabilities,
      resourceConstraints: { channelIds: ['garden'] },
    },
  });
}

test('managed discovery rechecks listed accounts without starting a read or adding a dependency', async t => {
  await withAdmissionFixture(async ({ stores }) => {
    const { config, identity } = stores;
    const actorMembershipId = (await config.getAgent(agentId)).creatorMembershipId!;
    const { binding } = await addChannels(config, actorMembershipId);
    for (const [toolkit, allowedCapabilities] of [
      ['googlecalendar', [list, lookup]], ['gmail', ['gmail.messages.send']],
    ] as const) {
      const id = 'connection_' + toolkit;
      await config.createAgentOwnedConnection({
        account: {
          id, workspaceId, ownerKind: 'team', createdByMembershipId: actorMembershipId,
          label: 'Team ' + toolkit, providerId: 'google', secretRefId: 'fixture_slot_' + id, lifecycle: 'ready',
          policy: {
            kind: 'managed', adapterId: 'composio', toolkit, principalRef: 'fixture_person_' + id,
            accountRef: 'fixture_account_' + id, allowedCapabilities: [...allowedCapabilities],
          },
        },
        binding: {
          agentId, connectionAccountId: id, providerId: 'google', enabled: true, allowedCapabilities: [...allowedCapabilities],
        },
      });
    }
    const unexpected = t.mock.fn(async (): Promise<never> => assert.fail('Discovery started a managed operation'));
    const providers = createManagedConnectionProviderRegistry([{
      id: 'composio', validate: unexpected, execute: unexpected, revoke: unexpected,
    }]);
    const usage = new Proxy(stores.usage, { get() { assert.fail('Discovery accessed usage or quota'); } });
    let live = true, switchHandle = false;
    const { catalog, discovery, current } = await wholeTurnManagedReaders({
      input: {
        workspaceId, agentId, actorMembershipId, providers, stores: { config, identity, usage },
        requestText: 'What can I read?', usageCorrelation,
      },
      async authorized() {
        if (switchHandle) {
          switchHandle = false;
          await config.putAgentConnectionBinding({ ...binding, resourceConstraints: { channelIds: ['studio'] } });
        }
        return live;
      },
      execute: unexpected, screen: unexpected,
    });
    const { toolkits, declarationsCurrent } = discovery;
    assert.equal(discovery.catalog, catalog);
    assert.deepEqual(toolkits, ['googlecalendar', 'youtube']);
    const calendar = 'google_calendar_list_events', channel = 'youtube_get_channel';
    const signal = new AbortController().signal;
    assert(await declarationsCurrent([], signal));
    assert(await declarationsCurrent([calendar, channel], signal));
    for (const name of ['missing', 'gmail_send_message', 'youtube_upload_video', binding.connectionAccountId]) {
      assert.equal(await declarationsCurrent([calendar, name], signal), false);
    }

    // Same tool and account. The binding changes while the host checks the turn.
    switchHandle = true;
    assert.equal(await declarationsCurrent([calendar, channel], signal), false);
    assert.equal(await declarationsCurrent([channel], signal), false);
    assert(await current(signal));
    assert(await declarationsCurrent([calendar], signal));
    assert.equal(await declarationsCurrent([calendar], AbortSignal.abort()), false);
    live = false;
    assert.equal(await declarationsCurrent([calendar], signal), false);
    live = true;
    const member = await identity.getMembership(actorMembershipId);
    assert(member);
    await identity.setMembershipAccessOverlay({
      membershipId: actorMembershipId, organizationId: member.organizationId, accessStatus: 'suspended',
    });
    assert.equal(await declarationsCurrent([calendar], signal), false);
    assert.equal(unexpected.mock.callCount(), 0);
  });
});

test('only the bound handle is offered, and losing the turn during reservation releases unused quota', async () => {
  await withAdmissionFixture(async ({ stores }) => {
    const { config, identity, usage: ledger } = stores;
    const actorMembershipId = (await config.getAgent(agentId)).creatorMembershipId!;
    await addChannels(config, actorMembershipId);
    let live = true;
    const events: string[] = [];
    const providers = createManagedConnectionProviderRegistry([{
      id: 'composio', validate: async () => assert.fail(), revoke: async () => assert.fail(),
      quotaBudget: () => ({ limit: 1, timeZone: 'America/Los_Angeles' }),
      async execute() { events.push('provider'); assert.fail(); },
    }]);
    const usage = new Proxy(ledger, {
      get(target, key) {
        if (key === 'reserveConnectorQuota') return async (...args: Parameters<UsageStore['reserveConnectorQuota']>) => {
          const result = await ledger.reserveConnectorQuota(...args);
          events.push('reserved ' + result.reservationId);
          live = false;
          return result;
        };
        if (key === 'releaseConnectorQuota') return async (...args: Parameters<UsageStore['releaseConnectorQuota']>) => {
          const released = await ledger.releaseConnectorQuota(...args);
          if (released) events.push('released ' + args[0].reservationId);
          return released;
        };
        return Reflect.get(target, key);
      },
    });
    const { catalog } = await wholeTurnManagedReaders({
      input: { workspaceId, agentId, actorMembershipId, providers, stores: { config, identity, usage },
        requestText: 'Which channel is connected?', usageCorrelation },
      authorized: async () => live, execute: async call => call.read(), screen: async () => assert.fail(),
    });
    const name = 'youtube_get_channel';
    assert.deepEqual(catalog.tools.map(tool => tool.name), [name]);
    const descriptor = JSON.stringify(catalog.tools);
    assert.match(descriptor, /"enum":\["garden"\]/);
    assert.doesNotMatch(descriptor, /studio|UCgarden|Community|youtube_upload_video/);
    const first = { callId: 'channel', remainingAfter: MAX_READS - 1 };
    assert(!catalog.prepare(name, { channelHandle: 'studio' }, first));
    const read = catalog.prepare(name, { channelHandle: 'garden' }, first);
    assert(read);
    await assert.rejects(read(new AbortController().signal), /Managed read unavailable/);
    assert.match(events[0]!, /^reserved .+:general_units$/);
    assert.deepEqual(events, [events[0], events[0]!.replace(/^reserved/, 'released')]);
  });
});

test('discovered YouTube reads admit only the bound channel and retain its account for review', async t => {
  await withAdmissionFixture(async ({ stores }) => {
    const { config } = stores;
    const actorMembershipId = (await config.getAgent(agentId)).creatorMembershipId!;
    const { binding } = await addChannels(config, actorMembershipId);
    const name = 'youtube_get_channel', signal = new AbortController().signal;
    const events: string[] = [];
    const providers = createManagedConnectionProviderRegistry([{
      id: 'composio', validate: async () => assert.fail(), revoke: async () => assert.fail(),
      quotaBudget: () => ({ limit: 1, timeZone: 'America/Los_Angeles' }),
      async execute(call) {
        events.push(call.capability);
        assert.deepEqual(call.arguments, { channelHandle: 'garden' });
        return { data: { title: 'Greenhouse' } };
      },
    }]);
    async function turn(channelHandle: string) {
      const { discovery, current } = await wholeTurnManagedReaders({
        input: { workspaceId, agentId, actorMembershipId, providers, stores, usageCorrelation,
          requestText: 'Which YouTube channel is connected?' },
        authorized: allow,
        async execute(call) {
          events.push('admit ' + call.name);
          assert.equal(call.connectionAccountId, binding.connectionAccountId);
          assert.equal(call.remainingAfter, MAX_READS - 2);
          return call.read();
        },
        async screen({ raw }) { return { output: JSON.parse(raw).title, expectedReply: 'Greenhouse' }; },
      });
      const combined = combineReads({
        groups: [], discovery, authorized: allow,
        async review({ reads }) {
          assert.deepEqual(reads, [{ name, callId: 'channel', output: 'Greenhouse' }]);
          return true;
        },
      });
      const session = createReadSession(combined, { signal, authorize: allow });
      t.after(session.close);
      const guest = sessionCatalog(session.descriptor, session.exchange);
      const search = guest.prepare('discover_managed_reads', { query: 'youtube' }, {
        callId: 'search', remainingAfter: MAX_READS - 1,
      });
      assert(search);
      const page = await search(signal);
      assert.doesNotMatch(page.output, /studio|UCgarden|Community|youtube_upload_video/);
      const [tool] = JSON.parse(page.output).tools;
      assert.equal(tool.name, name);
      assert.deepEqual(tool.inputSchema.properties.channelHandle.enum, ['garden']);
      assert.deepEqual(events, []);
      const invoke = guest.prepare('invoke_managed_read', { name, args: { channelHandle } }, {
        callId: 'channel', remainingAfter: MAX_READS - 2,
      });
      assert(invoke);
      if (channelHandle === 'studio') await assert.rejects(invoke(signal), /Read session unavailable/);
      else {
        const result = await invoke(signal);
        assert(result.reviewReply && await result.reviewReply('Greenhouse', signal));
        assert(session.approved('Greenhouse'));
      }
      return current;
    }
    const listed = await turn('studio');
    assert.deepEqual(events, []);
    const used = await turn('garden');
    assert.deepEqual(events, ['admit youtube_get_channel', 'youtube.channels.get']);
    assert(await used(signal));
    await config.putAgentConnectionBinding({ ...binding, resourceConstraints: { channelIds: ['studio'] } });
    assert(await listed(signal));
    assert.equal(await used(signal), false);
  });
});
