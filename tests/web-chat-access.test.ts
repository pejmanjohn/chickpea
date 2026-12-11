import assert from 'node:assert/strict';
import test from 'node:test';

import { SqliteConfigStore } from '../src/config/store.ts';
import { SqliteIdentityStore } from '../src/identity/store.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';
import type { SlackMember } from '../src/slack/transport/types.ts';
import { resolveWebChatAccess, resolveWebChatDmAccess } from '../src/web-chat/access.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';
import { slackMember } from './helpers/slack-members.ts';

const TEAM = 'T_WEB_ACCESS';
const AGENT = 'agent_web_access';

async function world(t: test.TestContext) {
  const identity = new SqliteIdentityStore(':memory:');
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  t.after(() => { identity.close(); config.close(); });
  const owner = await createSlackOwner(identity, { teamId: TEAM, userId: 'U_OWNER', suffix: 'web-access' });
  const other = await identity.provisionSlackMember({ slackTeamId: TEAM, slackUserId: 'U_OTHER' });
  await config.createAgent({
    id: AGENT, name: 'Sprout', instructions: 'Help.', enabled: true,
    creatorMembershipId: owner.membership.id, editPolicy: 'creator_and_admins', lifecycle: 'active',
    configurationGeneration: 1, model: 'openai/gpt-5.6-sol',
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  const asked: string[] = [];
  const access = (overrides: { membershipId?: string; slackUserId?: string; member?: Partial<SlackMember> | 'fails' } = {}) => {
    const input = {
      workspaceId: TEAM, agentId: AGENT,
      membershipId: overrides.membershipId ?? owner.membership.id,
      slackUserId: overrides.slackUserId ?? 'U_OWNER',
      identity, config,
      slackMember: async (id: string) => {
        asked.push(id);
        if (overrides.member === 'fails') throw new Error('Slack did not answer.');
        return slackMember(id, TEAM, overrides.member);
      },
      placementFacts: { lookupChannel: async () => { throw new Error('unused'); }, listMemberChannels: async () => [] } as never,
    };
    return Promise.all([resolveWebChatDmAccess(input), resolveWebChatAccess(input)]);
  };
  return { identity, owner, other, access, asked };
}

test('the chat rule admits the person a Slack DM would: a linked, active, full workspace member', async (t) => {
  const w = await world(t);
  assert.deepEqual(await w.access(), ['allowed', 'allowed']);
  assert.deepEqual(w.asked, ['U_OWNER', 'U_OWNER'], 'Slack\'s record of the person is read each time');
  assert.deepEqual(await w.access({ member: 'fails' }), ['unavailable', 'unavailable'], 'Slack not answering is never allowed');
});

test('a guest, a deactivated Slack user, a bot and a member of another workspace may not chat', async (t) => {
  const w = await world(t);
  for (const member of [
    { restricted: true }, { ultraRestricted: true }, { stranger: true }, { deleted: true }, { bot: true },
    { teamId: 'T_ELSEWHERE' },
  ]) {
    assert.deepEqual(await w.access({ member }), ['denied', 'denied'], JSON.stringify(member));
  }
});

test('a suspended membership may not chat, though Slack still shows a full member', async (t) => {
  const w = await world(t);
  await w.identity.setMembershipAccessOverlay({
    membershipId: w.owner.membership.id, organizationId: w.owner.membership.organizationId, accessStatus: 'suspended',
  });
  assert.deepEqual(await w.access(), ['denied', 'denied']);
  assert.deepEqual(w.asked, [], 'refused before Slack is asked');
});

test('a membership and a Slack user that are not the same person may not chat', async (t) => {
  const w = await world(t);
  assert.ok('resolution' in w.other && w.other.resolution);
  for (const pair of [
    { slackUserId: 'U_OTHER' },
    { membershipId: w.other.resolution.membership.id },
    { slackUserId: 'U_NOBODY' },
    { membershipId: 'membership_nobody' },
  ]) {
    assert.deepEqual(await w.access(pair), ['denied', 'denied'], JSON.stringify(pair));
  }
  assert.deepEqual(w.asked, []);
});
