import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  conversationKind,
  slackDeliveryNamesWebConversation,
  webConversationIsDmShaped,
} from '../src/slack/conversation-kind.ts';
import { generateCredentialKeyring } from '../src/slack/credential-keyring.ts';
import { HttpDeliveryError, sealDeliveryKey, verifyHttpDelivery, type HttpDeliveryState } from '../src/slack/gateway/http-delivery.ts';
import { parseGatewayFrameText, type GatewayWorkspaceBinding } from '../src/slack/gateway/protocol.ts';
import { slackConversationKind } from '../src/slack/thread-key.ts';
import { uiActionId, uiBlockId, uiSurfaceId, uiValue } from '../src/slack/ui/surface.ts';
import { isWebConversationId } from '../src/slack/web-conversation-id.ts';
import { withDirectSlackInstall } from './helpers/direct-slack-install.ts';

const WEB_CHANNEL = 'Dweb_abcdefghijklmnop';

test('a conversation is web exactly when its channel id is a web id, whatever its Slack kind', () => {
  for (const slackKind of ['im', 'mpim', 'channel'] as const) {
    assert.equal(conversationKind(WEB_CHANNEL, slackKind), 'web');
    assert.equal(conversationKind('D1', slackKind), slackKind);
    assert.equal(conversationKind('DWEB_ABCDEFGHIJKLMNOP', slackKind), slackKind, 'a D prefix alone names no web conversation');
    assert.equal(conversationKind(`${WEB_CHANNEL}x`, slackKind), slackKind);
    assert.equal(webConversationIsDmShaped(WEB_CHANNEL, slackKind), slackKind === 'im');
    assert.equal(webConversationIsDmShaped('C1', slackKind), true);
  }
  assert.equal(slackConversationKind({ source: 'dm_message', channelType: 'im' }), 'im', 'the Slack kind stays a DM\'s');
  assert.equal(isWebConversationId('Dweb_abcdefghijklmno1'), false, '1 is not base32');
});

test('a Slack delivery names a web conversation only as its channel, never in its text', () => {
  const named: unknown[] = [
    { event: { type: 'message', channel: WEB_CHANNEL } },
    { event: { type: 'channel_rename', channel: { id: WEB_CHANNEL } } },
    { event: { type: 'reaction_added', item: { type: 'message', channel: WEB_CHANNEL, ts: '1.000001' } } },
    { type: 'block_actions', channel: { id: WEB_CHANNEL } },
    { type: 'block_actions', container: { type: 'message', channel_id: WEB_CHANNEL } },
  ];
  for (const payload of named) assert.equal(slackDeliveryNamesWebConversation(payload), true, JSON.stringify(payload));
  const unnamed: unknown[] = [
    { event: { type: 'message', channel: 'D1', text: `see ${WEB_CHANNEL}` } },
    { event: { type: 'message', channel: 'D1', blocks: [{ type: 'channel', channel_id: WEB_CHANNEL }] } },
    { type: 'view_submission', view: { private_metadata: WEB_CHANNEL } },
    { type: 'url_verification', challenge: WEB_CHANNEL },
    undefined,
  ];
  for (const payload of unnamed) assert.equal(slackDeliveryNamesWebConversation(payload), false, JSON.stringify(payload));
});

