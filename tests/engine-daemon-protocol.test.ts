import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import * as v from 'valibot';

import { linkRequest, MAX_ENGINE_MEDIA_LINK_BYTES } from '../src/sandbox/native/practice-worker.ts';
import { daemonHealth, daemonReply, daemonRequest, ENGINE_DAEMON_PROTOCOL, MAX_HOLD_MS } from '../src/sandbox/native/daemon-protocol.ts';

const job = {
  hostId: 'engine_a', harness: 'claude-code', model: 'anthropic/claude-sonnet-4-6', fundingId: 'owner',
  instanceId: 'instance', submissionId: randomUUID(), generation: 1, expiresAt: Date.now() + 90_000,
};
const startCommand = { kind: 'start', turn: { instructions: 'Read only.', message: 'Order?', reads: [] } };
const launch = { placeholder: 'sk-ant-oat01-cpe-' + 'a1'.repeat(16), maxModelRequests: 4 };
const prepare = { v: ENGINE_DAEMON_PROTOCOL, kind: 'prepare', engine: 'claude-code', launch };
const start = { v: ENGINE_DAEMON_PROTOCOL, kind: 'claim', nonce: randomUUID(), firstPermit: 1, request: { job, command: startCommand } };
const poll = { v: ENGINE_DAEMON_PROTOCOL, kind: 'command', holdMs: 2000, request: { job, command: { kind: 'poll' } } };

const accepts = (schema: v.GenericSchema, value: unknown) => v.safeParse(schema, value).success;

test('a new Claude start needs a reader that understands its output bound, legacy starts still parse', () => {
  const old = v.strictObject({ instructions: v.string(), message: v.string(), reads: v.array(v.unknown()), effort: v.optional(v.string()) });
  const turn = { ...startCommand.turn, effort: 'high', maxOutputTokens: 128_000 };
  assert.ok(accepts(linkRequest, start.request));
  assert.ok(accepts(old, startCommand.turn));
  assert.ok(!accepts(old, turn));
  const request = { job, command: { ...startCommand, turn } };
  assert.ok(accepts(linkRequest, request));
  assert.ok(!accepts(linkRequest, { ...request, command: { ...request.command, turn: { ...turn, maxOutputTokens: 128_001 } } }));
});

test('mixed daemon versions cannot prepare, claim or accept replies in either direction', () => {
  const old = v.object({ v: v.literal(5) });
  for (const message of [prepare, start, poll]) {
    assert.equal(accepts(old, message), false);
    assert.equal(accepts(daemonRequest, { ...message, v: 5 }), false);
  }
  const reply = { v: ENGINE_DAEMON_PROTOCOL, boot: 'b', ok: true, reply: {} };
  assert.equal(accepts(old, reply), false);
  assert.equal(accepts(daemonReply, { ...reply, v: 5 }), false);
  assert.ok(accepts(daemonRequest, { ...prepare, launch: { ...launch, maxModelRequests: 65_536 } }));
  assert.equal(accepts(daemonRequest, { ...prepare, launch: { ...launch, maxModelRequests: 65_537 } }), false);
});

test('only a claim carries both the first permit and start projection', () => {
  assert.ok(accepts(daemonRequest, prepare));
  assert.ok(accepts(daemonRequest, start));
  assert.ok(accepts(daemonRequest, poll));
  assert.ok(accepts(daemonRequest, { ...poll, holdMs: 0, request: { job, command: { kind: 'permit', seq: 3 } } }));
});

test('a daemon request outside the protocol is refused', () => {
  const refused: [string, unknown][] = [
    ['old start wire', { v: 3, kind: 'start', launch, request: start.request }],
    ['separate first permit', { ...poll, request: { job, command: { kind: 'permit', seq: 1 } } }],
    ['wrong permit', { ...start, firstPermit: 2 }],
    ['private prewarm', { ...prepare, request: start.request }],
    ['start without a start command', { ...start, request: { job, command: { kind: 'poll' } } }],
    ['command that starts', { ...poll, request: { job, command: startCommand } }],
    ['real-looking token as placeholder', { ...prepare, launch: { ...launch, placeholder: 'sk-ant-oat01-' + 'a'.repeat(40) } }],
    ['uppercase placeholder', { ...prepare, launch: { ...launch, placeholder: launch.placeholder.toUpperCase() } }],
    ['no model requests', { ...prepare, launch: { ...launch, maxModelRequests: 0 } }],
    ['hold beyond the limit', { ...poll, holdMs: MAX_HOLD_MS + 1 }],
    ['negative hold', { ...poll, holdMs: -1 }],
    ['old command', { ...poll, v: 2 }],
    ['old start', { ...start, v: 2 }],
    ['extra field', { ...poll, extra: true }],
    ['foreign job shape', { ...poll, request: { job: { ...job, submissionId: 'not-a-uuid' }, command: { kind: 'poll' } } }],
    ['launch on a command', { ...poll, launch }],
  ];
  for (const [name, value] of refused) assert.equal(accepts(daemonRequest, value), false, name);
});

