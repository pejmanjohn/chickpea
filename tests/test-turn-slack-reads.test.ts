/**
 * A practice run reads Slack as its caller, the way their direct message
 * with the Agent would: Lists, channels, threads, canvases and people they
 * can reach where the Agent may read. It is in no Slack conversation, so
 * nothing in Slack is current and DM rules apply.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { closeNodeStateStores, getConfigStore, getIdentityStore, getSettingsStore } from '../src/config/state-backend.ts';
import type { CustomAgentConfig } from '../src/config/types.ts';
import { assertSlackListsAccess } from '../src/slack/lists/tools.ts';
import { SlackListsService } from '../src/slack/lists/service.ts';
import { ListWriteLedger } from '../src/slack/lists/writes.ts';
import { authorizeSlackRead } from '../src/slack/reading/authority.ts';
import { SlackReadError } from '../src/slack/reading/errors.ts';
import { turnSlackReadAuthority } from '../src/slack/reading/tools.ts';
import {
  practicePrincipal,
  principalManagementSignal,
  runSpeaker,
  type SlackPracticePrincipal,
} from '../src/slack/run-principal.ts';
import { withEnv } from './helpers/env.ts';
import { LIST_URL, StrictListsFake } from './helpers/slack-lists.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

/** The Lists fake's workspace. */
const WORKSPACE = 'TWORK';
const CALLER = 'UCALLER';
const BOT = 'UCHICKPEA';
const PRACTICE_CHANNEL = 'test_abcdefghijklmnopqrst234567';
const REQUESTER = { timezone: 'Europe/London', askedAt: Date.UTC(2026, 11, 1, 9, 30) };
const AGENT: CustomAgentConfig = {
  id: 'agent_practice', kind: 'user', revision: 1, name: 'Reviews', instructions: 'Report on the review List.',
  enabled: true, skills: [], mcpServers: [], apiConnections: [], repositories: [],
};

/** A test run's plan as practicePrincipal reads it. */
const practicePlan = (actorMembershipId: string) => ({
  agentId: AGENT.id, actorMembershipId,
  conversation: { workspaceId: WORKSPACE, channelId: PRACTICE_CHANNEL, threadTs: 'test', surface: 'test' },
}) as RuntimePlanV2;

async function withCaller<T>(run: (plan: RuntimePlanV2) => Promise<T>): Promise<T> {
  return withEnv({ TAG_DB_PATH: ':memory:', SLACK_STATE_DB_PATH: ':memory:', CHICKPEA_AUTH_DB_PATH: ':memory:' }, async () => {
    closeNodeStateStores();
    try {
      const caller = await createSlackOwner(getIdentityStore(), { teamId: WORKSPACE, userId: CALLER, suffix: 'practice_reads' });
      await getConfigStore().createAgent({ ...AGENT, creatorMembershipId: caller.membership.id });
      return await run(practicePlan(caller.membership.id));
    } finally {
      closeNodeStateStores();
    }
  });
}

function principal(plan: RuntimePlanV2, facts: { admittedListIds?: string[]; speakerBotUserId?: string } = {}): SlackPracticePrincipal {
  const resolved = practicePrincipal(plan, { userId: CALLER, ...facts }, REQUESTER, 'practice:probe');
  assert.ok(resolved);
  return resolved;
}

test('a practice principal is the caller in a DM of no Slack conversation, speaking as the bot their DM would', async () => {
  await withCaller(async (plan) => {
    const practice = principal(plan, { admittedListIds: ['FEXISTING'] });
    assert.deepEqual({ ...practice, speaker: undefined }, {
      origin: 'practice', agentId: AGENT.id, workspaceId: WORKSPACE, channelId: PRACTICE_CHANNEL, conversationKind: 'im',
      slackUserId: CALLER, runKey: 'practice:probe', thread: undefined, watermark: '1796117400.000000',
      admittedListIds: ['FEXISTING'], requesterTimezone: 'Europe/London', speaker: undefined,
    });
    assert.deepEqual(await runSpeaker(undefined, practice), { kind: 'chickpea_as_agent' });
    assert.deepEqual(await runSpeaker(undefined, principal(plan, { speakerBotUserId: 'UAPPBOT' })), { kind: 'own_bot', botUserId: 'UAPPBOT' });
    assert.deepEqual(principalManagementSignal(practice), {
      origin: 'practice', agentId: AGENT.id, workspaceId: WORKSPACE, channelId: PRACTICE_CHANNEL, threadTs: '',
      conversationKind: 'im', slackUserId: CALLER,
    });
    assert.equal(practicePrincipal({ ...plan, conversation: { ...plan.conversation, surface: 'slack' } } as unknown as RuntimePlanV2,
      { userId: CALLER }, REQUESTER, 'practice:probe'), undefined, 'only a test run plan practices');
  });
});

