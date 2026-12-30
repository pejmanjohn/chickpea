import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { AppStores } from '../src/config/state-backend.ts';
import { createManagedConnectionProviderRegistry } from '../src/connections/managed.ts';
import { wholeTurnManagedReaders } from '../src/connections/whole-turn-readers.ts';
import { MAX_READS } from '../src/sandbox/antigravity/read-catalog.ts';
import { withAdmissionFixture } from './helpers/admission-fixture.ts';

const workspaceId = 'T1', agentId = 'agent_support';
const calendars = 'calendar.calendars.list', events = 'calendar.events.list', create = 'calendar.events.create';
const list = 'google_calendar_list_calendars', find = 'google_calendar_list_events';
const first = { callId: 'lookup', remainingAfter: MAX_READS - 1 };

async function fixture(t: TestContext, { config, identity, usage }: AppStores) {
  const unexpected = t.mock.fn(async (): Promise<never> => assert.fail('Discovery started a managed operation'));
  const providers = createManagedConnectionProviderRegistry([{
    id: 'composio', validate: unexpected, execute: unexpected, revoke: unexpected,
  }]);
  t.after(() => assert.equal(unexpected.mock.callCount(), 0));
  const member = async (slackUserId: string) =>
    (await identity.provisionSlackMember({ slackTeamId: workspaceId, slackUserId })).resolution.membership.id;
  const alice = await member('UALICE'), bob = await member('UBOB');

  async function add(ownerMembershipId: string, label: string, allowedCapabilities: string[]) {
    const id = 'connection_' + label.toLowerCase();
    await config.createAgentOwnedConnection({
      account: {
        id, workspaceId, label, ownerKind: 'member', ownerMembershipId, createdByMembershipId: ownerMembershipId,
        providerId: 'google', lifecycle: 'ready', secretRefId: 'fixture_slot_' + id,
        policy: {
          kind: 'managed', adapterId: 'composio', toolkit: 'googlecalendar',
          principalRef: 'fixture_person_' + id, accountRef: 'fixture_remote_' + id,
          allowedCapabilities: [calendars, events, create],
        },
      },
      binding: { agentId, connectionAccountId: id, providerId: 'google', enabled: true, allowedCapabilities },
    });
    return id;
  }
  const harbor = await add(alice, 'Harbor', [calendars, events, create]);
  const garden = await add(bob, 'Garden', [events]);

  function discover(actorMembershipId: string, requestText = 'List my meetings.', reservedToolNames: string[] = []) {
    return wholeTurnManagedReaders({
      input: {
        workspaceId, agentId, actorMembershipId, providers, stores: { config, identity, usage },
        requestText, reservedToolNames,
        usageCorrelation: { operationId: 'operation_fixture', runId: 'run_fixture', runExecutionId: 'execution_fixture' },
      },
      authorized: async () => true, execute: unexpected, screen: unexpected,
    });
  }
  return { alice, bob, harbor, garden, add, discover };
}

test('the same Agent exposes each requester’s own Calendar reads and keeps account details on the host', async t => {
  await withAdmissionFixture(async ({ stores }) => {
    const { alice, bob, harbor, garden, discover } = await fixture(t, stores);
    for (const [actor, accountId, names] of [[alice, harbor, [list, find]], [bob, garden, [find]]] as const) {
      const { catalog, ambiguous, selections } = await discover(actor);
      assert.deepEqual(ambiguous, []);
      assert.deepEqual(selections, [{ group: 'google:calendar', providerId: 'google', accountId }]);
      assert.deepEqual(catalog.tools.map(tool => tool.name), names);
      const descriptor = JSON.stringify(catalog.tools);
      for (const hidden of [alice, bob, agentId, harbor, garden, 'Harbor', 'Garden', 'fixture_', 'operation_fixture']) {
        assert(!descriptor.includes(hidden));
      }
    }
  });
});

test('Calendar choice precedes read filtering, even when one candidate grants only a write', async t => {
  await withAdmissionFixture(async ({ stores }) => {
    const { alice, harbor, add, discover } = await fixture(t, stores);
    await add(alice, 'Studio', [create]);
    const pending = await discover(alice);
    assert.deepEqual(pending.catalog.tools, []);
    assert.deepEqual(pending.selections, []);
    assert.deepEqual(pending.ambiguous, [{ providerId: 'google', choices: [
      { label: 'Harbor', scope: 'personal' }, { label: 'Studio', scope: 'personal' },
    ] }]);
    const chosen = await discover(alice, 'List meetings on Harbor today.');
    assert.deepEqual(chosen.selections, [{ group: 'google:calendar', providerId: 'google', accountId: harbor }]);
    assert.deepEqual(chosen.ambiguous, []);
    assert.deepEqual(chosen.catalog.tools.map(tool => tool.name), [list, find]);
    assert.deepEqual((await discover(alice, 'Use Studio today.')).catalog.tools, []);
  });
});

test('managed discovery preserves reserved names and validates ordinary inputs before admission', async t => {
  await withAdmissionFixture(async ({ stores }) => {
    const { alice, harbor, discover } = await fixture(t, stores);
    const reserved = await discover(alice, 'List my meetings.', [find]);
    assert.deepEqual(reserved.catalog.tools.map(tool => tool.name), [list]);
    assert.equal(reserved.catalog.prepare(find, {}, first), undefined);
    const { catalog } = await discover(alice);
    for (const { inputSchema } of catalog.tools) {
      assert.equal(inputSchema.type, 'object');
      assert.equal(inputSchema.additionalProperties, false);
    }
    for (const [name, args] of [
      [list, [] as unknown as Record<string, unknown>], [list, { maxResults: 0 }], [list, { maxResults: 251 }], [list, { maxResults: '1' }],
      [list, { accountId: harbor }], [find, { calendarId: ' ' }], [find, { showDeleted: 1 }],
      [find, { sendUpdates: 'all' }], [events, {}],
    ] as const) assert.equal(catalog.prepare(name, args, first), undefined, name);
    assert(catalog.prepare(list, { maxResults: 250, pageToken: 'page-2' }, first));
    assert(catalog.prepare(find, { calendarId: 'calendar-1', singleEvents: true }, first));
  });
});

test('losing the chosen account before admission never starts a task or switches calendars', async t => {
  await withAdmissionFixture(async ({ stores }) => {
    const { alice, harbor, add, discover } = await fixture(t, stores);
    const { catalog } = await discover(alice);
    const run = catalog.prepare(list, {}, first);
    assert(run);
    await add(alice, 'Studio', [calendars]);
    const binding = await stores.config.getAgentConnectionBindingForAccount(harbor);
    assert(binding);
    await stores.config.putAgentConnectionBinding({ ...binding, enabled: false });
    await assert.rejects(run(new AbortController().signal), /Managed read unavailable/);
  });
});
