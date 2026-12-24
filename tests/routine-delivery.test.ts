import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ErrorCode, WebClient } from '@slack/web-api';

import {
  DIRECT_ROUTINE_RECOVERY_NOTICE,
  DIRECT_ROUTINE_CONSECUTIVE_FAILURE_NOTICE,
  CHANNEL_ROUTINE_CONSECUTIVE_FAILURE_NOTICE,
  CHANNEL_ROUTINE_UNKNOWN_OUTCOME_NOTICE,
  deliverRoutineRecoveryNotice,
  drainRoutinePauseNotices,
  deliverRoutineFailureNotice,
  deliverRoutineResult,
  renderRoutineDelivery,
} from '../src/routines/delivery.ts';
import { routineResultComponents } from '../src/routines/post-components.ts';
import { RoutineRuntimeError } from '../src/routines/runtime.ts';
import type {
  ClaimRoutineDeliveryInput,
  ClaimRoutineRecoveryDeliveryInput,
  RecordRoutineDeliveryInput,
  RecordRoutineRecoveryDeliveryInput,
  RoutineDefinition,
  RoutineRecoveryDelivery,
  RoutineRun,
  RoutineStore,
} from '../src/routines/types.ts';
import type { RecordRoutineNoticeDeliveryInput } from '../src/routines/recovery-types.ts';
import { SqliteSlackStateStore, type SlackStateStore } from '../src/slack/claim-store.ts';
import { SlackTransportError } from '../src/slack/transport/types.ts';
import { SLACK_DISPLAY_COMPONENTS_DATA_NAME } from '../src/slack/ui/display-tools.ts';
import type { ShadowWorkLifecycle } from '../src/work/lifecycle.ts';

const routine = {
  id: 'routine_test', name: '<Daily & write>', channelId: 'C_TEST', timezone: 'UTC',
  triggerKind: 'schedule',
  destination: { kind: 'channel', channelId: 'C_TEST' },
} as RoutineDefinition;
const directRoutine = {
  ...routine,
  id: 'routine_direct_test',
  channelId: 'D_TEST',
  destination: {
    kind: 'direct_thread',
    conversationId: 'D_TEST',
    threadTs: '1784000000.000100',
    ownerMembershipId: 'membership_direct',
  },
} as RoutineDefinition;
const run = { id: 'rrun_test', scheduledFor: Date.UTC(2026, 6, 27, 16) } as RoutineRun;
const access = {
  config: {
    agentId: 'agent_default',
    model: 'anthropic/claude-sonnet-4',
    agent: {
      id: 'agent_default',
      name: 'Default',
      slackPresence: {
        avatar: { kind: 'generated', revision: 2, seed: 'agent_default' },
      },
    },
  } as never,
  accessHash: 'a'.repeat(64),
  botToken: 'xoxb-test',
  botUserId: 'UBOT',
  publicUrl: 'https://chickpea.example',
};

function store(events: string[]): RoutineStore {
  return {
    claimDelivery: async () => { events.push('claim'); return 'claimed'; },
    listReportDateDeliveries: async () => [],
    recordDelivery: async (input: RecordRoutineDeliveryInput) => {
      events.push(`record:${input.outcome}:${input.messageTs ?? ''}:${input.failureClass ?? ''}`);
      return run;
    },
    // A notice takes the occurrence's own notice receipt, never the result's.
    claimNoticeDelivery: async () => { events.push('claim-notice'); return 'claimed'; },
    recordNoticeDelivery: async (input: RecordRoutineNoticeDeliveryInput) => {
      events.push(`notice:${input.outcome}:${input.messageTs ?? ''}`);
      return run;
    },
  } as unknown as RoutineStore;
}

