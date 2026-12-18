import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import * as v from 'valibot';

import { daemonHealth, daemonReply, daemonRequest, MAX_HOLD_MS } from '../src/sandbox/native/daemon-protocol.ts';

const job = {
  hostId: 'engine_a', harness: 'claude-code', model: 'anthropic/claude-sonnet-4-6', fundingId: 'owner',
  instanceId: 'instance', submissionId: randomUUID(), generation: 1, expiresAt: Date.now() + 90_000,
};
const startCommand = { kind: 'start', turn: { instructions: 'Read only.', message: 'Order?', reads: [] } };
const launch = { placeholder: 'sk-ant-oat01-cpe-' + 'a1'.repeat(16), maxModelRequests: 4 };
const start = { v: 3, kind: 'start', launch, request: { job, command: startCommand } };
const poll = { v: 3, kind: 'command', holdMs: 2000, request: { job, command: { kind: 'poll' } } };

const accepts = (schema: v.GenericSchema, value: unknown) => v.safeParse(schema, value).success;

test('a daemon request carries one link request and a start carries its launch', () => {
  assert.ok(accepts(daemonRequest, start));
  assert.ok(accepts(daemonRequest, poll));
  assert.ok(accepts(daemonRequest, { ...poll, holdMs: 0, request: { job, command: { kind: 'permit', seq: 1 } } }));
});

test('a daemon request outside the protocol is refused', () => {
  const refused: [string, unknown][] = [
    ['start without a start command', { ...start, request: { job, command: { kind: 'poll' } } }],
    ['command that starts', { ...poll, request: { job, command: startCommand } }],
    ['real-looking token as placeholder', { ...start, launch: { ...launch, placeholder: 'sk-ant-oat01-' + 'a'.repeat(40) } }],
    ['uppercase placeholder', { ...start, launch: { ...launch, placeholder: launch.placeholder.toUpperCase() } }],
    ['no model requests', { ...start, launch: { ...launch, maxModelRequests: 0 } }],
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
  assert.ok(accepts(daemonReply, { v: 3, boot: 'b', ok: true, reply: { anything: 1 } }));
  for (const error of ['busy', 'foreign', 'invalid', 'internal']) assert.ok(accepts(daemonReply, { v: 3, boot: 'b', ok: false, error }));
  assert.equal(accepts(daemonReply, { v: 3, boot: 'b', ok: false, error: 'lost' }), false);
  assert.equal(accepts(daemonReply, { v: 3, ok: true, reply: {} }), false);
  assert.equal(accepts(daemonReply, { v: 3, boot: 'b', ok: true, reply: {}, error: 'busy' }), false);
  assert.ok(accepts(daemonHealth, { ok: true, boot: 'b', protocol: 3 }));
  assert.equal(accepts(daemonHealth, { ok: true, boot: 'b', protocol: 2 }), false);
});

test('only a protocol 3 launch carries up to 64 completed calls', () => {
  const call = { name: 'save', callId: 'toolu_save', args: { note: 'order' }, output: 'refused', error: true };
  const withCalls = (restore: unknown[]) => ({ ...start, launch: { ...launch, restore } });
  assert.ok(accepts(daemonRequest, withCalls(Array(64).fill(call))));
  assert.equal(accepts(daemonRequest, withCalls(Array(65).fill(call))), false);
  assert.equal(accepts(daemonRequest, withCalls([{ ...call, error: false }])), false);
  assert.equal(accepts(daemonRequest, withCalls([{ ...call, callId: '' }])), false);
  assert.equal(accepts(daemonReply, { v: 2, boot: 'b', ok: true, reply: {} }), false);
});

test('a file check needs completed calls, a bounded previous answer and the continuation', () => {
  const restore = [{ name: 'bash', callId: 'toolu_shell', args: {}, output: 'finished' }];
  const fileCheck = { previousAnswer: '文'.repeat(128_000), continuation: 'Check files.' };
  const acceptsLaunch = (fields: object) => accepts(daemonRequest, { ...start, launch: { ...launch, ...fields } });
  assert.ok(acceptsLaunch({ restore, fileCheck }));
  assert.equal(acceptsLaunch({ fileCheck }), false);
  assert.equal(acceptsLaunch({ restore: [], fileCheck }), false);
  assert.equal(acceptsLaunch({ restore, fileCheck: { ...fileCheck, previousAnswer: fileCheck.previousAnswer + '!' } }), false);
  assert.equal(acceptsLaunch({ restore, fileCheck: { previousAnswer: 'Done.' } }), false);
});
