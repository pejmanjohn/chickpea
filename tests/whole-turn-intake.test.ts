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
function refused(decision: ReturnType<typeof classifyWholeTurnIntake>) {
  assert.equal(decision.kind, 'refuse');
  assert.deepEqual(Object.keys(decision).sort(), ['kind', 'reason']);
}
const hold = { kind: 'hold', messageMicros: '1800000000100000' };
const classify = (payload: unknown) => classifyWholeTurnIntake(installationId, selected, payload);
const message = (fields: Record<string, unknown>) => classify({ ...body, event: { ...event, ...fields } });

test('only explicit ordinary selection for this installation permits ordinary intake', () => {
  const ordinary = { kind: 'ordinary', installationId } as const;
  assert.deepEqual(classifyWholeTurnIntake(installationId, ordinary, body), { kind: 'outside' });
  for (const scope of [ordinary, selected]) {
    refused(classifyWholeTurnIntake('inst_other', scope, body));
    refused(classifyWholeTurnIntake('', { ...scope, installationId: '' }, body));
  }
  for (const scope of [undefined, null, {}, { ...selected, kind: 'unknown' },
    { ...selected, kind: 'ordinary' }, { ...selected, senderUserId: '' }]) {
    refused(classifyWholeTurnIntake(installationId, scope as typeof selected, body));
  }
  refused(classify({ ...body, selected: ordinary }));
});

test('a top-level DM yields only its canonical source time, independent of delivery ID', () => {
  assert.deepEqual(classify(body), hold);
  assert.deepEqual(classify({
    ...body, event_id: 'EvRedelivery', context_team_id: 'T1', is_ext_shared_channel: false,
    event: { ...event, ts: '1800000000.100000', event_ts: '1800000000.10' },
  }), hold);
  assert.deepEqual(message({ text: 'How do I stop a shipment?' }), hold);
  assert.deepEqual(message({ ts: '9999999999.000001' }),
    { kind: 'hold', messageMicros: '9999999999000001' });
});

test('Stop carries the cutoff and optional older target without deciding who may stop it', () => {
  const stop = { kind: 'stop', messageMicros: hold.messageMicros, threadMicros: null };
  for (const text of ['Stop', ' Please stop! ', '<@UBOT>: cancel it.']) {
    assert.deepEqual(message({ text }), stop);
    assert.deepEqual(message({ text, thread_ts: '1800000000.099999' }),
      { ...stop, threadMicros: '1800000000099999' });
  }
  for (const thread_ts of ['0.000000', '1800000000.100000', '1800000000.100001', 'invalid']) {
    refused(message({ text: 'stop', thread_ts }));
  }
  refused(message({ text: 'stop', user: 'U2' }));
  refused(message({ text: 'stop', channel: 'D2' }));
  refused(message({ text: '<@U2> stop' }));
});

test('the verified envelope must identify exactly the enrolled app, workspace and receiving bot', () => {
  for (const fields of [
    { team_id: 'T2' }, { api_app_id: 'A2' }, { context_team_id: 'T2' }, { is_ext_shared_channel: true },
    { event_id: '' }, { event_time: 0 }, { authorizations: [] }, { authorizations: [bot, bot] },
    ...[{ is_enterprise_install: true }, { user_id: 'U2' }, { team_id: 'T2' }, { is_bot: false }]
      .map(change => ({ authorizations: [{ ...bot, ...change }] })),
  ]) refused(classify({ ...body, ...fields }));
  for (const senderUserId of ['UBOT', 'USLACKBOT']) {
    refused(classifyWholeTurnIntake(installationId, { ...selected, senderUserId },
      { ...body, event: { ...event, user: senderUserId } }));
  }
});

