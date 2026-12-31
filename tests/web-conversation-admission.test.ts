import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SqliteSlackStateStore } from '../src/slack/claim-store.ts';
import { admitSlackTurn } from '../src/channels/slack-admission.ts';
import type { SlackAgentAskAdmission, SlackFrontDeskAdmission } from '../src/channels/slack-admission-contract.ts';
import type { ResolvedAssignment } from '../src/config/types.ts';
import { createAgentAskCollector } from '../src/slack/agent-asks.ts';
import { handoffCreatedAgentThread, resolveAgentRoute } from '../src/slack/agent-routing.ts';
import { frontDeskConversation } from '../src/slack/front-desk.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import type { UiSurfaceRecord } from '../src/slack/ui/surface.ts';
import { promisify } from '../src/state/async-facade.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { WebChatStoreLogic } from '../src/web-chat/store.ts';
import { withWorld } from './helpers/web-chat-world.ts';
import { type AdmissionFixture, dmTurn, withAdmissionFixture } from './helpers/admission-fixture.ts';

/** The live web conversation each test runs in; the binding answers only a live generation. */
let WEB_CHANNEL = '';
const SUPPORT = '<!subteam^SSUPPORT|@support>';
const BILLING = '<!subteam^SBILLING|@billing>';
const pinned = { webAgentId: 'agent_support' };

function webTurn(ts: string, text: string, extra: Partial<NormalizedSlackTurn> = {}): NormalizedSlackTurn {
  return dmTurn(ts, text, { channelId: WEB_CHANNEL, ...extra });
}

/** Every operation asked of Slack from here on. */
function slackOperations({ gateway }: AdmissionFixture): string[] {
  const asked: string[] = [];
  const call = gateway.call.bind(gateway);
  gateway.call = ((operation: string, ...rest: unknown[]) => {
    asked.push(operation);
    return (call as (...args: unknown[]) => unknown)(operation, ...rest);
  }) as typeof gateway.call;
  return asked;
}

