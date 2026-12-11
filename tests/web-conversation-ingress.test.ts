import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  conversationKind,
  slackDeliveryNamesWebConversation,
  webConversationIsDmShaped,
} from '../src/slack/conversation-kind.ts';
import { parseGatewayFrameText } from '../src/slack/gateway/protocol.ts';
import { slackConversationKind } from '../src/slack/thread-key.ts';
import { uiActionId, uiBlockId } from '../src/slack/ui/surface.ts';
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
