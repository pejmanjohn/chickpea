import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { inspect } from 'node:util';

import { WorkStateError } from '../src/work/types.ts';
import { GatewayProtocolError } from '../src/slack/gateway/protocol.ts';
import { BrowserActionError } from '../src/browser/actions.ts';
import { createConnectedAppsAdminApi } from '../src/admin/connected-apps-api.ts';
import { emitManagementToolFailure } from '../src/management/telemetry.ts';
import { emitRunFailed, emitStorageFailure } from '../src/observability/run-failure.ts';
import { runFailure } from '../src/routines/execution-failure.ts';
import { logUnavailableFacts } from '../src/slack/agent-access.ts';
import { SlackTransportError } from '../src/slack/transport/types.ts';
import { logSlackRefusal } from '../src/slack/agent-apps/slack-api.ts';
import { replaceSlackActionMessage } from '../src/slack/action-response-url.ts';
import { wakeNodeTurnRelay } from '../src/slack/node-turn-relay.ts';
import { sendWebChatMessage } from '../src/web-chat/send.ts';

test('a chat, schedule, web send and Admin failure retain causes without echoing private input', async t => {
  const canary = 'private-' + crypto.randomUUID();
  const calls: unknown[][] = [];
  for (const level of ['log', 'info', 'debug', 'warn', 'error'] as const) {
    t.mock.method(console, level, (...args: unknown[]) => { calls.push(args); });
  }
  const provider = new Error('429 ' + JSON.stringify({ error: { code: 'rate_limit_exceeded', message: canary } }));
  const storage = new Error('Internal error in Durable Object storage caused object to be reset ' + canary);
  const generic = Object.assign(new Error(canary), { name: canary, code: canary });
  await wakeNodeTurnRelay(undefined, {
    state: { get listPendingTurns(): never { throw storage; } } as never,
    work: {} as never, executeTurn: async () => undefined as never,
  });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: false, error: canary }));
  assert.equal(await replaceSlackActionMessage('https://hooks.slack.com/actions/A/B/C', { text: 'ok', blocks: [] }), false);
  logUnavailableFacts('transport', new SlackTransportError(canary, canary));
  logSlackRefusal('create', {}, { code: 'invalid_manifest', errors: [{ pointer: canary, message: canary }] });
  emitRunFailed({ id: 'occurrence', status: 'failed', queuedAt: 1, finishedAt: 2 } as never,
    () => [], runFailure(provider, 'model'));
  emitStorageFailure('occurrence', storage);
  emitManagementToolFailure({ type: 'tool', toolName: 'manage_scheduled_work', isError: true,
    errorInfo: { name: 'ToolInputValidationError', message: canary, code: canary } } as never);
  assert.deepEqual(await sendWebChatMessage({
    workspaceId: 'W', channelId: 'C', agentId: 'A', membershipId: 'M', slackUserId: 'U',
    clientMessageId: 'request', text: canary, admit: async () => undefined,
    stores: { slackState: { admitWebTurn: async () => { throw generic; } } as never },
  }), { outcome: 'unavailable' });
  const admin = createConnectedAppsAdminApi(() => { throw generic; });
  const response = await admin.request('/connected-apps');
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: 'internal_error' });
  // JSON.stringify alone silently drops Error.message and stack.
  const lines = inspect(calls, { depth: null, maxStringLength: null, maxArrayLength: null });
  for (const marker of ['node turn relay drain failed', 'Slack did not replace', 'invalid_manifest',
    'rate_limit_exceeded', 'storage_reset', 'tool.validation_failure', 'web conversation send failed',
    'connected apps API failure']) assert.ok(lines.includes(marker), marker);
  assert.ok(!lines.includes(canary));
  assert.ok(!lines.includes(createHash('sha256').update(canary).digest('hex').slice(0, 12)));
});

test('error facts preserve recognized details, reject arbitrary names and codes and never throw', async () => {
  const { errorFacts } = await import('../src/observability/error-facts.ts');
  const fixed = 'Slack terminal delivery requires reconciliation.';
  assert.deepEqual(errorFacts(new Error(fixed)), {
    kind: 'Error', presentationFailureKind: 'terminal_reconciliation',
  });
  assert.deepEqual(errorFacts(new Error(fixed + ' ')), { kind: 'Error' });
  assert.deepEqual(errorFacts(new Error('private_input: more text')), { kind: 'Error' });
  assert.equal(errorFacts(new Error('invalid_prompt: more text')).providerErrorCode, 'invalid_prompt');
  assert.deepEqual(errorFacts({ name: 'Personal', code: 'private', message: 'private', stack: 'private' }),
    { kind: 'unknown' });
  assert.deepEqual(errorFacts(new WorkStateError('work_execution_conflict', 'private')),
    { kind: 'WorkStateError', code: 'work_execution_conflict', workStateCode: 'work_execution_conflict' });
  assert.equal(errorFacts(new SlackTransportError('chat.update', 'not_in_channel')).slackErrorCode, 'not_in_channel');
  assert.equal(errorFacts({ status: 503, code: 'service_unavailable' }).providerErrorCode, 'service_unavailable');
  assert.equal(errorFacts({ statusCode: 503 }).status, 503);
  assert.deepEqual(errorFacts({ code: 'work', message: 'private', details: { workCode: 'private' } }),
    { kind: 'unknown' });
  assert.equal(errorFacts(new GatewayProtocolError('invalid_claim_state')).code, 'invalid_claim_state');
  assert.equal(errorFacts(new BrowserActionError('wrong_scope')).code, 'wrong_scope');
  assert.equal(errorFacts(new DOMException('private', 'TimeoutError')).timeout, true);
  assert.equal(errorFacts(new DOMException('private', 'AbortError')).aborted, true);
  assert.deepEqual(errorFacts(new Proxy({}, { get() { throw new Error('private'); } })), { kind: 'unknown' });
  assert.deepEqual(errorFacts(new AggregateError([new TypeError('private'), new Error('private')], 'private')),
    { kind: 'AggregateError', errors: [{ kind: 'TypeError' }, { kind: 'Error' }] });
  assert.equal(errorFacts(new Error('CHICKPEA_AUTH_SECRET must encode exactly 32 random bytes.')).code, 'auth_secret_invalid');
  assert.deepEqual(errorFacts('private'), { kind: 'unknown' });
});

test('a database code names the failure, and a code of no known kind does not', async () => {
  const { errorKind } = await import('../src/observability/error-facts.ts');
  const kind = (code: string) => errorKind(Object.assign(new Error('private'), { code }));
  assert.deepEqual(['57P01', '40001', '23505', 'XX000', 'ECONNRESET'].map(kind), ['57P01', '40001', '23505', 'XX000', 'ECONNRESET']);
  assert.deepEqual(['ledger_down', 'AB123', '57P01X', 'private'].map(kind), ['Error', 'Error', 'Error', 'Error']);
});