async function withWebConversation(run: (fixture: AdmissionFixture) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-web-admission-'));
  const stateDbPath = join(directory, 'state.db');
  try {
    await withAdmissionFixture(async (fixture) => {
      const db = openStateDb(stateDbPath);
      const logic = new WebChatStoreLogic(db, Date.now, 1);
      fixture.stores.webChat = promisify(logic, { close: () => db.close() });
      // This build's level is still 0: the store is asked as a build that runs web turns.
      const state = new SqliteSlackStateStore(stateDbPath, Date.now, { webConversationLevel: 1 });
      fixture.stores.slackState = state;
      const support = await fixture.stores.config.getAgent('agent_support');
      const membershipId = support.creatorMembershipId!;
      WEB_CHANNEL = logic.open({ workspaceId: 'T1', agentId: 'agent_support', membershipId, slackUserId: 'U1' }).channelId;
      // As the Slack channel builds it: a turn pinned to an Agent carries the conversation's person, read from the store.
      const { admission } = fixture;
      fixture.admission = (turn, overrides) => admission(turn, {
        ...(overrides?.webAgentId ? { web: { conversation: { agentId: overrides.webAgentId, membershipId } } } : {}),
        ...overrides,
      });
      try {
        await run(fixture);
      } finally {
        state.close();
        db.close();
      }
    }, { stateDbPath });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function addBilling({ stores }: AdmissionFixture): Promise<void> {
  const support = await stores.config.getAgent('agent_support');
  await stores.config.createAgent({
    id: 'agent_billing', name: 'billing', instructions: '', enabled: true, lifecycle: 'active',
    model: 'local-stub/admission-core',
    creatorMembershipId: support.creatorMembershipId!, editPolicy: 'creator_and_admins',
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
    slackPresence: {
      requestedHandle: 'billing', normalizedHandle: 'billing', desiredState: 'active',
      health: 'healthy', userGroupId: 'SBILLING',
      avatar: { kind: 'generated', revision: 1, seed: 'billing' },
    },
  });
}

test('a turn in a web conversation is admitted as a DM for the conversation\'s Agent', async () => {
  await withWebConversation(async ({ stores, enqueued, admission }) => {
    const outcome = await admitSlackTurn(await admission(webTurn('6000.000100', 'Hello there.'), pinned));

    assert.equal(outcome.kind, 'admitted');
    assert.equal(enqueued[0]?.assignment.agentId, 'agent_support');
    assert.equal(enqueued[0]?.turn.channelId, WEB_CHANNEL);
    assert.equal((await stores.config.getAgentThreadRoute('T1', WEB_CHANNEL, '6000.000100'))?.agentId, 'agent_support');
  });
});

for (const stays of [true, false]) {
  test(stays
    ? 'a private Channel member can chat with an Agent another person created'
    : 'Web Chat admits nothing when the member leaves the private Channel before routing', async () => {
    await withWorld(async (world) => {
      const { stores, gateway, logic } = world;
      const member = await stores.identity.provisionSlackMember({ slackTeamId: 'T1', slackUserId: 'U2' });
      assert.ok('resolution' in member && member.resolution);
      const { id: membershipId, role } = member.resolution.membership;
      assert.equal(role, 'member');
      assert.notEqual(membershipId, world.membershipId);
      const agent = await stores.config.getAgent('agent_support');
      await stores.config.updateAgent(agent.id, { editPolicy: 'all_workspace_members' }, agent.revision);
      await stores.config.putAgentChannelGrant({
        workspaceId: 'T1', channelId: 'C2', agentId: agent.id, status: 'active', createdByMembershipId: world.membershipId,
      });
      const { channelId } = logic.open({ workspaceId: 'T1', agentId: agent.id, membershipId, slackUserId: 'U2' });
      world.slack.user = { id: 'U2', name: 'Member' };
      const call = gateway.call.bind(gateway);
      const lookups: unknown[] = [];
      gateway.call = async (operation, input) => {
        if (operation === 'conversations.info') {
          return { channel: { id: input.channel, is_private: true, is_member: true, is_archived: false } };
        }
        if (operation === 'users.conversations') {
          lookups.push(input.user);
          return { channels: stays || lookups.length === 1 ? [{ id: 'C2' }] : [] };
        }
        return call(operation, input);
      };
      const sent = await world.send('m1', 'Hello there.', { channelId, membershipId, slackUserId: 'U2' });
      assert.deepEqual(lookups, ['U2', 'U2'], 'the chat rule and routing each ask the installation');
      assert.equal(sent.outcome, stays ? 'accepted' : 'not_admitted');
      assert.equal(world.messages(channelId).length, Number(stays));
      assert.equal(world.count('turn_jobs', channelId), Number(stays));
      assert.equal(world.enqueued.length, Number(stays));
      if (stays) {
        assert.equal(world.enqueued[0]?.turn.actorMembershipId, membershipId);
        assert.equal(world.enqueued[0]?.assignment.agentId, agent.id);
      } else {
        assert.deepEqual(world.claims(), []);
      }
      assert.deepEqual(world.messages(), [], 'the creator’s conversation is untouched');
      assert.deepEqual(world.slack.asked.filter(method => method.startsWith('chat.')), []);
    });
  });
}

test('Web Chat keeps explicit placement facts for both admission and routing', async () => {
  await withWebConversation(async (fixture) => {
    const agent = await fixture.stores.config.getAgent('agent_support');
    await fixture.stores.config.putAgentChannelGrant({
      workspaceId: 'T1', channelId: 'C2', agentId: agent.id, status: 'active', createdByMembershipId: agent.creatorMembershipId!,
    });
    const asked = slackOperations(fixture);
    const input = await fixture.admission(webTurn('6010.000100', 'Hello there.'), pinned);
    assert.ok(input.execution);
    const members: string[] = [];
    input.execution.placementFacts = {
      lookupChannel: async id => ({ id, private: true, member: true, archived: false }),
      listMemberChannels: async id => { members.push(id); return new Set(['C2']); },
    };
    assert.equal((await admitSlackTurn(input)).kind, 'admitted');
    assert.deepEqual(members, ['U1', 'U1']);
    assert.deepEqual(asked.filter(method => method === 'conversations.info' || method === 'users.conversations'), []);
  });
});

test('a web conversation with no Agent named by the host admits nothing, says nothing, and takes no claim', async () => {
  await withWebConversation(async (fixture) => {
    const { stores, enqueued, admission } = fixture;
    const asked = slackOperations(fixture);
    const turn = webTurn('6050.000100', `${SUPPORT} Hello there.`);
    assert.deepEqual(await admitSlackTurn(await admission(turn)), { kind: 'not_admitted' });
    assert.deepEqual(enqueued, []);
    assert.deepEqual(asked.filter((operation) => operation.startsWith('chat.')), [], 'no refusal is posted');
    assert.equal(await stores.config.getAgentThreadRoute('T1', WEB_CHANNEL, '6050.000100'), undefined);
    assert.equal(await stores.slackState.claim('evt:Ev6050.000100'), true);
  });
});

test('a web id under any Slack kind but a DM is not admitted, before anything is asked of Slack', async () => {
  await withWebConversation(async (fixture) => {
    const { stores, enqueued, admission } = fixture;
    const asked = slackOperations(fixture);
    const { channelType: _kind, ...kindless } = webTurn('6100.000300', `${SUPPORT} Hello there.`, { source: 'agent_mention' });
    const notDm: NormalizedSlackTurn[] = [
      webTurn('6100.000100', `${SUPPORT} Hello there.`, { channelType: 'mpim' }),
      webTurn('6100.000200', `${SUPPORT} Hello there.`, { channelType: 'channel', source: 'app_mention' }),
      kindless,
    ];
    for (const turn of notDm) {
      assert.deepEqual(await admitSlackTurn(await admission(turn, pinned)), { kind: 'not_admitted' }, turn.eventId);
      assert.equal(await stores.slackState.claim(`evt:${turn.eventId}`), true, 'no claim was taken');
    }
    assert.deepEqual(enqueued, []);
    assert.deepEqual(asked, []);
  });
});

test('a mention in a web conversation selects no other Agent, hands nothing over, and co-addresses nobody', async () => {
  await withWebConversation(async (fixture) => {
    const { stores, enqueued, admission } = fixture;
    await addBilling(fixture);

    await admitSlackTurn(await admission(dmTurn('6200.000100', `${SUPPORT} Hello there.`)));
    await admitSlackTurn(await admission(dmTurn('6200.000200', `${BILLING} take this.`, { threadTs: '6200.000100' })));
    assert.equal(enqueued[1]?.assignment.agentId, 'agent_billing', 'a Slack DM thread is handed to the mentioned Agent');
    await admitSlackTurn(await admission(dmTurn('6200.000300', `${SUPPORT} ${BILLING} both of you.`)));
    assert.equal(enqueued[2]?.turn.coAddressed?.agents.length, 2, 'a Slack DM co-addresses both');

    await admitSlackTurn(await admission(webTurn('6300.000100', 'Hello there.'), pinned));
    const first = await stores.config.getAgentThreadRoute('T1', WEB_CHANNEL, '6300.000100');
    for (const [ts, text] of [
      ['6300.000200', `${BILLING} take this.`],
      ['6300.000300', `${SUPPORT} ${BILLING} both of you.`],
    ] as const) {
      const outcome = await admitSlackTurn(await admission(webTurn(ts, text, { threadTs: '6300.000100' }), pinned));
      assert.equal(outcome.kind, 'admitted', text);
      const job = enqueued.at(-1);
      assert.equal(job?.assignment.agentId, 'agent_support', text);
      assert.equal(job?.turn.coAddressed, undefined, text);
      assert.equal(job?.assignment.handoffContext, undefined, text);
      assert.equal(job?.assignment.teammates, undefined, 'the Agent is told of nobody to ask');
    }
    assert.deepEqual(await stores.config.getAgentThreadRoute('T1', WEB_CHANNEL, '6300.000100'), first, 'the thread never changed hands');
  });
});

test('a web thread another Agent holds is not taken over for the conversation\'s Agent', async () => {
  await withWebConversation(async (fixture) => {
    const { stores, enqueued, admission } = fixture;
    await addBilling(fixture);
    await admitSlackTurn(await admission(webTurn('6400.000100', 'Hello there.'), pinned));
    const reply = webTurn('6400.000200', 'And again.', { threadTs: '6400.000100' });

    assert.deepEqual(await admitSlackTurn(await admission(reply, { webAgentId: 'agent_billing' })), { kind: 'not_admitted' });
    assert.equal(enqueued.length, 1);
    assert.equal((await stores.config.getAgentThreadRoute('T1', WEB_CHANNEL, '6400.000100'))?.agentId, 'agent_support');
  });
});

test('a web conversation whose Agent the person cannot use is not admitted, and no refusal is posted', async () => {
  await withWebConversation(async (fixture) => {
    const { stores, enqueued, admission } = fixture;
    const asked = slackOperations(fixture);
    await stores.config.createAgent({
      id: 'agent_private', name: 'private', instructions: '', enabled: true, lifecycle: 'active',
      model: 'local-stub/admission-core',
      creatorMembershipId: 'membership_of_someone_else', editPolicy: 'creator_and_admins',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    const turn = webTurn('6450.000100', 'Hello there.');

    assert.deepEqual(await admitSlackTurn(await admission(turn, { webAgentId: 'agent_private' })), { kind: 'not_admitted' });
    assert.deepEqual(await admitSlackTurn(await admission(webTurn('6450.000200', 'Hello there.'), { webAgentId: 'agent_gone' })), { kind: 'not_admitted' });

    const route = (ts: string, fullMember: boolean) => resolveAgentRoute({
      turn: webTurn(ts, 'Hello there.'), surface: 'direct', actor: { channelMember: true, fullMember },
      config: stores.config, authorizeUserAgent: async () => ({ status: 'allowed', audience: 'workspace_members' }), ...pinned,
    });
    assert.deepEqual(await route('6450.000300', false), { kind: 'ignore' }, 'a guest is ignored, where Slack routing denies');
    assert.equal((await route('6450.000400', true)).kind, 'routed');

    assert.deepEqual(enqueued, []);
    assert.deepEqual(asked.filter((operation) => operation.startsWith('chat.')), [], 'a web id is never a Slack channel to answer in');
    for (const ts of ['6450.000100', '6450.000200', '6450.000300']) {
      assert.equal(await stores.config.getAgentThreadRoute('T1', WEB_CHANNEL, ts), undefined, ts);
    }
  });
});

test('a thread in a web conversation is not handed to a created Agent', async () => {
  await withWebConversation(async ({ stores }) => {
    const support = await stores.config.getAgent('agent_support');
    const handoff = (channelId: string) => handoffCreatedAgentThread({
      workspaceId: 'T1', channelId, threadTs: '6470.000100', welcomeMessageTs: '6470.000200',
      agentId: 'agent_support', requesterMembershipId: support.creatorMembershipId!, surface: 'direct',
      config: stores.config,
    });

    await assert.rejects(handoff(WEB_CHANNEL), /web conversation thread is not handed/);
    assert.equal(await stores.config.getAgentThreadRoute('T1', WEB_CHANNEL, '6470.000100'), undefined);
    assert.equal((await handoff('D1')).assignment.agentId, 'agent_support', 'a Slack DM thread is handed over as before');
  });
});

for (const [engine, model] of [['claude-code', 'anthropic/claude-sonnet-4-6'], ['codex', 'openai/gpt-6.1-terra']] as const) {
  test(engine + ' admits a linked web sender independently of who created the Agent', async t => {
    await withWorld(async world => {
      const { enroll, workspaceEnv } = await import('./fixtures/engine-binding.ts');
      await enroll(world.stores.config, 'agent_support', model, engine);
      const get = t.mock.fn(() => { throw new Error('Unexpected prediction'); });
      const platformEnv = { ...workspaceEnv, ENGINE: { idFromName: String, get },
        CHICKPEA_NATIVE_ENGINES: JSON.stringify([{ engine }]) };
      assert.equal((await world.send('member', 'Hello there.', { platformEnv })).outcome, 'accepted');
      assert.equal(world.count('turn_jobs'), 1);
      assert.equal(get.mock.callCount(), 0);
    });
  });
}

test('a setup wake, an ask, and a takeover in a web conversation reach only the conversation\'s Agent', async () => {
  await withWebConversation(async (fixture) => {
    const { enqueued, admission } = fixture;
    await addBilling(fixture);
    await admitSlackTurn(await admission(webTurn('6500.000100', 'Hello there.'), pinned));

    const wake = (ts: string, targetAgentId: string) => {
      const turn = webTurn(ts, 'The key is saved.', {
        threadTs: '6500.000100', source: 'agent_mention',
        setupWake: { setupOperationId: `setup_${targetAgentId}`, notice: 'The key is saved.' },
      });
      const ask: SlackAgentAskAdmission = { kind: 'ask', turn, targetAgentId, messageKey: `msg:${WEB_CHANNEL}:setup-wake:${ts}` };
      return admission(turn, { ask, ...pinned });
    };
    assert.deepEqual(await admitSlackTurn(await wake('6500.000200', 'agent_billing')), { kind: 'not_admitted' });
    assert.equal(enqueued.length, 1, 'a wake that names another Agent queues nothing');

    assert.equal((await admitSlackTurn(await wake('6500.000300', 'agent_support'))).kind, 'admitted');
    assert.equal(enqueued[1]?.assignment.agentId, 'agent_support');
    assert.equal(enqueued[1]?.assignment.threadGuest, undefined);

    const unpinned = await wake('6500.000400', 'agent_support');
    delete unpinned.webAgentId;
    assert.deepEqual(await admitSlackTurn(unpinned), { kind: 'not_admitted' }, 'a wake names no Agent for the conversation');

    const elsewhere = await wake('6500.000500', 'agent_support');
    elsewhere.turn.threadTs = '6500.000500';
    assert.deepEqual(await admitSlackTurn(elsewhere), { kind: 'not_admitted' }, 'a wake opens no thread');
    assert.equal(await fixture.stores.config.getAgentThreadRoute('T1', WEB_CHANNEL, '6500.000500'), undefined);

    const root = webTurn('6500.000100', 'Hello there.');
    const takeover: SlackFrontDeskAdmission = { kind: 'takeover', turn: root, targetAgentId: 'agent_support', outcome: 'refused' };
    assert.deepEqual(await admitSlackTurn(await admission(root, { ask: takeover, ...pinned })), { kind: 'not_admitted' });
    assert.equal(takeover.outcome, 'refused');
    assert.equal(enqueued.length, 2);
  });
});

test('an answer to a card in a web conversation is admitted only for the conversation\'s Agent', async () => {
  await withWebConversation(async (fixture) => {
    const { stores, enqueued, admission } = fixture;
    await addBilling(fixture);
    await admitSlackTurn(await admission(webTurn('6600.000100', 'Hello there.'), pinned));
    const card = async (id: string, patch: Partial<UiSurfaceRecord>) => {
      const response = await stores.slackState.executeUiSurface!({
        kind: 'put_surface',
        record: {
          id: id.repeat(32), namespace: 'ui', workspaceId: 'T1', channelId: WEB_CHANNEL,
          threadTs: '6600.000100', conversationThreadTs: '6600.000100', conversationKind: 'im',
          agentId: 'agent_support', turnJobId: `msg:${WEB_CHANNEL}:6600.000100`, requesterUserId: 'U1',
          spec: { kind: 'actions', actions: { actions: [] } } as unknown as UiSurfaceRecord['spec'],
          status: 'pending_delivery', createdAt: Date.now(), updatedAt: Date.now(), expiresAt: Date.now() + 60_000,
          ...patch,
        },
      });
      assert.ok(response.kind === 'surface' && response.surface);
      return response.surface;
    };
    const answer = (ts: string) => webTurn(ts, 'Chose: Yes', { threadTs: '6600.000100' });

    const unpinned = { surface: await card('a', {}), choice: 0, outcome: 'unavailable' as const };
    assert.deepEqual(await admitSlackTurn(await admission(answer('6600.000200'), { ui: unpinned })), { kind: 'not_admitted' });
    assert.equal(unpinned.outcome, 'unavailable');

    const guestCard = await card('b', {
      namespace: 'host', agentId: 'agent_billing',
      spec: { kind: 'approval', approval: 'workspace_change', proposalId: 'proposal_1' } as unknown as UiSurfaceRecord['spec'],
    });
    const guest = { surface: guestCard, choice: 0, outcome: 'unavailable' as const };
    assert.deepEqual(await admitSlackTurn(await admission(answer('6600.000300'), { ui: guest, ...pinned })), { kind: 'not_admitted' });
    assert.equal(enqueued.length, 1, 'another Agent\'s card starts no turn');

    const own = { surface: await card('c', {}), choice: 0, outcome: 'unavailable' as const };
    const outcome = await admitSlackTurn(await admission(answer('6600.000400'), { ui: own, ...pinned }));
    assert.equal(outcome.kind, 'admitted', `click outcome: ${own.outcome}`);
    assert.equal(enqueued[1]?.assignment.agentId, 'agent_support');
  });
});

test('a reply in a web conversation asks no other Agent, and a web conversation has no front desk', async () => {
  const assignment = {
    runtimeContract: 'chickpea-v1', agentId: 'agent_support', agent: { kind: 'user' },
    teammates: [{ agentId: 'agent_billing', name: 'billing', handle: 'billing' }],
  } as unknown as ResolvedAssignment;
  const asked = async (turn: NormalizedSlackTurn) => {
    let requests = 0;
    const asks = createAgentAskCollector({ turn, assignment, dispatch: async () => { requests += 1; } });
    asks.note({ messageTs: '6700.000200', text: '@billing can you check this order?' });
    await asks.flush('succeeded');
    return requests;
  };
  assert.equal(await asked(dmTurn('6700.000100', 'Hello.')), 1, 'a Slack DM reply asks');
  assert.equal(await asked(webTurn('6700.000100', 'Hello.')), 0);

  assert.equal(frontDeskConversation(dmTurn('6700.000100', 'Hello.')), true);
  assert.equal(frontDeskConversation(webTurn('6700.000100', 'Hello.')), false);
});