test('a daemon reply is either a reply or one named error, always with the boot id', () => {
  assert.ok(accepts(daemonReply, { v: ENGINE_DAEMON_PROTOCOL, boot: 'b', ok: true, reply: { anything: 1 } }));
  for (const error of ['busy', 'foreign', 'invalid', 'internal']) assert.ok(accepts(daemonReply, { v: ENGINE_DAEMON_PROTOCOL, boot: 'b', ok: false, error }));
  assert.equal(accepts(daemonReply, { v: ENGINE_DAEMON_PROTOCOL, boot: 'b', ok: false, error: 'lost' }), false);
  assert.equal(accepts(daemonReply, { v: ENGINE_DAEMON_PROTOCOL, ok: true, reply: {} }), false);
  assert.equal(accepts(daemonReply, { v: ENGINE_DAEMON_PROTOCOL, boot: 'b', ok: true, reply: {}, error: 'busy' }), false);
  assert.ok(accepts(daemonHealth, { ok: true, boot: 'b', protocol: 6 }));
  assert.equal(accepts(daemonHealth, { ok: true, boot: 'b', protocol: 2 }), false);
});

test('only a protocol 6 restore carries up to 8192 completed calls', () => {
  const call = { name: 'save', callId: 'toolu_save', args: { note: 'order' }, output: 'refused', error: true };
  const withCalls = (restore: unknown[]) => ({ ...prepare, kind: 'restore', request: start.request, launch: { ...launch, restore } });
  assert.ok(accepts(daemonRequest, withCalls(Array(8192).fill(call))));
  assert.equal(accepts(daemonRequest, withCalls(Array(8193).fill(call))), false);
  assert.equal(accepts(daemonRequest, withCalls([{ ...call, error: false }])), false);
  assert.equal(accepts(daemonRequest, withCalls([{ ...call, callId: '' }])), false);
  assert.equal(accepts(daemonReply, { v: 2, boot: 'b', ok: true, reply: {} }), false);
});

test('a file check needs completed calls, a bounded previous answer and the continuation', () => {
  const restore = [{ name: 'bash', callId: 'toolu_shell', args: {}, output: 'finished' }];
  const fileCheck = { previousAnswer: '文'.repeat(1024 * 1024), continuation: 'Check files.' };
  const acceptsLaunch = (fields: object) => accepts(daemonRequest, { ...prepare, kind: 'restore', request: start.request, launch: { ...launch, ...fields } });
  assert.ok(acceptsLaunch({ restore, fileCheck }));
  assert.equal(acceptsLaunch({ fileCheck }), false);
  assert.equal(acceptsLaunch({ restore: [], fileCheck }), false);
  assert.equal(acceptsLaunch({ restore, fileCheck: { ...fileCheck, previousAnswer: fileCheck.previousAnswer + '!' } }), false);
  assert.equal(acceptsLaunch({ restore, fileCheck: { previousAnswer: 'Done.' } }), false);
});

test('prepare and restore bind a known engine to its own placeholder format', () => {
  const codex = { ...prepare, engine: 'codex', launch: { ...launch, placeholder: 'cpe-codex-' + 'ab'.repeat(16) } };
  for (const valid of [prepare, codex]) {
    for (const msg of [valid, { ...valid, kind: 'restore', request: { ...start.request, job: { ...job, harness: valid.engine } },
      launch: { ...valid.launch, restore: [{ name: 'echo', callId: 'old', args: {}, output: 'done' }] } }]) {
      assert.ok(accepts(daemonRequest, msg));
      for (const engine of ['unknown', 'constructor', valid.engine === 'codex' ? 'claude-code' : 'codex']) {
        assert.equal(accepts(daemonRequest, { ...msg, engine }), false);
      }
    }
  }
});

