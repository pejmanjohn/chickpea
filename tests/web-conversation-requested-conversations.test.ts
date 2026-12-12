import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { WebClient } from '@slack/web-api';

import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import {
  CHANNEL_CREATE_RECEIPT_CODEC,
  SLACK_CHANNEL_CREATE_RECEIPT_PREFIX,
  SlackChannelCreateService,
  type ChannelCreateReceipt,
} from '../src/slack/channel-creation/service.ts';
import { GroupDmReceipts } from '../src/slack/group-dm/receipts.ts';
import { SlackGroupDmService } from '../src/slack/group-dm/service.ts';
import { slackConversationFacts } from '../src/slack/reading/authority.ts';
import { peopleNamedInRequest } from '../src/slack/requested-conversations/people.ts';
import { RequestReceipt } from '../src/slack/requested-conversations/receipts.ts';
import { bindWebConversation } from '../src/slack/web-conversation-binding.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { WebChatStoreLogic } from '../src/web-chat/store.ts';

const WORKSPACE = 'T0WORK';
const REQUESTER = 'U0REQ';

/** Slack as it is: it knows the people and the new conversation, and no web conversation. */
function slack() {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const answer = (method: string, body: (args: Record<string, any>) => Record<string, unknown>) =>
    async (args: Record<string, unknown>) => {
      calls.push([method, args]);
      return { ok: true, ...body(args) };
    };
  const client = {
    users: { info: answer('users.info', ({ user }) => ({ user: { id: user, team_id: WORKSPACE } })) },
    conversations: {
      info: answer('conversations.info', ({ channel }) => {
        if (String(channel).startsWith('Dweb_')) {
          throw Object.assign(new Error('channel_not_found'), {
            code: 'slack_webapi_platform_error', data: { ok: false, error: 'channel_not_found' },
          });
        }
        return { channel: { id: channel, team_id: WORKSPACE, is_channel: true, is_member: true } };
      }),
      create: answer('conversations.create', ({ name }) => ({ channel: { id: 'C0NEW', name, is_private: true } })),
      invite: answer('conversations.invite', () => ({ channel: { id: 'C0NEW' } })),
      members: answer('conversations.members', () => ({ members: [] })),
      setPurpose: answer('conversations.setPurpose', () => ({})),
      open: answer('conversations.open', () => ({ channel: { id: 'G0NEW' } })),
    },
    chat: { postMessage: answer('chat.postMessage', ({ channel }) => ({ channel, ts: '1800000000.000200' })) },
  } as unknown as WebClient;
  return { client, calls };
}

async function askedIn(t: { after(fn: () => void): void }, bound: boolean) {
  const db = openStateDb(':memory:');
  const settings = new SqliteSettingsStore(':memory:');
  t.after(() => { db.close(); settings.close(); });
  const logic = new WebChatStoreLogic(db, () => 1_800_000_000_000, 1);
  const { channelId } = logic.open({ workspaceId: WORKSPACE, agentId: 'agent_scout', membershipId: 'mem_req', slackUserId: REQUESTER });
  const chickpea = slack();
  const workspace = { client: chickpea.client, botUserId: 'U0BOT' };
  const asked = bound
    ? await bindWebConversation(workspace, WORKSPACE, channelId, () => ({ execute: async (request) => logic.execute(request) }))
    : workspace;
  const current = { channelId, threadTs: '1800000000.000001', messageTs: '1800000000.000001' };
  const shared = {
    workspaceId: WORKSPACE,
    requesterSlackUserId: REQUESTER,
    namedPeople: peopleNamedInRequest('bring in <@U0SAM>', undefined),
    currentConversation: { current, conversation: slackConversationFacts(asked.client, current) },
    chickpeaBot: chickpea.client,
    persona: { username: 'Scout' },
    assertStanding: async () => {},
    routeRepliesToAgent: async () => {},
  };
  return {
    calls: chickpea.calls,
    createChannel: () => new SlackChannelCreateService({
      ...shared,
      receipt: new RequestReceipt<ChannelCreateReceipt>(settings, `${SLACK_CHANNEL_CREATE_RECEIPT_PREFIX}turn`, CHANNEL_CREATE_RECEIPT_CODEC),
      agentAccess: async () => ({ status: 'not_needed' }),
    }).create({ name: 'acme-renewal', visibility: 'private', people: ['U0SAM'], message: 'Kickoff.' }),
    startGroupDm: () => new SlackGroupDmService({ ...shared, receipts: new GroupDmReceipts(settings, 'turn') })
      .start(['U0SAM'], 'Here is where we landed.'),
  };
}

for (const [tool, run, made, status] of [
  ['channel creation', 'createChannel', 'conversations.create', 'created'],
  ['a group DM', 'startGroupDm', 'conversations.open', 'posted'],
] as const) {
  test(`${tool} asked for in a web conversation checks that conversation on its own client and writes with Chickpea's`, async (t) => {
    const web = await askedIn(t, true);
    const result = await web[run]();
    assert.equal(result.status, status, JSON.stringify(result));
    const methods = web.calls.map(([method]) => method);
    assert.ok(methods.includes(made) && methods.includes('chat.postMessage'), methods.join());
    assert.doesNotMatch(JSON.stringify(web.calls), /Dweb_/, 'Slack is never asked about the web conversation');

    const unbound = await askedIn(t, false);
    const refused = await unbound[run]();
    assert.equal(refused.status, 'refused', 'Slack\'s own answer for a web id stops the tool');
    assert.equal(unbound.calls.some(([method]) => method === made), false);
  });
}
