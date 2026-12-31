import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { EncryptedCredentialStore } from '../src/config/settings-store.ts';
import { agentSlackAppsHost, configureAgentSlackApps } from '../src/slack/agent-apps/host.ts';
import { writeAppSecrets } from '../src/slack/agent-apps/secrets.ts';
import { generateCredentialKeyring, workerCredentialKeySlot } from '../src/slack/credential-keyring.ts';
import { createGatewaySlackTransport } from '../src/slack/transport/gateway.ts';
import { webTurnFence } from '../src/web-chat/turn-fence.ts';
import { withWorld } from './helpers/web-chat-world.ts';

for (const stays of [true, false]) {
  test(stays
    ? 'Web Chat admits a member of a private Channel only the Agent app can see'
    : 'Web Chat refuses the turn when the Agent app no longer sees the member at routing', async t => {
    const previous = agentSlackAppsHost();
    t.after(() => configureAgentSlackApps(previous));
    configureAgentSlackApps({
      requestUrls: () => ({ events: 'e', interactions: 'i' }), redirectUri: 'r',
      allowUrl: () => 'a', addUrl: () => 'b', mayCreateApps: false,
    });
    await withWorld(async world => {
      const { stores, gateway, logic } = world;
      const member = await stores.identity.provisionSlackMember({ slackTeamId: 'T1', slackUserId: 'U2' });
      assert.ok('resolution' in member && member.resolution);
      const { id: membershipId, role } = member.resolution.membership;
      assert.equal(role, 'member');
      const agent = await stores.config.getAgent('agent_support');
      const appId = 'A0AGENT', installedAt = Date.now();
      await stores.config.updateAgent(agent.id, {
        editPolicy: 'all_workspace_members',
        slackPresence: {
          kind: 'agent_app', requestedHandle: 'support', normalizedHandle: 'support', desiredState: 'active',
          health: 'healthy', avatar: agent.slackPresence!.avatar, released: { userGroupId: 'SSUPPORT' },
          app: {
            state: 'active', at: installedAt, app: { appId, clientId: '1.client' }, icon: 'agent_avatar',
            botUserId: 'UAGENTBOT', installedAt, installedBy: 'U1',
          },
        },
      }, agent.revision);
      await stores.config.putAgentChannelGrant({
        workspaceId: 'T1', channelId: 'C2', agentId: agent.id, status: 'active',
        createdByMembershipId: world.membershipId, channelIsPrivate: true,
      });
      const keyring = generateCredentialKeyring('fixture');
      const platformEnv = {
        CHICKPEA_CREDENTIAL_KEY_CURRENT_ID: keyring.currentKeyId,
        [workerCredentialKeySlot(keyring.currentKeyId)]: keyring.keys[keyring.currentKeyId],
      };
      const unexpected = (): never => assert.fail('No Slack app management during admission');
      await writeAppSecrets({
        credentials: stores.settings as unknown as EncryptedCredentialStore,
        keyring, slack: { rotate: unexpected, revoke: unexpected },
      }, appId, agent.id, { clientSecret: 'client', signingSecret: 'signing', botToken: 'xoxb-agent' }, null);

      const { channelId } = logic.open({ workspaceId: 'T1', agentId: agent.id, membershipId, slackUserId: 'U2' });
      // The installation knows the person but sees none of their Channels.
      world.slack.user = { id: 'U2', name: 'Member' };
      const main = gateway.call.bind(gateway);
      const reads: string[] = [];
      const users: unknown[] = [];
      gateway.call = (method, input) => {
        reads.push(JSON.stringify(input));
        users.push(input.user);
        if (method === 'conversations.info') throw new Error('channel_not_found');
        return main(method, input);
      };
      const own: string[] = [];
      let lists = 0;
      let memberPresent = true;
      t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const method = new URL(request.url).pathname.split('/').at(-1)!;
        const body = new URLSearchParams(await request.text());
        const token = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? body.get('token');
        reads.push(request.url, body.toString());
        own.push(method);
        assert.equal(token, 'xoxb-agent');
        if (method === 'conversations.info') {
          assert.equal(body.get('channel'), 'C2');
          return Response.json({ ok: true, channel: { id: 'C2', is_private: true, is_member: true, is_archived: false } });
        }
        assert.equal(method, 'users.conversations');
        assert.equal(body.get('user'), 'U2');
        lists++;
        return Response.json({ ok: true, channels: memberPresent && (stays || lists === 1) ? [{ id: 'C2' }] : [] });
      });

      const sent = await world.send('m1', 'Hello there.', { channelId, membershipId, slackUserId: 'U2', platformEnv });
      assert.deepEqual(own, ['conversations.info', 'users.conversations', 'conversations.info', 'users.conversations']);
      assert.ok(world.slack.asked.includes('users.info'));
      assert.ok(users.every(user => user === 'U2'));
      assert.ok(world.slack.asked.every(method => method === 'users.info' || method === 'users.conversations'));
      assert.doesNotMatch(reads.join(' '), /Dweb_|Hello|thread_ts/);
      assert.equal(sent.outcome, stays ? 'accepted' : 'not_admitted');
      assert.equal(world.messages(channelId).length, Number(stays));
      assert.equal(world.count('turn_jobs', channelId), Number(stays));
      assert.equal(world.enqueued.length, Number(stays));
      if (stays) {
        const { turn, assignment } = world.enqueued[0]!;
        assert.equal(turn.actorMembershipId, membershipId);
        assert.equal(assignment.agentId, agent.id);
        assert.equal(turn.speaker?.kind, 'chickpea_as_agent');
        const fence = webTurnFence({
          workspaceId: 'T1', channelId, store: stores.webChat!, slack: createGatewaySlackTransport(gateway),
          stores: () => ({
            config: stores.config, identity: stores.identity, agentApps: { env: platformEnv, settings: stores.settings },
          }),
        });
        const subject = { ...turn, agentId: assignment.agentId };
        assert.equal(await fence.authorizeWebTurn(turn), 'allowed');
        assert.equal(await fence.confirmWebTurn(subject), true);
        memberPresent = false;
        assert.equal(await fence.authorizeWebTurn(turn), 'denied');
        assert.equal(await fence.confirmWebTurn(subject), false);
        assert.equal(lists, 4);
        assert.doesNotMatch(reads.join(' '), /Dweb_|Hello|thread_ts/);
      } else {
        assert.deepEqual(world.claims(), []);
      }
    });
  });
}