test('unknown, non-message, edited, bot and rich events cannot fall through or become Stop', () => {
  for (const type of ['app_mention', 'reaction_added', 'app_home_opened', 'agent_session_stopped',
    'message_changed', 'message_deleted', 'file_shared', 'member_joined_channel', 'future']) {
    refused(message({ type }));
  }
  for (const fields of [
    { thread_ts: '1799999999.9' }, { text: 'status?' }, { text: ' ' }, { text: 'x'.repeat(4001) },
    { text: '<!subteam^S1> help' }, { user: 'U2' }, { channel_type: 'mpim' }, { channel: 'C1' },
    { event_ts: '1800000000.11' }, { ts: '0.0' }, { ts: '1800000000.1000001' }, { ts: 1 },
  ]) refused(message(fields));
  for (const field of ['subtype', 'message', 'previous_message', 'bot_id', 'bot_profile', 'app_id',
    'edited', 'deleted_ts', 'files', 'attachments', 'blocks', 'app_context', 'future']) {
    refused(message({ text: 'stop', [field]: 'unexpected' }));
  }
  for (const kind of ['event.deliver', 'interaction.agent_selected', 'interaction.channel_agent_add',
    'interaction.ui_action', 'interaction.view_submission']) {
    refused(classify({ kind, envelope: body }));
  }
  for (const payload of [undefined, null, 1, 'stop', [], {}, { ...body, event: null }]) {
    refused(classify(payload));
  }
});

function blocks(...nodes: unknown[]) {
  return [{ type: 'rich_text', block_id: 'block', elements: [{ type: 'rich_text_section', elements: nodes }] }];
}

test('a single unstyled composer node must match the signed message exactly, including for Stop', () => {
  const plain = (text: string) => ({ type: 'text', text });
  const composer = (text: string) => ({
    ...body, token: 'fixture', event_context: 'ECExample', context_team_id: 'T1',
    context_enterprise_id: null, is_ext_shared_channel: false,
    authorizations: [{ ...bot, enterprise_id: null }],
    event: {
      ...event, team: 'T1', client_msg_id: 'd854a78e-6813-4fa6-b1ba-730bb4273aae',
      ts: '1800000000.100000', event_ts: '1800000000.100000', text, blocks: blocks(plain(text)),
    },
  });
  assert.deepEqual(classify(composer(event.text)), hold);
  assert.deepEqual(classify(composer('Stop')), { kind: 'stop', messageMicros: hold.messageMicros, threadMicros: null });
  for (const text of [event.text, 'Stop']) {
    const payload = composer(text);
    const node = plain(text);
    for (const change of [
      blocks(plain(text === 'Stop' ? event.text : 'Stop')), blocks({ ...node, style: { bold: true } }),
      blocks({ ...node, type: 'link' }), blocks(node, node), blocks(node, { type: 'user', user_id: 'U2' }),
      blocks(), [...blocks(node), ...blocks(node)], [{ ...blocks(node)[0], unexpected: true }],
    ]) refused(classify({ ...payload, event: { ...payload.event, blocks: change } }));
  }
});

test('untrusted metadata, Slack markup and invalid times refuse with only a category', () => {
  for (const fields of [
    { event_time: 1.1 }, { event_time: '1800000000' }, { event_context: 1 }, { future: true },
    { context_enterprise_id: 'E1' }, { authorizations: [{ ...bot, enterprise_id: 'E1' }] },
  ]) assert.deepEqual(classify({ ...body, ...fields }), { kind: 'refuse', reason: 'shape' });
  for (const ts of ['0180000000.1', '18000000001.1', '0.1', '1.1']) refused(message({ ts }));
  for (const text of ['<#C1>', '<https://example.org|status>', '<@UBOT> hello']) {
    assert.deepEqual(message({ text }), { kind: 'refuse', reason: 'content' });
  }
  assert.deepEqual(message({ team: 'T2' }), { kind: 'refuse', reason: 'scope' });
  assert.deepEqual(message({ client_msg_id: 'bad' }), { kind: 'refuse', reason: 'shape' });
  assert.deepEqual(message({ event_ts: '1800000000.3' }), { kind: 'refuse', reason: 'time' });
  assert.deepEqual(classifyWholeTurnIntake(installationId, undefined, body), { kind: 'refuse', reason: 'selection' });
  assert.deepEqual(classify({ ...body, get event() { throw Error('private'); } }), { kind: 'refuse', reason: 'error' });
});