test('a practice run reads an admitted List as its caller, and no one else', async () => {
  await withCaller(async (plan) => {
    const practice = principal(plan, { admittedListIds: ['FEXISTING'] });
    const access = () => assertSlackListsAccess(plan, principalManagementSignal(practice), getConfigStore(), getIdentityStore());
    assert.equal((await access()).id, AGENT.id, 'a direct message needs no Channel grant');
    await assert.rejects(assertSlackListsAccess(plan, principalManagementSignal({ ...practice, slackUserId: 'UOTHER' }),
      getConfigStore(), getIdentityStore()), /active Chickpea access/);

    const fake = new StrictListsFake();
    fake.lists.get('FEXISTING')!.items.push({ id: 'RecREVIEW', list_id: 'FEXISTING', fields: [{ column_id: 'ColTITLE', value: 'Review the export', text: 'Review the export' }] } as never);
    const lists = new SlackListsService({
      workspaceId: practice.workspaceId, call: fake.call,
      ledger: new ListWriteLedger(getSettingsStore(), practice.workspaceId, practice.runKey),
      admittedListIds: practice.admittedListIds, timezone: practice.requesterTimezone,
    });
    const read = await lists.readList(LIST_URL);
    assert.equal(read.status, 'read');
    assert.deepEqual(fake.calls.map(({ method }) => method), ['slackLists.items.list']);
  });
});

/** A Slack client that answers as Slack: no conversation has the practice run's ID. */
function slackClient(members: Record<string, readonly string[]>) {
  const asked: string[] = [];
  const notFound = () => Object.assign(new Error('An API error occurred: channel_not_found'), {
    code: 'slack_webapi_platform_error', data: { ok: false, error: 'channel_not_found' },
  });
  return {
    asked,
    conversations: {
      async info({ channel }: { channel: string }) {
        asked.push(channel);
        if (!members[channel]) throw notFound();
        return { ok: true, channel: { id: channel, name: channel.toLowerCase(), is_member: members[channel]!.includes(BOT), context_team_id: WORKSPACE } };
      },
      async members({ channel }: { channel: string }) {
        if (!members[channel]) throw notFound();
        return { ok: true, members: [...members[channel]!] };
      },
    },
  };
}

test('a practice run reads a channel its caller is in, refuses one they are not in, and asks Slack nothing of its own conversation', async () => {
  await withCaller(async (plan) => {
    for (const channelId of ['CIN', 'COUT']) {
      await getConfigStore().putAgentChannelGrant({
        workspaceId: WORKSPACE, channelId, agentId: AGENT.id, createdByMembershipId: plan.actorMembershipId!,
        channelLabel: channelId.toLowerCase(), status: 'active',
      }, 0, 'system');
    }
    const client = slackClient({ CIN: [CALLER, BOT], COUT: [BOT] });
    const ports = turnSlackReadAuthority(plan, principal(plan), getConfigStore(), getIdentityStore(), client as never);
    assert.deepEqual(await authorizeSlackRead(ports, 'CIN'), { id: 'CIN', name: 'cin', kind: 'channel', current: false });
    await assert.rejects(authorizeSlackRead(ports, 'COUT'), (error: unknown) =>
      error instanceof SlackReadError && error.code === 'not_available');
    assert.equal(client.asked.includes(PRACTICE_CHANNEL), false, 'its own conversation is no Slack conversation');
  });
});