test('a signed Slack event or interaction whose channel is a web id reaches no handler', async () => {
  await withDirectSlackInstall({
    answer: (method, body) => method === 'users.info'
      ? { ok: true, user: { id: body.get('user'), team_id: 'T1', name: 'person', deleted: false, is_bot: false } }
      : undefined,
  }, async ({ stores, calls, deliver }) => {
    const event = (id: string, inner: Record<string, unknown>) => ({
      token: '', team_id: 'T1', api_app_id: 'A1', type: 'event_callback', event_id: id, event_time: 1_800_000_000,
      event: inner,
    });
    const message = (channel: string, user: string) => ({
      type: 'message', channel, channel_type: 'im', user, text: 'Hello there.', ts: '1800000000.000100',
    });
    const click = (channel: string, user: string) => ({
      type: 'block_actions', api_app_id: 'A1', team: { id: 'T1' }, user: { id: user },
      channel: { id: channel }, trigger_id: 'trigger1',
      container: { type: 'message', channel_id: channel, message_ts: '1800000000.000200', is_ephemeral: true },
      actions: [{
        type: 'button', action_id: 'chickpea.host.v1.agent_channel_add', block_id: 'chickpea.host.v1.agent_channel_add',
        value: 'agent_legal', action_ts: '1800000001.000100',
      }],
    });
    const settled = async (seen: () => boolean) => {
      for (let tries = 0; tries < 300 && !seen(); tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(seen(), 'the Slack deliveries were handled');
    };
    const about = (user: string) => calls.filter(({ body }) => body.get('user') === user || body.get('users') === user);

    assert.equal((await deliver('events', event('EvWeb1', message(WEB_CHANNEL, 'UWEB1')))).status, 200);
    assert.equal((await deliver('events', event('EvWeb2', {
      type: 'reaction_added', user: 'UWEB1', reaction: 'eyes', item: { type: 'message', channel: WEB_CHANNEL, ts: '1800000000.000100' },
    }))).status, 200);
    assert.equal((await deliver('interactions', click(WEB_CHANNEL, 'UWEB1'))).status, 200);

    assert.equal((await deliver('events', event('EvSlack1', message('D1', 'USLACK1')))).status, 200);
    assert.equal((await deliver('interactions', click('C1', 'USLACK2'))).status, 200);
    await settled(() => about('USLACK1').length > 0 && about('USLACK2').length > 0);

    assert.deepEqual(about('UWEB1'), [], 'nothing was asked of Slack for the web deliveries');
    assert.deepEqual(calls.filter(({ raw }) => raw.includes(WEB_CHANNEL)), []);
    assert.equal(await stores.slackState.claim('evt:EvWeb2'), true, 'the reaction took no claim');
  });
});

// Defect caught: a Slack click whose control names a web card by id finding that card and being answered from it.
test('a Slack click that names a card in a web conversation is answered as a click that names no card', async () => {
  await withDirectSlackInstall({}, async ({ stores, calls, deliver }) => {
    const now = Date.now();
    const webThread = '1800000000.000100';
    const web = uiSurfaceId(`msg:${WEB_CHANNEL}:${webThread}`, 'host-approval:browser_step');
    await stores.slackState.executeUiSurface!({
      kind: 'put_surface',
      record: {
        id: web, namespace: 'host', workspaceId: 'T1', channelId: WEB_CHANNEL, threadTs: webThread,
        conversationThreadTs: webThread, conversationKind: 'im', agentId: 'agent_a', turnJobId: `msg:${WEB_CHANNEL}:${webThread}`,
        requesterUserId: 'U1',
        spec: { kind: 'approval', approval: 'browser_step', browserActionId: 'a'.repeat(32), description: 'click "Save"', host: 'example.com' },
        status: 'open', messageTs: '1800000000.000300', createdAt: now, updatedAt: now, expiresAt: now + 60_000,
      },
    });
    const { db } = stores.slackState as unknown as { db: { get(sql: string, id: string): unknown } };
    const row = () => ({ ...db.get('SELECT * FROM ui_surfaces WHERE id = ?', web) as object });
    const stored = row();
    const answered = async (surfaceId: string) => {
      calls.length = 0;
      const response = await deliver('interactions', {
        type: 'block_actions', api_app_id: 'A1', team: { id: 'T1' }, user: { id: 'U1' }, channel: { id: 'D1' }, trigger_id: 'trigger1',
        container: { type: 'message', channel_id: 'D1', message_ts: '1800000000.000300', is_ephemeral: false },
        message: { ts: '1800000000.000300', thread_ts: '1800000000.000900' },
        actions: [{
          type: 'button', action_id: uiActionId('host', 'approval', 0), block_id: uiBlockId('host', surfaceId, 1),
          value: uiValue(surfaceId, 0), action_ts: '1800000001.000100',
        }],
      });
      assert.equal(response.status, 200);
      for (let tries = 0; tries < 300 && calls.length === 0; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      await new Promise((resolve) => setTimeout(resolve, 50));
      return calls.map(({ method, raw }) => [method, raw]);
    };

    const forWebCard = await answered(web);
    assert.deepEqual(forWebCard, await answered(uiSurfaceId('msg:D1:1.000001', 'never-stored')));
    assert.deepEqual(forWebCard.map(([method]) => method), ['chat.postEphemeral'], 'Slack is asked nothing about the click\'s message');
    const notice = new URLSearchParams(forWebCard[0]![1]);
    assert.deepEqual([notice.get('channel'), notice.get('thread_ts'), notice.get('text')],
      ['D1', null, 'This has closed. Reply in the thread instead.'], 'the notice names nothing of the web card');
    assert.deepEqual(row(), stored, 'the web card is untouched');
  });
});

test('a gateway frame whose channel is a web id is refused as a protocol error', () => {
  const surfaceId = 'a'.repeat(32);
  const click = {
    protocolVersion: 1, kind: 'interaction.ui_action', deliveryId: 'ui:abc', bindingId: 'binding1',
    workspaceId: 'T1', userId: 'U1', containerType: 'message', channelId: 'C1', messageTs: '1.000002',
    threadTs: '1.000001', isEphemeral: false, viewId: null, actionId: uiActionId('ui', 'question', 0),
    blockId: uiBlockId('ui', surfaceId, 0), actionType: 'button', value: null, selected: [], state: {},
    actionTs: '1.000003', triggerId: 't1',
  };
  const add = {
    protocolVersion: 1, kind: 'interaction.channel_agent_add', deliveryId: 'add:abc', bindingId: 'binding1',
    workspaceId: 'T1', userId: 'U1', channelId: 'C1', setupId: 'setup1', agentId: null,
  };
  const event = (inner: Record<string, unknown>) => ({
    protocolVersion: 1, kind: 'event.deliver', deliveryId: 'evt:abc', bindingId: 'binding1', workspaceId: 'T1',
    envelope: { workspaceId: 'T1', eventId: 'Ev1', eventTime: 1_800_000_000, event: inner },
  });
  const message = { type: 'message', channel: 'D1', channel_type: 'im', user: 'U1', text: 'Hello.', ts: '1.000001' };
  const accepted = [
    click,
    { ...click, containerType: 'view', channelId: null },
    add,
    event(message),
    event({ ...message, text: `see ${WEB_CHANNEL}` }),
  ];
  for (const frame of accepted) assert.doesNotThrow(() => parseGatewayFrameText(JSON.stringify(frame)), JSON.stringify(frame));
  const refused = [
    { ...click, channelId: WEB_CHANNEL },
    { ...add, channelId: WEB_CHANNEL },
    event({ ...message, channel: WEB_CHANNEL }),
    event({ type: 'reaction_added', user: 'U1', reaction: 'eyes', item: { type: 'message', channel: WEB_CHANNEL, ts: '1.000001' } }),
    event({ type: 'agent_session_stopped', channel: WEB_CHANNEL, thread_ts: '1.000001', user: 'U1' }),
  ];
  for (const frame of refused) {
    assert.throws(() => parseGatewayFrameText(JSON.stringify(frame)), /protocol error \(web_conversation\)/, JSON.stringify(frame));
  }
});

test('a signed HTTP gateway delivery whose channel is a web id is refused for good, with a status no retry follows', async () => {
  const binding: GatewayWorkspaceBinding = {
    bindingId: 'binding1', workspaceId: 'T1', appId: 'A1', deploymentId: 'deployment1', clientId: 'client',
    botUserId: 'UBOT', installerSlackUserId: 'U1', sessionUrl: 'wss://gateway.test/session', installedAt: 1,
  };
  const url = 'https://worker.account.workers.dev/slack/gateway/delivery';
  const secret = Buffer.alloc(32, 7).toString('base64url');
  const keyring = generateCredentialKeyring('test');
  const active = await sealDeliveryKey(binding, keyring, { operationId: 'op1', endpointUrl: url, routeRevision: 1, keyId: 'key1', secret });
  const state: HttpDeliveryState = {
    version: 1, bindingId: binding.bindingId, deploymentId: binding.deploymentId, installedAt: 1, mode: 'http', revision: 1, active,
  };
  const key = await crypto.subtle.importKey('raw', Buffer.from(secret, 'base64url'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const verify = async (channel: string) => {
    const body = JSON.stringify({
      protocolVersion: 1, kind: 'gateway.delivery', bindingId: binding.bindingId, workspaceId: 'T1', appId: 'A1',
      deploymentId: binding.deploymentId, routeRevision: 1, keyId: 'key1', issuedAt: 1000,
      delivery: {
        protocolVersion: 1, kind: 'event.deliver', deliveryId: 'evt:abc', bindingId: binding.bindingId, workspaceId: 'T1',
        envelope: {
          workspaceId: 'T1', eventId: 'Ev1', eventTime: 1,
          event: { type: 'message', channel, channel_type: 'im', user: 'U1', text: 'Hello.', ts: '1.000001' },
        },
      },
    });
    const signature = Buffer.from(await crypto.subtle.sign(
      'HMAC', key, new TextEncoder().encode(`chickpea-gateway-http-v1\nPOST\n${url}\n${body}`),
    )).toString('base64url');
    return verifyHttpDelivery({ body, signature, url, binding, state, keyring, now: 1000 });
  };

  // The state store's receiver answers an HttpDeliveryError with its status, and anything else with 503.
  await assert.rejects(verify(WEB_CHANNEL), (error) =>
    error instanceof HttpDeliveryError && error.status === 400 && error.code === 'delivery_invalid');
  assert.equal((await verify('D1')).delivery?.deliveryId, 'evt:abc', 'a Slack delivery is verified as before');
});
