import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';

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
    const channel = async (id: string) => {
      if (id !== 'C_PUBLIC') throw new Error('unused');
      return { id, private: false, member: true, archived: false };
    };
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
      placementFacts: { lookupChannel: channel, listMemberChannels: async () => [] } as never,
    };
    return Promise.all([resolveWebChatDmAccess(input), resolveWebChatAccess(input)]);
  };
  return { identity, config, owner, other, access, asked };
}

test('the chat rule admits the person a Slack DM would: a linked, active, full workspace member', async (t) => {
  const w = await world(t);
  assert.deepEqual(await w.access(), ['allowed', 'allowed']);
  assert.deepEqual(w.asked, ['U_OWNER', 'U_OWNER'], 'Slack\'s record of the person is read each time');
  assert.deepEqual(await w.access({ member: 'fails' }), ['unavailable', 'unavailable'], 'Slack not answering is never allowed');
});

test('Web Chat checks member and placement together before asking for private channels', async (t) => {
  const { identity, config, owner, other } = await world(t);
  await config.updateAgent(AGENT, { editPolicy: 'all_workspace_members' }, (await config.getAgent(AGENT)).revision);
  await config.putAgentChannelGrant({
    workspaceId: TEAM, channelId: 'C_PRIVATE', agentId: AGENT, status: 'active',
    createdByMembershipId: owner.membership.id, channelIsPrivate: true,
  });
  const channels = new Set(['C_PRIVATE']);
  let privateChannel = true;

  async function decide(last: 'member' | 'channel', profile: 'full' | 'guest' | 'missing' = 'full') {
    const gate = Promise.withResolvers<void>();
    const calls: string[] = [];
    const decision = resolveWebChatAccess({
      workspaceId: TEAM, agentId: AGENT, slackUserId: 'U_OTHER', membershipId: other.resolution.membership.id,
      identity, config,
      async slackMember(id) {
        calls.push('member ' + id);
        if (last === 'member') await gate.promise;
        if (profile === 'missing') throw new Error('Slack did not answer.');
        return slackMember(id, TEAM, { restricted: profile === 'guest' });
      },
      placementFacts: {
        async lookupChannel(id) {
          calls.push('channel ' + id);
          if (last === 'channel') await gate.promise;
          return { id, private: privateChannel, member: true, archived: false };
        },
        async listMemberChannels(id) {
          calls.push('list ' + id);
          return new Set(channels);
        },
      },
    }).then(result => { calls.push('decided'); return result; });

    // Drain the in-memory lookups while keeping one Slack response pending.
    // Release it before asserting so a serial implementation also finishes.
    await setImmediate();
    const pending = [...calls].sort();
    gate.resolve();
    const result = await decision;
    assert.deepEqual(pending, ['channel C_PRIVATE', 'member U_OTHER']);
    assert.deepEqual(calls.slice(2), privateChannel && profile === 'full' ? ['list U_OTHER', 'decided'] : ['decided']);
    return result;
  }

  assert.equal(await decide('member'), 'allowed');
  channels.clear();
  assert.equal(await decide('channel'), 'denied');
  assert.equal(await decide('channel', 'missing'), 'unavailable');
  assert.notEqual(await decide('member', 'guest'), 'allowed');
  privateChannel = false;
  assert.equal(await decide('member'), 'allowed');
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

test('a person who may DM the Agent but not edit it may not chat', async (t) => {
  const w = await world(t);
  assert.ok('resolution' in w.other && w.other.resolution);
  const member = { membershipId: w.other.resolution.membership.id, slackUserId: 'U_OTHER' };
  assert.deepEqual(await w.access(member), ['denied', 'denied'], 'an Agent in no Channel answers its creator');
  // In a public Channel the Agent answers every full member in a DM; editing it is still its creator's and the Admins'.
  await w.config.putAgentChannelGrant({
    workspaceId: TEAM, channelId: 'C_PUBLIC', agentId: AGENT, status: 'active', createdByMembershipId: w.owner.membership.id,
  });
  assert.deepEqual(await w.access(member), ['allowed', 'denied']);
  assert.deepEqual(await w.access(), ['allowed', 'allowed']);
});