test('routine delivery claims once, posts at top level, and records the Slack receipt', async () => {
  const events: string[] = [];
  const requests: Array<Record<string, string>> = [];
  const client = new WebClient('xoxb-test', {
    slackApiUrl: 'https://slack.invalid/api/', retryConfig: { retries: 0 },
    fetch: async (_url, init) => {
      requests.push(Object.fromEntries(new URLSearchParams(String(init?.body ?? ''))));
      return new Response(JSON.stringify({ ok: true, channel: 'C_TEST', ts: '1785000000.000100' }), {
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  const receipt = await deliverRoutineResult({
    store: store(events), run, routine, access, message: 'Completed the write.',
    changeKeyHash: 'b'.repeat(64), now: () => 1_000,
  }, client);
  assert.deepEqual(receipt, { channelId: 'C_TEST', messageTs: '1785000000.000100' });
  assert.deepEqual(events, ['claim', 'record:delivered:1785000000.000100:']);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.channel, 'C_TEST');
  assert.equal(requests[0]?.thread_ts, undefined);
  assert.equal(requests[0]?.username, 'Default');
  assert.equal(
    requests[0]?.icon_url,
    'https://chickpea.example/assets/agents/agent_default/avatar/2',
  );
  assert.equal(requests[0]?.text, 'Completed the write.');
  assert.doesNotMatch(requests[0]?.blocks ?? '', /Routine completed|View schedule|Configure/);
  assert.match(requests[0]?.blocks ?? '', /Default \| anthropic\/claude-sonnet-4 \| Scheduled/);
  await deliverRoutineResult({
    store: store([]), run: { ...run, triggerSource: 'event' }, routine: { ...routine, triggerKind: 'event' }, access,
    message: 'The checkout is down.', changeKeyHash: null, now: () => 1_000,
  }, client);
  assert.match(requests[1]?.blocks ?? '', /Default \| anthropic\/claude-sonnet-4 \| Started by an event/);
  assert.doesNotMatch(requests[1]?.blocks ?? '', /Scheduled/);
  const rendered = renderRoutineDelivery('Done.', {
    agentName: 'Default', modelLabel: 'anthropic/claude-sonnet-4',
    agentId: 'agent_default', publicUrl: 'https://chickpea.example',
  });
  assert.equal(rendered.text, 'Done.');
  assert.doesNotMatch(JSON.stringify(rendered.blocks), /Routine completed|Daily|View schedule|Configure/);
});

for (const reason of ['files', 'blocks', 'size', 'rejected'] as const) {
  test(`next steps fall back to the thread (${reason})`, async (t) => {
    const state = new SqliteSlackStateStore(':memory:', () => 1_000);
    t.after(() => state.close());
    const requests: Record<string, string>[] = [];
    const client = new WebClient('xoxb-test', {
      slackApiUrl: 'https://slack.invalid/api/', retryConfig: { retries: 0 },
      fetch: async (_url, init) => {
        requests.push(Object.fromEntries(new URLSearchParams(String(init?.body ?? ''))));
        if (reason === 'rejected' && requests.length === 1) return Response.json({ ok: false, error: 'invalid_blocks' });
        return Response.json({ ok: true, channel: 'C_TEST', ts: `1785000000.00010${requests.length}` });
      },
    });
    const interactive = { kind: 'actions' as const, actions: { actions: [{ label: 'Ignore' }] } };
    const message = reason === 'blocks' ? '# Finding\n'.repeat(49) : reason === 'size' ? '&'.repeat(2_400) : 'A finding.';
    await deliverRoutineResult({
      store: store([]), run, routine: { ...routine, workspaceId: 'T_TEST' },
      access: { ...access, actorSlackUserId: 'U1' }, message, changeKeyHash: null, now: () => 1_000,
      components: { value: { interactive }, state: () => state },
      artifacts: reason === 'files' ? [{
        schemaVersion: 2, fileId: 'F12345678', filename: 'report.csv', kind: 'file', byteLength: 100, stagedAt: 900, completedAt: 950,
        permalink: 'https://example.slack.com/files/U12345678/F12345678/report.csv',
        destination: { workspaceId: 'T_TEST', agentId: 'agent_default', channelId: 'C_TEST' },
      }] : [],
    }, client);
    if (reason === 'rejected') assert.match(requests.shift()!.blocks!, /chickpea.ui.v1.post_step.0/);
    assert.equal(requests.length, 2);
    const [post, steps] = requests;
    assert.doesNotMatch(JSON.stringify(post), /Ignore|post_step/);
    if (reason === 'files') assert.match(post!.text!, /report.csv/);
    assert.match(steps!.blocks!, /chickpea.ui.v1.actions.0/);
    const listed = await state.executeUiSurface!({ kind: 'list_turn_surfaces', turnJobId: 'occurrence:rrun_test' });
    assert.equal(listed.kind, 'surfaces');
    const [surface] = listed.surfaces;
    assert.deepEqual(surface?.spec, interactive);
    assert.equal(surface?.status, 'open');
    assert.equal(surface?.threadTs, steps!.thread_ts);
    assert.equal(steps!.thread_ts, reason === 'rejected' ? '1785000000.000102' : '1785000000.000101');
    assert.equal(surface?.messageTs, reason === 'rejected' ? '1785000000.000103' : '1785000000.000102');
  });
}

test('scheduled results show content and one subtle footer', () => {
  const rendered = renderRoutineDelivery('DUE qa-unit-schedule', {
    agentName: 'Default', modelLabel: 'anthropic/claude-sonnet-4',
    agentId: 'agent_default', publicUrl: 'https://chickpea.example',
  });
  assert.equal(rendered.text, 'DUE qa-unit-schedule');
  assert.deepEqual(rendered.blocks, [
    { type: 'markdown', text: 'DUE qa-unit-schedule' },
    { type: 'context', elements: [{ type: 'mrkdwn', text: 'Default | anthropic/claude-sonnet-4 | Scheduled' }] },
  ]);
});

test('scheduled content keeps its own heading and retains the footer after truncation', () => {
  const rendered = renderRoutineDelivery(`**Weekly report**\n${'x'.repeat(13000)}`, {
    agentName: 'Default', agentId: 'agent_default',
  });
  assert.match(rendered.text, /Weekly report/);
  const blocks = rendered.blocks!;
  assert.match(JSON.stringify(blocks[0]), /Weekly report.*\[truncated\]/);
  assert.deepEqual(blocks.at(-1), { type: 'context', elements: [{ type: 'mrkdwn', text: 'Default | Scheduled' }] });
});

test('an explicitly thread-bound Channel result uses the saved thread and remains unwrapped', async () => {
  const requests: Array<Record<string, string>> = [];
  const events: string[] = [];
  const client = new WebClient('xoxb-test', {
    slackApiUrl: 'https://slack.invalid/api/', retryConfig: { retries: 0 },
    fetch: async (_url, init) => {
      requests.push(Object.fromEntries(new URLSearchParams(String(init?.body ?? ''))));
      return new Response(JSON.stringify({ ok: true, channel: 'C_TEST', ts: '1785000001.000100' }), {
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  await deliverRoutineResult({
    store: store(events), run,
    routine: { ...routine, destination: { kind: 'channel', channelId: 'C_TEST', threadTs: '1784000000.000100' } },
    access, message: 'DUE qa-thread', changeKeyHash: null, now: () => 1_000,
  }, client);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.channel, 'C_TEST');
  assert.equal(requests[0]?.thread_ts, '1784000000.000100');
  assert.equal(requests[0]?.text, 'DUE qa-thread');
  assert.deepEqual(events, ['claim', 'record:delivered:1785000001.000100:']);
});

test('routine delivery redacts credential-shaped content from blocks and fallback text', () => {
  const canary = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123456789';
  const rendered = renderRoutineDelivery(`Result: ${canary}`, { agentName: 'Default', agentId: 'agent_default' });
  const blocks = JSON.stringify(rendered.blocks);

  assert.doesNotMatch(blocks, new RegExp(canary));
  assert.match(blocks, /\[credential redacted\]/);
  assert.doesNotMatch(rendered.text, new RegExp(canary));
  assert.match(rendered.text, /\[credential redacted\]/);
});

test('routine delivery never renders a live broadcast mention in blocks or fallback text', () => {
  const rendered = renderRoutineDelivery(
    'Weekly report is ready <!channel>, cc <@U1>',
    { agentName: 'Default', agentId: 'agent_default' },
  );
  const live = /<!(?:here|channel|everyone|group|subteam\^)|(?<![\p{L}\p{N}])@(?:here|channel|everyone)(?![\p{L}\p{N}])/iu;

  for (const text of [JSON.stringify(rendered.blocks), rendered.text]) {
    assert.doesNotMatch(text, live);
    assert.match(text, /@⁠channel/);
  }
  // The markdown block keeps the user mention; fallback text escapes it as before.
  assert.match(JSON.stringify(rendered.blocks), /<@U1>/);
});

test('routine Work observation receives only credential-safe approved output', async () => {
  const canary = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123456789';
  const approvedOutputs: string[] = [];
  const workLifecycle = {
    async beforeDelivery(input: { approvedOutput: string }) {
      approvedOutputs.push(input.approvedOutput);
      return 'delivery_redacted_routine';
    },
    async afterDelivery() {},
  } as unknown as ShadowWorkLifecycle;
  const client = new WebClient('xoxb-test', {
    slackApiUrl: 'https://slack.invalid/api/', retryConfig: { retries: 0 },
    fetch: async () => new Response(
      JSON.stringify({ ok: true, channel: 'C_TEST', ts: '1785000000.000150' }),
      { headers: { 'content-type': 'application/json' } },
    ),
  });

  await deliverRoutineResult({
    store: store([]), run, routine, access,
    message: `Result: ${canary}`,
    changeKeyHash: null,
    workLifecycle,
    now: () => 1_500,
  }, client);

  assert.equal(approvedOutputs.length, 1);
  assert.doesNotMatch(approvedOutputs[0]!, new RegExp(canary));
  assert.match(approvedOutputs[0]!, /\[credential redacted\]/);
});

test('private routine results and failure notices stay in the originating thread without Admin links', async () => {
  const events: string[] = [];
  const requests: Array<Record<string, string>> = [];
  const client = new WebClient('xoxb-test', {
    slackApiUrl: 'https://slack.invalid/api/', retryConfig: { retries: 0 },
    fetch: async (_url, init) => {
      requests.push(Object.fromEntries(new URLSearchParams(String(init?.body ?? ''))));
      return new Response(
        JSON.stringify({ ok: true, channel: 'D_TEST', ts: `1785000000.000${requests.length}` }),
        { headers: { 'content-type': 'application/json' } },
      );
    },
  });

  await deliverRoutineResult({
    store: store(events), run, routine: directRoutine, access,
    message: 'Private result.', changeKeyHash: null, now: () => 1_000,
  }, client);
  await deliverRoutineFailureNotice({
    store: store(events), run, routine: { ...directRoutine, state: 'paused', pausedReason: 'consecutive_failures' }, access,
    publicError: 'The private run stopped safely.', now: () => 2_000,
  }, client);

  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.channel, 'D_TEST');
    assert.equal(request.thread_ts, directRoutine.destination.kind === 'direct_thread'
      ? directRoutine.destination.threadTs
      : undefined);
    assert.equal(request.username, 'Default');
    assert.doesNotMatch(request.blocks ?? '', /View schedule|Configure|\/admin\//);
    assert.match(request.blocks ?? '', /Default.*anthropic\/claude-sonnet-4/);
  }
  assert.equal(requests[0]?.text, 'Private result.');
  const successBlocks = JSON.parse(requests[0]!.blocks!);
  assert.equal(successBlocks.filter((block: { type: string }) => block.type === 'context').length, 1);
  assert.doesNotMatch(requests[0]!.blocks!, /Routine completed|Daily|✅|2026|PDT/);
  assert.match(requests[0]!.blocks!, /\| Scheduled/);
  assert.match(requests[1]?.text ?? '', /I paused the schedule\. Ask me here to resume it once the cause is fixed\./);
  assert.deepEqual(events, ['claim', 'record:delivered:1785000000.0001:', 'claim-notice', 'notice:delivered:1785000000.0002']);
});

test('delivery derives its lease from one clock read', async () => {
  let clock = 1_000;
  let claim: ClaimRoutineDeliveryInput | undefined;
  const advancingStore = {
    claimDelivery: async (input: ClaimRoutineDeliveryInput) => {
      claim = input;
      return 'claimed' as const;
    },
    listReportDateDeliveries: async () => [],
    recordDelivery: async () => run,
  } as unknown as RoutineStore;
  const client = new WebClient('xoxb-test', {
    slackApiUrl: 'https://slack.invalid/api/', retryConfig: { retries: 0 },
    fetch: async () => new Response(
      JSON.stringify({ ok: true, channel: 'C_TEST', ts: '1785000000.000300' }),
      { headers: { 'content-type': 'application/json' } },
    ),
  });

  await deliverRoutineResult({
    store: advancingStore, run, routine, access, message: 'Done.',
    changeKeyHash: null, now: () => clock++,
  }, client);

  assert.equal(claim?.at, 1_000);
  assert.equal(claim?.leaseUntil - claim?.at, 2 * 60 * 1_000);
});

test('an ambiguous Slack failure records unknown and is never retried', async () => {
  const events: string[] = [];
  let requests = 0;
  const client = new WebClient('xoxb-test', {
    slackApiUrl: 'https://slack.invalid/api/', retryConfig: { retries: 0 },
    fetch: async () => { requests += 1; throw new Error('socket closed after send'); },
  });
  await assert.rejects(
    () => deliverRoutineResult({
      store: store(events), run, routine, access, message: 'Maybe posted.',
      changeKeyHash: null, now: () => 1_000,
    }, client),
    (error: unknown) => error instanceof RoutineRuntimeError && error.failureClass === 'delivery_unknown',
  );
  assert.equal(requests, 1);
  assert.deepEqual(events, ['claim', 'record:unknown::delivery_unknown']);
});

test('an explicit Slack rate limit retries once inside the claimed attempt and deadline', async () => {
  const events: string[] = [];
  const waits: number[] = [];
  let requests = 0;
  let clock = 1_000;
  const client = {
    chat: {
      postMessage: async () => {
        requests += 1;
        if (requests === 1) {
          throw { code: ErrorCode.RateLimitedError, retryAfter: 2 };
        }
        return { ok: true, channel: 'C_TEST', ts: '1785000000.000400' };
      },
    },
  } as unknown as WebClient;

  const receipt = await deliverRoutineResult({
    store: store(events),
    run: { ...run, deadlineAt: 60_000 },
    routine,
    access,
    message: 'Delivered after a safe retry.',
    changeKeyHash: null,
    now: () => clock,
    sleep: async (delayMs) => {
      waits.push(delayMs);
      clock += delayMs;
    },
  }, client);

  assert.deepEqual(receipt, { channelId: 'C_TEST', messageTs: '1785000000.000400' });
  assert.equal(requests, 2);
  assert.deepEqual(waits, [2_000]);
  assert.deepEqual(events, ['claim', 'record:delivered:1785000000.000400:']);
});

test('definitive private-thread rejections are classified without retrying or falling back', async () => {
  const cases = [
    { error: 'cannot_reply_to_message' },
    { data: { error: 'restricted_action_non_threadable_channel' } },
    { ok: false, error: 'restricted_action_thread_locked' },
  ];

  for (const [index, rejection] of cases.entries()) {
    const events: string[] = [];
    let requests = 0;
    const client = {
      chat: {
        postMessage: async () => {
          requests += 1;
          if (index < 2) throw rejection;
          return rejection;
        },
      },
    } as unknown as WebClient;

    await assert.rejects(
      () => deliverRoutineResult({
        store: store(events), run, routine: directRoutine, access, message: 'Private result.',
        changeKeyHash: null, now: () => 1_000,
      }, client),
      (error: unknown) => error instanceof RoutineRuntimeError &&
        error.failureClass === 'direct_thread_unavailable',
    );
    assert.equal(requests, 1);
    assert.deepEqual(events, ['claim', 'record:failed::direct_thread_unavailable']);
  }
});

test('a definitive private failure-notice rejection carries the terminal thread class', async () => {
  const events: string[] = [];
  const client = {
    chat: {
      postMessage: async () => { throw { error: 'cannot_reply_to_message' }; },
    },
  } as unknown as WebClient;

  await assert.rejects(
    () => deliverRoutineFailureNotice({
      store: store(events),
      run,
      routine: { ...directRoutine, state: 'paused' },
      access,
      publicError: 'The run stopped safely.',
      now: () => 1_000,
    }, client),
    (error: unknown) => error instanceof RoutineRuntimeError &&
      error.failureClass === 'direct_thread_unavailable',
  );
  assert.deepEqual(events, ['claim-notice', 'notice:failed:']);
});

test('unknown private-thread Slack errors remain ambiguous and never fall back', async () => {
  const events: string[] = [];
  const logs: string[] = [];
  let requests = 0;
  const rawSlackCanary = 'RAW_PRIVATE_SLACK_ERROR_MUST_NOT_LOG';
  const client = {
    chat: {
      postMessage: async () => {
        requests += 1;
        throw { data: { error: 'some_future_slack_error', detail: rawSlackCanary } };
      },
    },
  } as unknown as WebClient;
  const originalConsole = {
    error: console.error,
    warn: console.warn,
    log: console.log,
  };
  console.error = (...args: unknown[]) => { logs.push(args.join(' ')); };
  console.warn = (...args: unknown[]) => { logs.push(args.join(' ')); };
  console.log = (...args: unknown[]) => { logs.push(args.join(' ')); };
  try {
    await assert.rejects(
      () => deliverRoutineResult({
        store: store(events), run, routine: directRoutine, access, message: 'Private result.',
        changeKeyHash: null, now: () => 1_000,
      }, client),
      (error: unknown) => error instanceof RoutineRuntimeError &&
        error.failureClass === 'delivery_unknown',
    );
  } finally {
    console.error = originalConsole.error;
    console.warn = originalConsole.warn;
    console.log = originalConsole.log;
  }
  assert.equal(requests, 1);
  assert.deepEqual(events, ['claim', 'record:unknown::delivery_unknown']);
  assert.doesNotMatch(
    logs.join('\n'),
    /RAW_PRIVATE_SLACK_ERROR_MUST_NOT_LOG|D_TEST|1784000000\.000100|Private result/,
  );
});

test('private recovery posts one sanitized Chickpea notice at the verified DM root', async () => {
  const events: string[] = [];
  const requests: Array<Record<string, unknown>> = [];
  let claimed = false;
  const recoveryStore = {
    getRecoveryDelivery: async () => ({ failureClass: 'direct_thread_unavailable' }),
    claimRecoveryDelivery: async (input: ClaimRoutineRecoveryDeliveryInput) => {
      events.push(`claim:${input.occurrenceId}`);
      if (claimed) return 'superseded' as const;
      claimed = true;
      return 'claimed' as const;
    },
    recordRecoveryDelivery: async (input: RecordRoutineRecoveryDeliveryInput) => {
      events.push(`record:${input.outcome}:${input.messageTs ?? ''}`);
      return {};
    },
  } as unknown as RoutineStore;
  const client = {
    conversations: {
      open: async (input: Record<string, unknown>) => {
        requests.push({ method: 'open', ...input });
        return { ok: true, channel: { id: 'D_TEST', is_im: true } };
      },
    },
    chat: {
      postMessage: async (input: Record<string, unknown>) => {
        requests.push({ method: 'post', ...input });
        return { ok: true, channel: 'D_TEST', ts: '1785000000.000900' };
      },
    },
  } as unknown as WebClient;
  const directAccess = { ...access, actorSlackUserId: 'U_ACTOR' };

  assert.equal(await deliverRoutineRecoveryNotice({
    store: recoveryStore, run, routine: directRoutine, access: directAccess, now: () => 2_000,
  }, client), 'accepted');
  assert.equal(await deliverRoutineRecoveryNotice({
    store: recoveryStore, run, routine: directRoutine, access: directAccess, now: () => 3_000,
  }, client), 'superseded');

  assert.deepEqual(events, [
    'claim:rrun_test',
    'record:accepted:1785000000.000900',
    'claim:rrun_test',
  ]);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], { method: 'open', users: 'U_ACTOR' });
  assert.deepEqual(requests[1], {
    method: 'post',
    channel: 'D_TEST',
    text: DIRECT_ROUTINE_RECOVERY_NOTICE,
    username: 'Chickpea',
    unfurl_links: false,
    unfurl_media: false,
  });
  assert.doesNotMatch(
    String(requests[1]?.text),
    /routine_test|Daily|Private result|1784000000\.000100|U_ACTOR|membership_direct/,
  );
});

test('a repeated-failure pause notice is content-free and posts at the verified DM root', async () => {
  let request: Record<string, unknown> | undefined;
  const recoveryStore = {
    getRecoveryDelivery: async () => ({ failureClass: 'consecutive_failures' }),
    claimRecoveryDelivery: async () => 'claimed' as const,
    recordRecoveryDelivery: async () => ({}),
  } as unknown as RoutineStore;
  const client = {
    conversations: {
      open: async () => ({ ok: true, channel: { id: 'D_TEST', is_im: true } }),
    },
    chat: {
      postMessage: async (input: Record<string, unknown>) => {
        request = input;
        return { ok: true, channel: 'D_TEST', ts: '1785000000.000901' };
      },
    },
  } as unknown as WebClient;

  assert.equal(await deliverRoutineRecoveryNotice({
    store: recoveryStore,
    run,
    routine: directRoutine,
    access: { ...access, actorSlackUserId: 'U_ACTOR' },
    now: () => 2_000,
  }, client), 'accepted');
  assert.equal(request?.text, DIRECT_ROUTINE_CONSECUTIVE_FAILURE_NOTICE);
  assert.equal(request?.thread_ts, undefined);
  assert.doesNotMatch(JSON.stringify(request), /routine_test|Daily|1784000000\.000100/);
});

test('Channel pause notices post once at the channel root for repeated and unknown failures', async () => {
  for (const [failureClass, expectedText] of [
    ['consecutive_failures', CHANNEL_ROUTINE_CONSECUTIVE_FAILURE_NOTICE],
    ['delivery_unknown', CHANNEL_ROUTINE_UNKNOWN_OUTCOME_NOTICE],
  ] as const) {
    let claimed = false;
    let status: RoutineRecoveryDelivery['status'] = 'pending';
    const requests: Array<Record<string, unknown>> = [];
    const recoveryStore = {
      getRecoveryDelivery: async () => ({
        occurrenceId: run.id,
        claimedAt: claimed ? 2_000 : null,
        status,
        messageTs: null,
        failureClass,
        updatedAt: 1_000,
      }),
      claimRecoveryDelivery: async () => {
        if (claimed || status !== 'pending') return 'superseded' as const;
        claimed = true;
        return 'claimed' as const;
      },
      recordRecoveryDelivery: async (input: RecordRoutineRecoveryDeliveryInput) => {
        status = input.outcome;
        return {};
      },
    } as unknown as RoutineStore;
    const client = {
      conversations: {
        open: async () => { throw new Error('Channel recovery must not open a DM.'); },
      },
      chat: {
        postMessage: async (input: Record<string, unknown>) => {
          requests.push(input);
          return { ok: true, channel: 'C_TEST', ts: '1785000000.000904' };
        },
      },
    } as unknown as WebClient;
    const input = {
      store: recoveryStore,
      run,
      routine,
      access,
      now: () => 2_000,
    };

    assert.equal(await deliverRoutineRecoveryNotice(input, client), 'accepted');
    assert.equal(await deliverRoutineRecoveryNotice(input, client), 'superseded');
    assert.deepEqual(requests, [{
      channel: 'C_TEST',
      text: expectedText,
      username: 'Chickpea',
      unfurl_links: false,
      unfurl_media: false,
    }]);
  }
});

const pausedDirectRoutine = {
  ...directRoutine, state: 'paused', pausedReason: 'consecutive_failures', pausedAt: 1_000,
} as const;

test('scheduled pause-notice recovery replays pending state without posting twice', async () => {
  let claimed = false;
  let posts = 0;
  const notice: RoutineRecoveryDelivery = {
    occurrenceId: run.id,
    claimedAt: null,
    status: 'pending',
    messageTs: null,
    failureClass: 'consecutive_failures' as const,
    updatedAt: 1_000,
  };
  const recoveryStore = {
    listPendingRecoveryDeliveries: async () => [notice],
    getRun: async () => ({ ...run, finishedAt: 1_000, routineId: directRoutine.id }),
    getRoutineOrTrigger: async () => pausedDirectRoutine,
    getRecoveryDelivery: async () => notice,
    claimRecoveryDelivery: async () => {
      if (claimed) return 'superseded' as const;
      claimed = true;
      notice.claimedAt = 1_000;
      return 'claimed' as const;
    },
    recordRecoveryDelivery: async (input: RecordRoutineRecoveryDeliveryInput) => {
      notice.status = input.outcome;
      return notice;
    },
  } as unknown as RoutineStore;
  const client = {
    conversations: {
      open: async () => ({ ok: true, channel: { id: 'D_TEST', is_im: true } }),
    },
    chat: {
      postMessage: async () => {
        posts += 1;
        return { ok: true, channel: 'D_TEST', ts: '1785000000.000902' };
      },
    },
  } as unknown as WebClient;
  const resolveAccess = async () => ({
    ...access,
    actorSlackUserId: 'U_ACTOR',
    client,
  });

  assert.deepEqual(await drainRoutinePauseNotices(
    { store: recoveryStore, env: {} as never },
    { resolveAccess: resolveAccess as never },
  ), { scanned: 1, settled: 1 });
  assert.deepEqual(await drainRoutinePauseNotices(
    { store: recoveryStore, env: {} as never },
    { resolveAccess: resolveAccess as never },
  ), { scanned: 1, settled: 0 });
  assert.equal(posts, 1);
});

test('a pre-claim-ineligible root notice rotates behind newer deliverable notices', async () => {
  const notices: RoutineRecoveryDelivery[] = [
    {
      occurrenceId: 'rrun_blocked', claimedAt: null, status: 'pending' as const,
      messageTs: null, failureClass: 'consecutive_failures' as const, updatedAt: 1,
    },
    {
      occurrenceId: 'rrun_healthy', claimedAt: null, status: 'pending' as const,
      messageTs: null, failureClass: 'consecutive_failures' as const, updatedAt: 2,
    },
  ];
  const deferred: string[] = [];
  let posts = 0;
  const recoveryStore = {
    listPendingRecoveryDeliveries: async (limit: number) => notices
      .filter(({ status, claimedAt }) => status === 'pending' && claimedAt === null)
      .sort((left, right) => left.updatedAt - right.updatedAt)
      .slice(0, limit),
    getRun: async (occurrenceId: string) => ({
      ...run, finishedAt: 1_000,
      id: occurrenceId,
      routineId: directRoutine.id,
    }),
    getRoutineOrTrigger: async () => pausedDirectRoutine,
    getRecoveryDelivery: async (occurrenceId: string) =>
      notices.find((notice) => notice.occurrenceId === occurrenceId),
    deferRecoveryDelivery: async ({ occurrenceId, at }: { occurrenceId: string; at: number }) => {
      const notice = notices.find((candidate) => candidate.occurrenceId === occurrenceId)!;
      notice.updatedAt = at;
      deferred.push(occurrenceId);
      return notice;
    },
    claimRecoveryDelivery: async ({ occurrenceId }: ClaimRoutineRecoveryDeliveryInput) => {
      const notice = notices.find((candidate) => candidate.occurrenceId === occurrenceId)!;
      notice.claimedAt = 101;
      return 'claimed' as const;
    },
    recordRecoveryDelivery: async ({ occurrenceId }: RecordRoutineRecoveryDeliveryInput) => {
      const notice = notices.find((candidate) => candidate.occurrenceId === occurrenceId)!;
      notice.status = 'accepted';
      return notice;
    },
  } as unknown as RoutineStore;
  const client = {
    conversations: {
      open: async () => ({ ok: true, channel: { id: 'D_TEST', is_im: true } }),
    },
    chat: {
      postMessage: async () => {
        posts += 1;
        return { ok: true, channel: 'D_TEST', ts: '1785000000.000903' };
      },
    },
  } as unknown as WebClient;
  const resolveAccess = async (candidateRun: RoutineRun) => {
    if (candidateRun.id === 'rrun_blocked') return { ...access, client };
    return { ...access, actorSlackUserId: 'U_ACTOR', client };
  };

  assert.deepEqual(await drainRoutinePauseNotices(
    { store: recoveryStore, env: {} as never, limit: 1 },
    { resolveAccess: resolveAccess as never, now: () => 3_600_000 },
  ), { scanned: 1, settled: 0 });
  assert.deepEqual(await drainRoutinePauseNotices(
    { store: recoveryStore, env: {} as never, limit: 1 },
    { resolveAccess: resolveAccess as never, now: () => 3_600_001 },
  ), { scanned: 1, settled: 1 });
  assert.deepEqual(deferred, ['rrun_blocked']);
  assert.equal(posts, 1);
});

test('invalid recovery queue heads settle so a newer notice can be delivered', async () => {
  const notices: RoutineRecoveryDelivery[] = [
    ...Array.from({ length: 23 }, (_, index) => ({
      occurrenceId: `rrun_missing_${index}`,
      claimedAt: null,
      status: 'pending' as const,
      messageTs: null,
      failureClass: 'consecutive_failures' as const,
      updatedAt: index + 1,
    })),
    {
      occurrenceId: 'rrun_missing_routine', claimedAt: null, status: 'pending' as const,
      messageTs: null, failureClass: 'consecutive_failures' as const, updatedAt: 24,
    },
    {
      occurrenceId: 'rrun_legacy_channel', claimedAt: null, status: 'pending' as const,
      messageTs: null, failureClass: 'direct_thread_unavailable' as const, updatedAt: 25,
    },
    {
      occurrenceId: 'rrun_deliverable', claimedAt: null, status: 'pending' as const,
      messageTs: null, failureClass: 'consecutive_failures' as const, updatedAt: 26,
    },
  ];
  let posts = 0;
  const recoveryStore = {
    listPendingRecoveryDeliveries: async (limit: number) => notices
      .filter(({ status, claimedAt }) => status === 'pending' && claimedAt === null)
      .sort((left, right) => left.updatedAt - right.updatedAt)
      .slice(0, limit),
    getRun: async (occurrenceId: string) => occurrenceId.startsWith('rrun_missing_') &&
      occurrenceId !== 'rrun_missing_routine'
      ? undefined
      : {
          ...run, finishedAt: 1_000,
          id: occurrenceId,
          routineId: occurrenceId === 'rrun_missing_routine'
            ? 'routine_missing'
            : occurrenceId === 'rrun_legacy_channel'
              ? routine.id
              : directRoutine.id,
        },
    getRoutineOrTrigger: async (routineId: string) => routineId === 'routine_missing'
      ? undefined
      : routineId === routine.id
        ? routine
        : pausedDirectRoutine,
    getRecoveryDelivery: async (occurrenceId: string) =>
      notices.find((notice) => notice.occurrenceId === occurrenceId),
    claimRecoveryDelivery: async ({ occurrenceId, at }: ClaimRoutineRecoveryDeliveryInput) => {
      const notice = notices.find((candidate) => candidate.occurrenceId === occurrenceId)!;
      if (notice.status !== 'pending' || notice.claimedAt !== null) return 'superseded' as const;
      notice.claimedAt = at;
      return 'claimed' as const;
    },
    recordRecoveryDelivery: async ({ occurrenceId, outcome }: RecordRoutineRecoveryDeliveryInput) => {
      const notice = notices.find((candidate) => candidate.occurrenceId === occurrenceId)!;
      notice.status = outcome;
      return notice;
    },
  } as unknown as RoutineStore;
  const client = {
    conversations: {
      open: async () => ({ ok: true, channel: { id: 'D_TEST', is_im: true } }),
    },
    chat: {
      postMessage: async () => {
        posts += 1;
        return { ok: true, channel: 'D_TEST', ts: '1785000000.000905' };
      },
    },
  } as unknown as WebClient;
  const resolveAccess = async () => ({ ...access, actorSlackUserId: 'U_ACTOR', client });

  assert.deepEqual(await drainRoutinePauseNotices(
    { store: recoveryStore, env: {} as never, limit: 25 },
    { resolveAccess: resolveAccess as never, now: () => 3_600_000 },
  ), { scanned: 25, settled: 25 });
  assert.deepEqual(await drainRoutinePauseNotices(
    { store: recoveryStore, env: {} as never, limit: 25 },
    { resolveAccess: resolveAccess as never, now: () => 3_600_001 },
  ), { scanned: 1, settled: 1 });
  assert.equal(posts, 1);
});

test('private recovery rejects a mismatched or unproven DM without posting', async () => {
  for (const channel of [{ id: 'D_OTHER', is_im: true }, { id: 'D_TEST' }]) {
    const events: string[] = [];
    let posts = 0;
    const recoveryStore = {
      getRecoveryDelivery: async () => ({ failureClass: 'direct_thread_unavailable' }),
      claimRecoveryDelivery: async () => 'claimed' as const,
      recordRecoveryDelivery: async (input: RecordRoutineRecoveryDeliveryInput) => {
        events.push(input.outcome);
        return {};
      },
    } as unknown as RoutineStore;
    const client = {
      conversations: { open: async () => ({ ok: true, channel }) },
      chat: {
        postMessage: async () => { posts += 1; return { ok: true }; },
      },
    } as unknown as WebClient;

    assert.equal(await deliverRoutineRecoveryNotice({
      store: recoveryStore,
      run,
      routine: directRoutine,
      access: { ...access, actorSlackUserId: 'U_ACTOR' },
      now: () => 2_000,
    }, client), 'definitive_failure');
    assert.equal(posts, 0);
    assert.deepEqual(events, ['definitive_failure']);
  }
});

test('an ambiguous private recovery attempt is recorded unknown and never retried', async () => {
  const events: string[] = [];
  let claimed = false;
  let opens = 0;
  const recoveryStore = {
    getRecoveryDelivery: async () => ({ failureClass: 'direct_thread_unavailable' }),
    claimRecoveryDelivery: async () => {
      if (claimed) return 'superseded' as const;
      claimed = true;
      return 'claimed' as const;
    },
    recordRecoveryDelivery: async (input: RecordRoutineRecoveryDeliveryInput) => {
      events.push(input.outcome);
      return {};
    },
  } as unknown as RoutineStore;
  const client = {
    conversations: {
      open: async () => { opens += 1; throw new Error('socket closed after send'); },
    },
  } as unknown as WebClient;
  const input = {
    store: recoveryStore,
    run,
    routine: directRoutine,
    access: { ...access, actorSlackUserId: 'U_ACTOR' },
    now: () => 2_000,
  };

  assert.equal(await deliverRoutineRecoveryNotice(input, client), 'unknown');
  assert.equal(await deliverRoutineRecoveryNotice(input, client), 'superseded');
  assert.equal(opens, 1);
  assert.deepEqual(events, ['unknown']);
});

test('terminal notices point to safe history and share the same dedupe lease', async () => {
  const events: string[] = [];
  let posted = '';
  let blocks = '';
  const client = new WebClient('xoxb-test', {
    slackApiUrl: 'https://slack.invalid/api/', retryConfig: { retries: 0 },
    fetch: async (_url, init) => {
      const body = new URLSearchParams(String(init?.body ?? ''));
      posted = body.get('text') ?? '';
      blocks = body.get('blocks') ?? '';
      return new Response(JSON.stringify({ ok: true, channel: 'C_TEST', ts: '1785000000.000200' }), {
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  await deliverRoutineFailureNotice({
    store: store(events), run, routine: { ...routine, state: 'paused', pausedReason: 'consecutive_failures' }, access,
    publicError: 'The routine stopped safely.', now: () => 2_000,
  }, client);
  assert.match(posted, /I paused the schedule/);
  assert.doesNotMatch(blocks, /rrun_test|!routines show|`routine_test`/);
  assert.match(blocks, /View schedule/);
  assert.doesNotMatch(blocks, /audit-logs/);
  assert.match(blocks, /anthropic\/claude-sonnet-4/);
  assert.deepEqual(events, ['claim-notice', 'notice:delivered:1785000000.000200']);
});

test('routine render is durable before Slack and the receipt settles the same Work attempt', async () => {
  const events: string[] = [];
  const workLifecycle = {
    async beforeDelivery(input: { approvedOutput: string; renderedPayload: string }) {
      events.push('work:before');
      assert.equal(input.approvedOutput, 'Canonical routine output');
      assert.match(input.renderedPayload, /slack_chat_post_message/);
      return 'delivery_routine_work';
    },
    async afterDelivery(input: { outcome: string; deliveryRef?: string }) {
      events.push(`work:after:${input.outcome}:${input.deliveryRef ?? ''}`);
    },
  } as unknown as ShadowWorkLifecycle;
  const client = new WebClient('xoxb-test', {
    slackApiUrl: 'https://slack.invalid/api/', retryConfig: { retries: 0 },
    fetch: async () => {
      events.push('slack:post');
      return new Response(
        JSON.stringify({ ok: true, channel: 'C_TEST', ts: '1785000000.000700' }),
        { headers: { 'content-type': 'application/json' } },
      );
    },
  });
  await deliverRoutineResult({
    store: store(events),
    run,
    routine,
    access,
    message: 'Canonical routine output',
    changeKeyHash: null,
    workLifecycle,
    now: () => 3_000,
  }, client);
  assert.deepEqual(events, [
    'claim',
    'work:before',
    'slack:post',
    'record:delivered:1785000000.000700:',
    'work:after:delivered:slack:C_TEST:1785000000.000700',
  ]);
});

test('through the gateway, a post refused for its blocks posts once more as its text alone under the same claim; an unconfirmed one is never posted again', async () => {
  const chart = routineResultComponents({
    [SLACK_DISPLAY_COMPONENTS_DATA_NAME]: [[{
      kind: 'chart', spec: { title: 'Spend by hour', type: 'line', categories: ['6am', '7am'], series: [{ name: 'Spend', values: [40, 71] }] },
    }]],
  })!;
  const surfaces: string[] = [];
  const state = () => ({
    executeUiSurface: async (request: { kind: string }) => {
      surfaces.push(request.kind);
      return { kind: 'surface', surface: null };
    },
  }) as unknown as SlackStateStore;
  const deliver = async (refusal: Error) => {
    const events: string[] = [];
    const requests: Array<Record<string, unknown>> = [];
    const client = {
      chat: {
        postMessage: async (payload: Record<string, unknown>) => {
          requests.push(payload);
          if (JSON.stringify(payload.blocks).includes('data_visualization')) throw refusal;
          return { ok: true, channel: 'C_TEST', ts: '1785000000.000200' };
        },
      },
    } as unknown as WebClient;
    const outcome = await deliverRoutineResult({
      store: store(events), run, routine, access: { ...access, actorSlackUserId: 'U_RUNS_AS' }, message: 'Spend is on pace.',
      changeKeyHash: null, now: () => 1_000, components: { value: chart, state },
    }, client).catch((error: unknown) => error);
    return { events, requests, outcome };
  };

  // The gateway relays Slack's refusal with its code and no stated effect, as it does for a live reply.
  const refused = await deliver(new SlackTransportError('chat.postMessage', 'invalid_blocks'));
  assert.deepEqual(refused.outcome, { channelId: 'C_TEST', messageTs: '1785000000.000200' });
  assert.deepEqual(refused.events, ['claim', 'record:delivered:1785000000.000200:'], 'one claim and one receipt for both posts');
  assert.equal(refused.requests.length, 2);
  const textAlone = renderRoutineDelivery('Spend is on pace.\n\nSpend by hour\n6am 40, 7am 71', {
    agentName: 'Default', modelLabel: 'anthropic/claude-sonnet-4', agentId: 'agent_default', publicUrl: 'https://chickpea.example',
  });
  assert.deepEqual(
    { text: refused.requests[1]!.text, blocks: refused.requests[1]!.blocks },
    { text: textAlone.text, blocks: textAlone.blocks },
    'the second post is the result as text, with what the refused chart said',
  );
  assert.deepEqual(surfaces, [], 'the refused chart records no surface');

  const unconfirmed = await deliver(new SlackTransportError('chat.postMessage', 'request_timeout'));
  assert.ok(unconfirmed.outcome instanceof RoutineRuntimeError && unconfirmed.outcome.failureClass === 'delivery_unknown');
  assert.equal(unconfirmed.requests.length, 1, 'a post that may have landed is never posted again');
  assert.deepEqual(unconfirmed.events, ['claim', 'record:unknown::delivery_unknown']);
});

test('a delivery error carries only a Slack-shaped platform code', async () => {
  for (const code of ['new_slack_code2', 'ab', 'a'.repeat(64), 'a', 'a'.repeat(65), 'private!' + crypto.randomUUID()]) {
    const client = { chat: { postMessage: async () => { throw { data: { ok: false, error: code } }; } } } as unknown as WebClient;
    await assert.rejects(deliverRoutineResult({
      store: store([]), run, routine, access, message: 'Done.', changeKeyHash: 'b'.repeat(64), now: () => 1_000,
    }, client), error => {
      assert.ok(error instanceof RoutineRuntimeError);
      assert.equal(Reflect.get(error, 'slackErrorCode'), /^[a-z][a-z0-9_]{1,63}$/.test(code) ? code : undefined);
      return true;
    });
  }
});
