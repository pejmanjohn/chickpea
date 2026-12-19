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
const prepare = { v: 4, kind: 'prepare', engine: 'claude-code', launch };
const start = { v: 4, kind: 'claim', nonce: randomUUID(), firstPermit: 1, request: { job, command: startCommand } };
const poll = { v: 4, kind: 'command', holdMs: 2000, request: { job, command: { kind: 'poll' } } };

const accepts = (schema: v.GenericSchema, value: unknown) => v.safeParse(schema, value).success;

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
  assert.ok(accepts(daemonReply, { v: 4, boot: 'b', ok: true, reply: { anything: 1 } }));
  for (const error of ['busy', 'foreign', 'invalid', 'internal']) assert.ok(accepts(daemonReply, { v: 4, boot: 'b', ok: false, error }));
  assert.equal(accepts(daemonReply, { v: 4, boot: 'b', ok: false, error: 'lost' }), false);
  assert.equal(accepts(daemonReply, { v: 4, ok: true, reply: {} }), false);
  assert.equal(accepts(daemonReply, { v: 4, boot: 'b', ok: true, reply: {}, error: 'busy' }), false);
  assert.ok(accepts(daemonHealth, { ok: true, boot: 'b', protocol: 4 }));
  assert.equal(accepts(daemonHealth, { ok: true, boot: 'b', protocol: 2 }), false);
});

test('only a protocol 4 restore carries up to 64 completed calls', () => {
  const call = { name: 'save', callId: 'toolu_save', args: { note: 'order' }, output: 'refused', error: true };
  const withCalls = (restore: unknown[]) => ({ ...prepare, kind: 'restore', request: start.request, launch: { ...launch, restore } });
  assert.ok(accepts(daemonRequest, withCalls(Array(64).fill(call))));
  assert.equal(accepts(daemonRequest, withCalls(Array(65).fill(call))), false);
  assert.equal(accepts(daemonRequest, withCalls([{ ...call, error: false }])), false);
  assert.equal(accepts(daemonRequest, withCalls([{ ...call, callId: '' }])), false);
  assert.equal(accepts(daemonReply, { v: 2, boot: 'b', ok: true, reply: {} }), false);
});

test('a file check needs completed calls, a bounded previous answer and the continuation', () => {
  const restore = [{ name: 'bash', callId: 'toolu_shell', args: {}, output: 'finished' }];
  const fileCheck = { previousAnswer: '文'.repeat(128_000), continuation: 'Check files.' };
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