test('protocol six rejects four and five at health, readiness and every command', () => {
  assert.equal(accepts(daemonHealth, { ok: true, boot: 'b', protocol: 5 }), false);
  assert.equal(accepts(daemonHealth, { ok: true, boot: 'b', protocol: 4 }), false);
  assert.equal(accepts(daemonReply, { v: 4, boot: 'b', ok: false, error: 'invalid' }), false);
  for (const request of [prepare, start, poll]) assert.equal(accepts(daemonRequest, { ...request, v: 4 }), false);
});

test('only successful native engine results can carry one image up to 8 MiB', () => {
  const bytes = Buffer.alloc(8 * 1024 * 1024);
  bytes.set([255, 216, 255]);
  const image = { mediaType: 'image/jpeg', bytes: bytes.toString('base64') };
  const images = [image];
  const command = { kind: 'result', seq: 2, output: '\u0000'.repeat(128_000), images };
  const request = { ...poll, request: { job, command } };
  assert.ok(accepts(daemonRequest, request));
  assert.equal(accepts(linkRequest, request.request), false, 'ordinary practice is text only');
  assert.ok(Buffer.byteLength(JSON.stringify(request)) < MAX_ENGINE_MEDIA_LINK_BYTES);
  const formats = [
    ['image/png', Buffer.from('89504e470d0a1a0a', 'hex')], ['image/jpeg', Buffer.from('ffd8ff', 'hex')],
    ['image/gif', Buffer.from('GIF87a')], ['image/gif', Buffer.from('GIF89a')], ['image/webp', Buffer.from('RIFF1234WEBP')],
  ] as const;
  for (const [mediaType, data] of formats) {
    const acceptsImage = (bytes: Buffer) => accepts(daemonRequest, { ...poll, request: { job, command: {
      ...command, images: [{ mediaType, bytes: bytes.toString('base64') }],
    } } });
    assert.ok(acceptsImage(data));
    assert.equal(acceptsImage(data.subarray(0, -1)), false);
  }
  // A valid JPEG prefix cannot mask an invalid interior, misplaced padding
  // or nonzero unused bits in the final base64 quartet.
  for (const suffix of ['AQ==', 'AAE=', 'AQID', 'AR==', 'AAF=', 'AQ', 'AA==AAAA', 'A-__AAAA', 'A AAAAAA']) {
    const canonical = ['AQ==', 'AAE=', 'AQID'].includes(suffix);
    const candidate = { ...image, bytes: '/9j/' + suffix };
    assert.equal(accepts(daemonRequest, { ...poll, request: { job, command: { ...command, images: [candidate] } } }), canonical);
  }
  for (const fields of [
    { error: true }, { images: [] }, { images: Array(2).fill({ ...image, bytes: '/9j/' }) },
    { images: [{ ...image, bytes: Buffer.concat([bytes, Buffer.alloc(1)]).toString('base64') }] },
    { images: [{ ...image, mediaType: 'image/png' }] }, { images: [{ ...image, extra: true }] },
    { images: [{ ...image, bytes: '/9j/\n' }] }, { images: [{ ...image, mediaType: 'image/gif' }] },
    { images: [{ ...image, mediaType: 'image/tiff' }] },
  ]) assert.equal(accepts(daemonRequest, { ...poll, request: { job, command: { ...command, ...fields } } }), false);
  assert.equal(accepts(daemonRequest, { ...poll, request: { job: { ...job, harness: 'codex' }, command } }), true);

  const call = { name: 'lookup', callId: 'toolu_1', args: {}, output: 'receipt' };
  const restore = { ...prepare, kind: 'restore', request: start.request, launch: { ...launch, restore: [call] } };
  assert.ok(accepts(daemonRequest, restore));
  for (const invalid of [
    { ...restore, launch: { ...launch, restore: [{ ...call, images }] } },
    { ...restore, launch: { ...restore.launch, images } }, { ...prepare, launch: { ...launch, images } },
    { ...start, request: { job, command: { ...startCommand, turn: { ...startCommand.turn, images } } } },
    { ...poll, request: { job, command: { kind: 'poll', images } } },
    ...[prepare, start, poll, restore].map(value => ({ ...value, images })),
  ]) assert.equal(accepts(daemonRequest, invalid), false);
});
