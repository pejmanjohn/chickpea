import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyWholeTurnIntake } from '../src/slack/whole-turn-intake.ts';

const installationId = 'inst_direct';
const selected = {
  kind: 'private', installationId, workspaceId: 'T1', appId: 'A1',
  botUserId: 'UBOT', channelId: 'D1', senderUserId: 'U1',
} as const;
const bot = { team_id: 'T1', user_id: 'UBOT', is_bot: true, is_enterprise_install: false };
const event = {
  type: 'message', channel_type: 'im', channel: 'D1', user: 'U1',
  ts: '1800000000.1', text: 'When did the order ship?',
};
const body = {
  type: 'event_callback', team_id: 'T1', api_app_id: 'A1', event_id: 'EvTest1',
  event_time: 1800000000, authorizations: [bot], event,
};
const refused = { kind: 'refuse' };
const hold = { kind: 'hold', messageMicros: '1800000000100000' };
const classify = (payload: unknown) => classifyWholeTurnIntake(installationId, selected, payload);
const message = (fields: Record<string, unknown>) => classify({ ...body, event: { ...event, ...fields } });

test('only explicit ordinary selection for this installation permits ordinary intake', () => {
  const ordinary = { kind: 'ordinary', installationId } as const;
  assert.deepEqual(classifyWholeTurnIntake(installationId, ordinary, body), { kind: 'outside' });
  for (const scope of [ordinary, selected]) {
    assert.deepEqual(classifyWholeTurnIntake('inst_other', scope, body), refused);
    assert.deepEqual(classifyWholeTurnIntake('', { ...scope, installationId: '' }, body), refused);
  }
  for (const scope of [undefined, null, {}, { ...selected, kind: 'unknown' },
    { ...selected, kind: 'ordinary' }, { ...selected, senderUserId: '' }]) {
    assert.deepEqual(classifyWholeTurnIntake(installationId, scope as typeof selected, body), refused);
  }
  assert.deepEqual(classify({ ...body, selected: ordinary }), refused);
});

test('a top-level DM yields only its canonical source time, independent of delivery ID', () => {
  assert.deepEqual(classify(body), hold);
  assert.deepEqual(classify({
    ...body, event_id: 'EvRedelivery', context_team_id: 'T1', is_ext_shared_channel: false,
    event: { ...event, ts: '1800000000.100000', event_ts: '1800000000.10' },
  }), hold);
  assert.deepEqual(message({ text: 'How do I stop a shipment?' }), hold);
  assert.deepEqual(message({ ts: '999999999999.000001' }),
    { kind: 'hold', messageMicros: '999999999999000001' });
});

test('Stop carries the cutoff and optional older target without deciding who may stop it', () => {
  const stop = { kind: 'stop', messageMicros: hold.messageMicros, threadMicros: null };
  for (const text of ['Stop', ' Please stop! ', '<@UBOT>: cancel it.']) {
    assert.deepEqual(message({ text }), stop);
    assert.deepEqual(message({ text, thread_ts: '1800000000.099999' }),
      { ...stop, threadMicros: '1800000000099999' });
  }
  for (const thread_ts of ['0.000000', '1800000000.100000', '1800000000.100001', 'invalid']) {
    assert.deepEqual(message({ text: 'stop', thread_ts }), refused);
  }
  assert.deepEqual(message({ text: 'stop', user: 'U2' }), refused);
  assert.deepEqual(message({ text: 'stop', channel: 'D2' }), refused);
  assert.deepEqual(message({ text: '<@U2> stop' }), refused);
});

test('the verified envelope must identify exactly the enrolled app, workspace and receiving bot', () => {
  for (const fields of [
    { team_id: 'T2' }, { api_app_id: 'A2' }, { context_team_id: 'T2' }, { is_ext_shared_channel: true },
    { event_id: '' }, { event_time: 0 }, { authorizations: [] }, { authorizations: [bot, bot] },
    ...[{ is_enterprise_install: true }, { user_id: 'U2' }, { team_id: 'T2' }, { is_bot: false }]
      .map(change => ({ authorizations: [{ ...bot, ...change }] })),
  ]) assert.deepEqual(classify({ ...body, ...fields }), refused);
  for (const senderUserId of ['UBOT', 'USLACKBOT']) {
    assert.deepEqual(classifyWholeTurnIntake(installationId, { ...selected, senderUserId },
      { ...body, event: { ...event, user: senderUserId } }), refused);
  }
});

test('unknown, non-message, edited, bot and rich events cannot fall through or become Stop', () => {
  for (const type of ['app_mention', 'reaction_added', 'app_home_opened', 'agent_session_stopped',
    'message_changed', 'message_deleted', 'file_shared', 'member_joined_channel', 'future']) {
    assert.deepEqual(message({ type }), refused);
  }
  for (const fields of [
    { thread_ts: '1799999999.9' }, { text: 'status?' }, { text: ' ' }, { text: 'x'.repeat(4001) },
    { text: '<!subteam^S1> help' }, { user: 'U2' }, { channel_type: 'mpim' }, { channel: 'C1' },
    { event_ts: '1800000000.11' }, { ts: '0.0' }, { ts: '1800000000.1000001' }, { ts: 1 },
  ]) assert.deepEqual(message(fields), refused);
  for (const field of ['subtype', 'message', 'previous_message', 'bot_id', 'bot_profile', 'app_id',
    'edited', 'deleted_ts', 'files', 'attachments', 'blocks', 'app_context', 'future']) {
    assert.deepEqual(message({ text: 'stop', [field]: 'unexpected' }), refused, field);
  }
  for (const kind of ['event.deliver', 'interaction.agent_selected', 'interaction.channel_agent_add',
    'interaction.ui_action', 'interaction.view_submission']) {
    assert.deepEqual(classify({ kind, envelope: body }), refused);
  }
  for (const payload of [undefined, null, 1, 'stop', [], {}, { ...body, event: null }]) {
    assert.deepEqual(classify(payload), refused);
  }
});
