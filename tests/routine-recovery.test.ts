import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { AgentRunError, type AgentInstanceHandle, type AgentReply, type DispatchReceipt } from '@flue/runtime';
import { WebClient } from '@slack/web-api';
import * as v from 'valibot';

import { ROUTINE_RESULT_DATA_NAME } from '../src/agents/routine-execution.ts';
import { RoutineModelResultSchema, ROUTINE_UNREAD_SOURCE_INSTRUCTION } from '../src/agents/routine-result.ts';
import type { EffectiveSlackConfig } from '../src/config/effective-config.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { closeNodeStateStores } from '../src/config/state-backend.ts';
import { RoutineAdmissionController } from '../src/routines/admission.ts';
import { drainRoutinePauseNotices } from '../src/routines/delivery.ts';
import { executeRoutineOccurrence } from '../src/routines/execution.ts';
import { ROUTINE_LIMITS } from '../src/routines/limits.ts';
import { RoutineRuntimeError, type RoutineRuntimeAccess } from '../src/routines/runtime.ts';
import { SqliteRoutineStore } from '../src/routines/store.ts';
import type { RoutineDefinition, RoutineDestination, RoutineRun } from '../src/routines/types.ts';
import { SqliteUsageStore } from '../src/usage/store.ts';

/**
 * Scheduled-run recovery, end to end on the real store, settlement, usage
 * ledger and delivery, with a synthetic Slack and agent. Every name, task and
 * result here is synthetic; no customer content.
 */

const NOW = Date.UTC(2026, 11, 3, 16, 0);
const HOUR = 60 * 60_000;
const WORKSPACE = 'T_RECOVERY';
const CHANNEL = 'C_RECOVERY';
const SAVED_THREAD = '1796400000.000100';
const BOT = 'U0RECOVERYBOT';
const MEMBER = 'U0RECOVERYMEMBER';
const TASK = 'Report the synthetic pace of four sample campaigns from the tracker List.';
const BRIEF = 'Synthetic pace: three of four sample campaigns are on track.';
const ROUTINE_NAME = 'Sample pace brief';

const config = {
  workspaceId: WORKSPACE, channelId: CHANNEL, agentId: 'agent_recovery',
  agent: {
    id: 'agent_recovery', kind: 'user', revision: 1, name: 'Pace', instructions: 'Be useful.', enabled: true,
    model: 'anthropic/claude-sonnet-4-6', skills: [], mcpServers: [], apiConnections: [], repositories: [],
  },
  model: 'anthropic/claude-sonnet-4-6', provider: 'anthropic', instructions: 'Be useful.',
  modelAttribution: { source: 'pinned', providerId: 'anthropic' },
} satisfies EffectiveSlackConfig;

interface SlackMessage {
  ts: string;
  user: string;
  text: string;
  thread_ts?: string;
  metadata?: { event_type?: string; event_payload?: Record<string, string> };
}

/** A post Slack takes and acknowledges, takes but loses the acknowledgement of, or drops before taking. */
type PostMode = 'ok' | 'accepted_lost' | 'dropped';

function fakeSlack() {
  const topLevel: SlackMessage[] = [];
  const threads = new Map<string, SlackMessage[]>();
  const posts: SlackMessage[] = [];
  const postModes: PostMode[] = [];
  const calls = { history: 0, replies: 0, posts: 0 };
  const reads = { failing: false };
  let sequence = 0;
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const method = new URL(request.url).pathname.split('/').at(-1)!;
    const form = new URLSearchParams(await request.clone().text().catch(() => ''));
    if (method === 'chat.postMessage') {
      calls.posts += 1;
      const mode = postModes.shift() ?? 'ok';
      if (mode === 'dropped') throw new Error('socket hang up before Slack took the post');
      sequence += 1;
      const metadata = form.get('metadata');
      const message: SlackMessage = {
        ts: `17964${String(sequence).padStart(5, '0')}.000200`,
        user: BOT,
        text: form.get('text') ?? '',
        ...(form.get('thread_ts') ? { thread_ts: form.get('thread_ts')! } : {}),
        ...(metadata ? { metadata: JSON.parse(metadata) } : {}),
      };
      posts.push(message);
      if (message.thread_ts) threads.set(message.thread_ts, [...threads.get(message.thread_ts) ?? [], message]);
      else topLevel.push(message);
      if (mode === 'accepted_lost') throw new Error('socket hang up after Slack took the post');
      return Response.json({ ok: true, channel: CHANNEL, ts: message.ts });
    }
    if (method === 'conversations.history') {
      calls.history += 1;
      if (reads.failing) return Response.json({ ok: false, error: 'internal_error' });
      return Response.json({ ok: true, messages: [...topLevel].reverse(), has_more: false });
    }
    if (method === 'conversations.replies') {
      calls.replies += 1;
      if (reads.failing) return Response.json({ ok: false, error: 'internal_error' });
      return Response.json({ ok: true, messages: threads.get(form.get('ts') ?? '') ?? [], has_more: false });
    }
    return Response.json({ ok: true });
  }) as typeof globalThis.fetch;
  const client = new WebClient('xoxb-recovery', { retryConfig: { retries: 0 }, fetch } as never);
  return {
    client, calls, reads, postModes, posts,
    briefs: () => posts.filter((post) => post.text.includes(BRIEF)),
    notices: () => posts.filter((post) => !post.text.includes(BRIEF)),
  };
}

interface ReadControl {
  /** Resolves once the observer is reading the agent. */
  reading: Promise<void>;
  /** Lets the agent's reply reach the observer. */
  finish(): void;
}

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

type StreamEvent = Record<string, unknown>;

interface Harness {
  store: SqliteRoutineStore;
  settings: SqliteSettingsStore;
  slack: ReturnType<typeof fakeSlack>;
  clock: { at: number };
  run: RoutineRun;
  routine: RoutineDefinition;
  attempt: number;
  dispatches: { count: number };
  reads: { count: number };
  prompts: { count: number };
  persistenceErrors: Array<Record<string, unknown>>;
  /** Each live access resolve answers with the next entry; an empty script answers with access as it was. */
  accessScript: Array<'ok' | Error | Partial<RoutineRuntimeAccess>>;
  /** Each memory delivery lease answers with the next entry; an empty script holds. */
  leaseScript: Array<boolean | Error>;
  /** One observer: its own agent read, which replies when `finish` is called, unless `immediate`. */
  observe(options?: {
    reply?: () => AgentReply;
    events?: StreamEvent[];
    readError?: () => unknown;
    immediate?: boolean;
  }): { outcome: Promise<string>; control: ReadControl };
  execute(options?: Parameters<Harness['observe']>[0]): Promise<string>;
  current(): Promise<RoutineRun>;
}

const SUBMISSION = 'submission_recovery';

function reply(data: Record<string, unknown> = {}): AgentReply {
  return {
    submissionId: SUBMISSION, uid: 'uid_recovery', text: BRIEF,
    data: { [ROUTINE_RESULT_DATA_NAME]: [{ outcome: 'succeeded', message: BRIEF, ...data }] },
    metadata: { chickpea: { schemaVersion: 1, requestedModel: config.model, usage: { input: 120, output: 40, totalTokens: 160 } } },
  };
}

async function harness(t: TestContext, suffix: string, options: { destination?: RoutineDestination; runtimePlanExtras?: Record<string, unknown> } = {}): Promise<Harness> {
  const keys = ['SLACK_STATE_DB_PATH', 'TAG_DB_PATH', 'CHICKPEA_AUTH_DB_PATH'] as const;
  const previous = keys.map((key) => process.env[key]);
  for (const key of keys) process.env[key] = ':memory:';
  closeNodeStateStores();
  const clock = { at: NOW + 1_000 };
  const store = new SqliteRoutineStore(':memory:', () => clock.at);
  const settings = new SqliteSettingsStore(':memory:', () => clock.at);
  const usage = new SqliteUsageStore(':memory:', () => clock.at);
  t.after(() => {
    store.close();
    settings.close();
    usage.close();
    closeNodeStateStores();
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
  });
  const slack = fakeSlack();
  const routine = await store.save({
    actorId: MEMBER, actorClass: 'member', workspaceId: WORKSPACE, channelId: CHANNEL,
    ...(options.destination ? { destination: options.destination } : {}),
    draft: {
      action: 'create', routineId: `routine_${suffix}`, nextRunAt: NOW + 24 * HOUR, projectedDailyStarts: 1,
      reservations: [{ windowStart: NOW + 24 * HOUR, count: 1 }],
      definition: {
        name: ROUTINE_NAME, description: '', taskText: TASK,
        triggerKind: 'schedule', scheduleInput: '0 8 * * *',
        scheduleJson: JSON.stringify({ version: 1, kind: 'cron', expression: '0 8 * * *' }),
        timezone: 'America/Los_Angeles', outputPolicy: 'post', authorityMode: 'live_channel_v1',
      },
    },
    idempotencyKey: `create:${suffix}`,
  });
  const created = await store.createOccurrence({
    runId: `rrun_${suffix}`, idempotencyKey: `run:${suffix}`, routineId: routine.id, routineVersion: 1,
    scheduledFor: NOW, triggerSource: 'schedule', queuedAt: NOW, deadlineAt: NOW + ROUTINE_LIMITS.occurrenceDeadlineMs,
  });
  const admission = await store.startAdmissionAttempt({
    occurrenceId: created.id, owner: 'heartbeat', invokeStartedAt: NOW, leaseUntil: NOW + 30_000,
  });
  const dispatches = { count: 0 };
  const reads = { count: 0 };
  const prompts = { count: 0 };
  const persistenceErrors: Array<Record<string, unknown>> = [];
  const accessScript: Harness['accessScript'] = [];
  const leaseScript: Harness['leaseScript'] = [];
  const nextLease = async () => {
    const next = leaseScript.shift() ?? true;
    if (next instanceof Error) throw next;
    return next;
  };
  const receipt: DispatchReceipt = { submissionId: SUBMISSION, acceptedAt: new Date(NOW).toISOString(), uid: 'uid_recovery' };
  const baseAccess = (): RoutineRuntimeAccess => ({
    config: { ...config, workspaceId: routine.workspaceId, channelId: routine.channelId },
    accessHash: 'a'.repeat(64), botToken: 'xoxb-recovery', botUserId: BOT, client: slack.client,
    actorSlackUserId: MEMBER, channelShared: false,
  });

  const observe: Harness['observe'] = (observer = {}) => {
    const reading = deferred();
    const released = deferred();
    if (observer.immediate !== false) released.resolve();
    const handle: AgentInstanceHandle = {
      id: `routineagent_${suffix}`,
      dispatch: async () => {
        dispatches.count += 1;
        return receipt;
      },
      read: async (_receipt, readOptions) => {
        reads.count += 1;
        readOptions?.onEvent?.({ type: 'message-started', messageId: 'msg_1', submissionId: SUBMISSION } as never);
        for (const event of observer.events ?? []) readOptions?.onEvent?.(event as never);
        reading.resolve();
        await released.promise;
        if (observer.readError) throw observer.readError();
        return observer.reply?.() ?? reply();
      },
      abort: async () => {},
    };
    const outcome = executeRoutineOccurrence({ env: {}, store, occurrenceId: created.id, attempt: admission.attempt }, {
      now: () => clock.at,
      settingsStore: settings,
      usageRecordingEnabled: true,
      usageStore: usage,
      persistenceTelemetrySink: { info: () => {}, error: (record) => persistenceErrors.push(record) },
      loadCatalog: async () => ({ status: 'bundled' as const, revision: 0 }),
      resolveCredential: async () => null,
      resolveModel: async () => ({ model: config.model }),
      codingWorkspaceConfigured: async () => false,
      resolveAccess: async () => {
        const next = accessScript.shift() ?? 'ok';
        if (next instanceof Error) throw next;
        return next === 'ok' ? baseAccess() : { ...baseAccess(), ...next };
      },
      preparePrompt: async (run, saved) => {
        prompts.count += 1;
        return {
          prompt: `Execute ${run.id}`,
          turn: {
            workspaceId: saved.workspaceId, channelId: saved.channelId, eventId: run.id, text: TASK, userId: MEMBER,
            messageTs: '1796400060.000100', threadTs: '1796400060.000100', source: 'app_mention', contextMode: 'channel_history',
          },
          memoryEpoch: 1,
          validateMemoryLease: nextLease,
          confirmMemory: async () => undefined,
        };
      },
      prepareMemoryLease: async () => nextLease,
      threadRecord: {
        getWorkspaceInstallation: async () => undefined,
        putSlackPublicContext: async () => undefined,
        putAgentThreadRoute: async () => undefined,
      } as never,
      handle,
    });
    return {
      outcome,
      control: { reading: Promise.race([reading.promise, outcome.then(() => undefined)]), finish: released.resolve },
    };
  };

  return {
    store, settings, slack, clock, routine, attempt: admission.attempt, dispatches, reads, prompts,
    persistenceErrors, accessScript, leaseScript, observe,
    run: created,
    execute: (options) => observe(options).outcome,
    current: async () => (await store.getRun(created.id))!,
  };
}

/** The window in which a lost post's outcome can still be settled: past it, its read back is final. */
const SETTLED = ROUTINE_LIMITS.deliveryLeaseMs;

function orders<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [items.slice()];
  return items.flatMap((item, index) =>
    orders([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]));
}

async function assertDeliveredOnce(h: Harness): Promise<void> {
  const run = await h.current();
  assert.equal(run.status, 'succeeded', `delivered: ${run.failureClass ?? ''} ${run.publicError ?? ''}`);
  assert.equal(run.deliveryStatus, 'delivered');
  assert.equal(h.slack.briefs().length, 1, 'exactly one brief reached Slack');
  assert.equal(h.slack.notices().length, 0, 'and no warning');
  assert.equal(run.noticeDeliveryStatus, 'none');
  const routine = await h.store.getRoutine(h.routine.id);
  assert.deepEqual([routine?.state, routine?.consecutiveFailures], ['active', 0], 'the next run stays on');
  assert.equal(h.dispatches.count, 1, 'the model ran once');
}

// 1. The December 3 shape: three heartbeats observe one dispatched run. The
// second would have met a spent history-read budget, the third a recovered
// one; none of them reads history or builds a prompt, so their completion
// order cannot change the outcome.
for (const order of orders(['original', 'throttled', 'recovered'] as const)) {
  test(`three overlapping observers deliver one brief whichever finishes first (${order.join(', ')})`, async (t) => {
    const h = await harness(t, `race_${order.join('_')}`);
    const listWrite = [
      { type: 'tool-input', messageId: 'msg_1', toolCallId: 'call_list', toolName: 'create_slack_list_item', input: {} },
      { type: 'tool-output', toolCallId: 'call_list', output: { ok: true } },
    ];
    await h.settings.setSetting(`slack_lists.writes.v1:occurrence:${h.run.id}`, JSON.stringify({
      schemaVersion: 1, workspaceId: WORKSPACE,
      entries: [{ toolCallId: 'call_list', operation: 'create_item', inputSha256: 'b'.repeat(64), status: 'confirmed' }],
    }));
    const observers = {} as Record<(typeof order)[number], ReturnType<Harness['observe']>>;
    observers.original = h.observe({ immediate: false, events: listWrite });
    await observers.original.control.reading;

    // While the original reads, a later heartbeat attaches nothing.
    h.clock.at = NOW + 60_000;
    assert.equal(await h.execute(), 'resumable', 'the live lease holds off a second observer');
    let attached = 0;
    const summary = await new RoutineAdmissionController(h.store, {
      execute: async () => { attached += 1; return 'completed'; },
    }).process(h.clock.at, 'heartbeat-801');
    assert.deepEqual([attached, summary.deferred], [0, 1], 'admission skips a run another heartbeat reads');

    // Each later observer attaches only once the lease before it lapsed unrenewed.
    h.clock.at = NOW + 1_000 + ROUTINE_LIMITS.observationLeaseMs + 1;
    observers.throttled = h.observe({ immediate: false, events: listWrite });
    await observers.throttled.control.reading;
    h.clock.at += ROUTINE_LIMITS.observationLeaseMs + 1;
    observers.recovered = h.observe({ immediate: false, events: listWrite });
    await observers.recovered.control.reading;
    assert.equal(h.reads.count, 3);

    for (const name of order) {
      observers[name].control.finish();
      assert.equal(await observers[name].outcome, 'completed', `${name} settles`);
    }
    await assertDeliveredOnce(h);
    assert.equal(h.prompts.count, 1, 'only the dispatching observer built a prompt');
    assert.equal(h.slack.calls.history, 0, 'no observer read Channel history');
    assert.deepEqual(h.persistenceErrors, [], 'overlapping observers record one usage terminal and no persistence error');
    const run = await h.current();
    assert.equal(run.flueAgentSettlement?.outcome, 'completed');
    assert.deepEqual(run.sideEffects, { confirmedWrites: 1, uncertainWrites: 0, categories: ['slack_list'] });
    const ledger = JSON.parse((await h.settings.getSetting(`slack_lists.writes.v1:occurrence:${h.run.id}`))!);
    assert.equal(ledger.entries.length, 1, 'the List write was not repeated');
    assert.deepEqual(await h.store.listUnreportedOperatorIncidents(), []);
  });
}

test('three overlapping observers released together deliver one brief and record one usage terminal', async (t) => {
  const h = await harness(t, 'race_together');
  const observers = [h.observe({ immediate: false })];
  await observers[0]!.control.reading;
  for (let index = 1; index < 3; index += 1) {
    h.clock.at += ROUTINE_LIMITS.observationLeaseMs + 1;
    observers.push(h.observe({ immediate: false }));
    await observers[index]!.control.reading;
  }
  for (const observer of observers) observer.control.finish();
  const outcomes = await Promise.all(observers.map((observer) => observer.outcome));
  assert.ok(outcomes.every((outcome) => outcome === 'completed' || outcome === 'resumable'), outcomes.join());
  if ((await h.current()).status === 'running') assert.equal(await h.execute(), 'completed');
  await assertDeliveredOnce(h);
  assert.deepEqual(h.persistenceErrors, []);
});

// 2. Access that is definitely revoked while the run works fails closed: the
// result is withheld, and the one notice names the blocker and its fix.
const revocations: Array<{
  name: string;
  revoke: (h: Harness) => void;
  failureClass: string;
  says: RegExp;
}> = [
  {
    name: 'its Channel grant stops being active',
    revoke: (h) => { h.leaseScript.push(false); },
    failureClass: 'access_denied', says: /sharing or settings changed[\s\S]*resume the schedule/,
  },
  {
    name: 'its Runs-as member leaves the Channel',
    revoke: (h) => {
      h.accessScript.push('ok', new RoutineRuntimeError('creator_ineligible', 'The routine Runs as member left this channel.'));
    },
    failureClass: 'creator_ineligible', says: /runs as a member who left this channel[\s\S]*take it over/,
  },
  {
    name: 'its Channel becomes shared outside the workspace',
    revoke: (h) => { h.accessScript.push('ok', { accessHash: 'c'.repeat(64), channelShared: true }); },
    failureClass: 'access_denied', says: /sharing or settings changed/,
  },
  {
    name: 'its Channel gains a pending Slack Connect share',
    revoke: (h) => { h.accessScript.push('ok', { accessHash: 'd'.repeat(64), channelShared: true }); },
    failureClass: 'access_denied', says: /sharing or settings changed/,
  },
  {
    name: 'its Agent is turned off',
    revoke: (h) => {
      h.accessScript.push('ok', new RoutineRuntimeError('assignment_missing', 'The Agent is no longer assigned here.'));
    },
    failureClass: 'assignment_missing', says: /no longer turned on in this channel[\s\S]*Turn it back on in Admin/,
  },
];
for (const { name, revoke, failureClass, says } of revocations) {
  test(`a run whose access is revoked while it works withholds its result when ${name}`, async (t) => {
    const h = await harness(t, `revoked_${failureClass}_${name.length}`);
    revoke(h);
    assert.equal(await h.execute(), 'completed');
    const run = await h.current();
    assert.deepEqual([run.status, run.failureClass], ['failed', failureClass]);
    assert.equal(h.slack.briefs().length, 0, 'the result is never posted');
    assert.equal(h.slack.notices().length, 1, 'one notice');
    assert.match(h.slack.notices()[0]!.text, says);
    assert.match(h.slack.notices()[0]!.text, /I withheld the report scheduled for/);
    assert.deepEqual([run.noticeDeliveryStatus, run.deliveryStatus], ['delivered', 'none']);
    assert.notEqual(run.failureClass, 'unknown_external_outcome');
    assert.equal(run.flueAgentSettlement?.outcome, 'completed', 'the finished report is kept, not discarded');
    assert.notEqual((await h.store.getRoutine(h.routine.id))?.state, 'active', 'the schedule stops until the blocker is cleared');
    assert.deepEqual(await h.store.listUnreportedOperatorIncidents(), [], 'a customer blocker is not an operator incident');
  });
}

// 3. An outage while access or the memory lease is checked defers the run; a
// later heartbeat delivers the saved result without running the model again.
test('a transient access or memory-lease outage before delivery recovers on a later heartbeat with one brief and no warning', async (t) => {
  const h = await harness(t, 'transient_auth');
  h.accessScript.push('ok', new RoutineRuntimeError('slack_rate_limited', 'Current Slack channel access could not be verified.'));
  assert.equal(await h.execute(), 'resumable');
  let run = await h.current();
  assert.deepEqual([run.status, run.flueAgentSettlement?.outcome, run.deliveryStatus], ['running', 'completed', 'none']);

  h.clock.at += 60_000;
  h.leaseScript.push(Object.assign(new Error('memory store reset'), { retryable: true }));
  assert.equal(await h.execute(), 'resumable');

  h.clock.at += 60_000;
  assert.equal(await h.execute(), 'completed');
  await assertDeliveredOnce(h);
  assert.equal(h.reads.count, 1, 'the agent was read once');
  run = await h.current();
  const events = await h.store.listRecoveryEvents({ occurrenceId: run.id });
  assert.deepEqual(events.map(({ stage, reason, outcome }) => `${stage}:${reason}:${outcome}`), [
    'access:slack_rate_limited:deferred', 'memory_lease:dependency_unavailable:deferred', 'delivery:completed:recovered',
  ]);
});

test('an access outage before dispatch defers the occurrence instead of failing it', async (t) => {
  const h = await harness(t, 'transient_admission');
  h.accessScript.push(new RoutineRuntimeError('slack_rate_limited', 'Current Slack channel access could not be verified.'));
  assert.equal(await h.execute(), 'resumable');
  assert.equal((await h.current()).status, 'admitting');
  assert.equal(h.dispatches.count, 0);
  assert.equal(await h.execute(), 'completed');
  await assertDeliveredOnce(h);
});

// 4. Slack took the post but its acknowledgement was lost: the run reads its
// own post back by its metadata and settles, posting nothing again.
for (const destination of ['channel', 'saved thread'] as const) {
  test(`a post Slack took whose acknowledgement was lost is read back in its ${destination} and settles with no duplicate`, async (t) => {
    const h = await harness(t, `ack_lost_${destination.replace(' ', '_')}`, destination === 'saved thread'
      ? { destination: { kind: 'channel', channelId: CHANNEL, threadTs: SAVED_THREAD } }
      : {});
    h.slack.postModes.push('accepted_lost');
    assert.equal(await h.execute(), 'resumable', 'an unconfirmed post waits to be read back');
    let run = await h.current();
    assert.equal(run.deliveryStatus, 'unknown');
    if (destination === 'saved thread') assert.equal(run.deliveryThreadTs, SAVED_THREAD);

    h.clock.at += SETTLED;
    assert.equal(await h.execute(), 'completed');
    await assertDeliveredOnce(h);
    run = await h.current();
    assert.equal(run.deliveryMessageTs, h.slack.briefs()[0]!.ts);
    assert.equal(h.slack.calls.posts, 1, 'nothing was posted again');
    if (destination === 'saved thread') {
      assert.equal(h.slack.briefs()[0]!.thread_ts, SAVED_THREAD);
      assert.ok(h.slack.calls.replies >= 1, 'the saved thread was read');
      assert.equal(h.slack.calls.history, 0);
    } else {
      assert.ok(h.slack.calls.history >= 1, 'the Channel was read');
    }
    const events = await h.store.listRecoveryEvents({ occurrenceId: run.id });
    assert.deepEqual(events.map(({ reason, outcome }) => `${reason}:${outcome}`),
      ['ack_lost:deferred', 'ack_lost:reconciled', 'completed:recovered']);
  });
}

// 5. Slack dropped the post before taking it: read back proves it absent, so
// only delivery is retried.
test('a post Slack dropped before taking it is proven absent and only its delivery is retried', async (t) => {
  const h = await harness(t, 'dropped');
  h.slack.postModes.push('dropped');
  assert.equal(await h.execute(), 'resumable');
  assert.equal((await h.current()).deliveryStatus, 'unknown');
  h.clock.at += SETTLED;
  assert.equal(await h.execute(), 'completed');
  await assertDeliveredOnce(h);
  const run = await h.current();
  assert.equal(run.deliveryAttempts, 2);
  assert.equal(h.reads.count, 1, 'the model and its tools ran once');
  const events = await h.store.listRecoveryEvents({ occurrenceId: run.id });
  assert.deepEqual(events.map(({ reason, outcome }) => `${reason}:${outcome}`),
    ['ack_lost:deferred', 'post_absent:retried', 'completed:recovered']);
});

// 6. A read back that stays inconclusive past the window never posts blind.
test('a read back still inconclusive past its window keeps the saved result, posts no duplicate and sends one factual update', async (t) => {
  const h = await harness(t, 'inconclusive');
  h.slack.postModes.push('dropped');
  assert.equal(await h.execute(), 'resumable');
  h.slack.reads.failing = true;
  h.clock.at += SETTLED;
  assert.equal(await h.execute(), 'resumable', 'an unavailable read back waits while the window is open');
  const window = Math.max(h.run.deadlineAt, (await h.current()).flueAgentSettlement!.settledAt + ROUTINE_LIMITS.deliveryRecoveryWindowMs);
  h.clock.at = window + 1;
  assert.equal(await h.execute(), 'completed');

  const run = await h.current();
  assert.deepEqual([run.status, run.failureClass], ['failed', 'delivery_unknown']);
  assert.equal(run.deliveryStatus, 'unknown', "the result's own receipt stays unknown");
  assert.equal(run.noticeDeliveryStatus, 'delivered', 'the update has its own receipt');
  assert.notEqual(run.noticeDeliveryMessageTs, run.deliveryMessageTs);
  assert.equal(run.flueAgentSettlement?.outcome === 'completed' && run.flueAgentSettlement.result.message, BRIEF,
    'the finished report is preserved');
  assert.equal(h.slack.calls.posts, 2, 'the dropped post and one update; no blind repost');
  assert.equal(h.slack.briefs().length, 0);
  const [update] = h.slack.notices();
  assert.match(update!.text, /I finished the report[\s\S]*did not confirm that it was posted, so I did not post it again/);
  assert.match(update!.text, /ask me to run it again\. The next run, .*, stays on schedule\./);
  assert.equal(update!.metadata?.event_payload?.notice, 'uncertain_delivery', 'an update never reads back as the result');
  assert.equal((await h.store.getRoutine(h.routine.id))?.state, 'active');
  const incidents = await h.store.listUnreportedOperatorIncidents();
  assert.equal(incidents.length, 1);
  assert.deepEqual([incidents[0]!.incidentKey, incidents[0]!.kind, incidents[0]!.nextRecoveryStep],
    [`occ:${run.id}`, 'delivery_failed_after_recovery', 'next_run_scheduled']);
});

// 7. A source that could not be read leaves the verified findings useful.
test('a result with one source unavailable delivers its verified findings, marked partial', async (t) => {
  const h = await harness(t, 'partial');
  const partial = `${BRIEF} The budget List could not be read, so pacing against budget is unknown; no budget change is recommended.`;
  assert.equal(await h.execute({ reply: () => ({
    ...reply(), data: { [ROUTINE_RESULT_DATA_NAME]: [{ outcome: 'succeeded', message: partial, completeness: 'partial' }] },
  }) }), 'completed');
  const run = await h.current();
  assert.equal(run.status, 'succeeded');
  assert.equal(run.flueAgentSettlement?.outcome === 'completed' && run.flueAgentSettlement.result.completeness, 'partial');
  assert.equal(h.slack.briefs().length, 1);
  assert.match(h.slack.briefs()[0]!.text, /could not be read[\s\S]*no budget change is recommended/);
  assert.match(ROUTINE_UNREAD_SOURCE_INSTRUCTION, /completeness="partial"[\s\S]*which source was unavailable[\s\S]*leave out any recommendation that depends on the missing evidence/);
  assert.equal(v.safeParse(RoutineModelResultSchema, { outcome: 'succeeded', message: 'x', completeness: 'partial' }).success, true);
  assert.equal(v.safeParse(RoutineModelResultSchema, { outcome: 'succeeded', message: 'x', completeness: 'mostly' }).success, false);
});

// 8. A run that misses its deadline with nothing uncertain: one factual
// update, no promise of a retry, and the next run stays on.
test('a run that misses its deadline with no uncertain write sends one factual update and keeps its next run', async (t) => {
  const h = await harness(t, 'missed');
  assert.equal(await h.execute({
    readError: () => {
      h.clock.at = h.run.deadlineAt + 1;
      return new DOMException('The read timed out.', 'TimeoutError');
    },
  }), 'completed');
  const run = await h.current();
  assert.deepEqual([run.status, run.failureClass], ['failed', 'deadline_exceeded']);
  assert.deepEqual(run.sideEffects, { confirmedWrites: 0, uncertainWrites: 0, categories: [] });
  assert.equal(h.slack.notices().length, 1);
  const [update] = h.slack.notices();
  assert.match(update!.text, /could not be delivered\. Nothing is needed from you\. The next run, .*, stays on schedule\./);
  assert.doesNotMatch(update!.text, /retry|review|resume/i);
  const routine = await h.store.getRoutine(h.routine.id);
  assert.deepEqual([routine?.state, routine?.consecutiveFailures], ['active', 0]);
  const incidents = await h.store.listUnreportedOperatorIncidents();
  assert.deepEqual(incidents.map(({ kind, failedStage, resultStatus }) => [kind, failedStage, resultStatus]),
    [['delivery_failed_after_recovery', 'execution', 'deadline_exceeded']]);
});

// 9. Verified Slack List writes are confirmed, never uncertain; one external
// write that started and never returned is, and only that pauses.
function listWrites(count: number): StreamEvent[] {
  return Array.from({ length: count }, (_, index) => [
    { type: 'tool-input', messageId: 'msg_1', toolCallId: `call_log_${index}`, toolName: 'create_slack_list_item', input: {} },
    { type: 'tool-output', toolCallId: `call_log_${index}`, output: { ok: true } },
  ]).flat();
}

async function confirmListWrites(h: Harness, count: number): Promise<void> {
  await h.settings.setSetting(`slack_lists.writes.v1:occurrence:${h.run.id}`, JSON.stringify({
    schemaVersion: 1, workspaceId: WORKSPACE,
    entries: Array.from({ length: count }, (_, index) => ({
      toolCallId: `call_log_${index}`, operation: 'create_item', inputSha256: String(index).padStart(64, '0'), status: 'confirmed',
    })),
  }));
}

const providerFailure = () => new AgentRunError({
  outcome: 'failed', submissionId: SUBMISSION, cause: { type: 'operation_failed', message: 'provider unavailable' },
});

test('eight verified Budget Log writes stay confirmed and never make a failed run uncertain', async (t) => {
  const h = await harness(t, 'verified_writes');
  await confirmListWrites(h, 8);
  assert.equal(await h.execute({ events: listWrites(8), readError: providerFailure }), 'completed');
  const run = await h.current();
  assert.deepEqual([run.status, run.failureClass], ['failed', 'tool_failed']);
  assert.deepEqual(run.sideEffects, { confirmedWrites: 8, uncertainWrites: 0, categories: ['slack_list'] });
  const routine = await h.store.getRoutine(h.routine.id);
  assert.deepEqual([routine?.state, routine?.consecutiveFailures], ['active', 1], 'one task failure counts, and pauses nothing');
  assert.equal(h.slack.notices().length, 1);
  assert.doesNotMatch(h.slack.notices()[0]!.text, /could not confirm/);

  const completed = await harness(t, 'verified_writes_completed');
  await confirmListWrites(completed, 8);
  assert.equal(await completed.execute({ events: listWrites(8) }), 'completed');
  await assertDeliveredOnce(completed);
  assert.deepEqual((await completed.current()).sideEffects, { confirmedWrites: 8, uncertainWrites: 0, categories: ['slack_list'] });
});

test('one external write that started and never returned pauses the schedule and names what to check', async (t) => {
  const h = await harness(t, 'uncertain_write');
  await confirmListWrites(h, 8);
  const events = [
    ...listWrites(8),
    { type: 'tool-input', messageId: 'msg_1', toolCallId: 'call_crm', toolName: 'mcp__crm__update_deal', input: {} },
  ];
  assert.equal(await h.execute({ events, readError: providerFailure }), 'completed');
  const run = await h.current();
  assert.deepEqual([run.status, run.failureClass], ['failed', 'unknown_external_outcome']);
  assert.deepEqual(run.sideEffects, {
    confirmedWrites: 8, uncertainWrites: 1, categories: ['mcp', 'slack_list'], uncertainCategories: ['mcp'],
  });
  assert.equal((await h.store.getRoutine(h.routine.id))?.state, 'paused');
  assert.equal(h.slack.notices().length, 1, 'one notice');
  assert.match(h.slack.notices()[0]!.text,
    /stopped after a change in a connected MCP server that I could not confirm\. Check whether that change went through[\s\S]*resume the schedule/);
  assert.equal((await h.store.getRecoveryDelivery(run.id))?.status, 'accepted', "the notice settles the pause's root notice");
  const drained = await drainRoutinePauseNotices({ store: h.store, env: {} });
  assert.equal(drained.scanned, 0);
  assert.equal(h.slack.notices().length, 1, 'never a second warning');
  const incidents = await h.store.listUnreportedOperatorIncidents();
  assert.deepEqual(incidents.map(({ kind, confirmedWrites, uncertainWrites, nextRecoveryStep }) =>
    [kind, confirmedWrites, uncertainWrites, nextRecoveryStep]),
  [['uncertain_external_effect', 8, 1, 'customer_checks_external_change']]);
});

// 10. Operator incidents group one occurrence's retries into one row, and a
// routine that keeps recovering opens one pattern incident; none holds content.
test('operator incidents group retries per occurrence and open one repeated-recoveries incident, with no content', async (t) => {
  const h = await harness(t, 'incidents');
  const at = NOW + HOUR;
  const base = {
    kind: 'delivery_failed_after_recovery' as const, routineId: h.routine.id, occurrenceId: h.run.id,
    failedStage: 'readback', resultStatus: 'delivery_unknown', deliveryStatus: 'unknown',
    confirmedWrites: 0, uncertainWrites: 0, effectCategories: [], scheduleState: 'active', nextRecoveryStep: 'next_run_scheduled',
  };
  await h.store.recordOperatorIncident({ ...base, at });
  const again = await h.store.recordOperatorIncident({ ...base, at: at + 60_000 });
  assert.deepEqual([again.attemptCount, again.revision, again.firstSeenAt, again.lastSeenAt], [2, 2, at, at + 60_000]);
  assert.equal((await h.store.listUnreportedOperatorIncidents()).length, 1, 'one incident for every retry of the occurrence');
  await h.store.markOperatorIncidentReported({ incidentKey: again.incidentKey, revision: again.revision, at: at + 61_000 });
  assert.deepEqual(await h.store.listUnreportedOperatorIncidents(), []);
  await h.store.recordOperatorIncident({ ...base, at: at + 120_000 });
  assert.equal((await h.store.listUnreportedOperatorIncidents())[0]?.revision, 3, 'a later change is reported again');

  for (let index = 0; index < 4; index += 1) {
    const occurrenceId = `rrun_recovered_${index}`;
    await h.store.recordRecoveryEvent({ occurrenceId, routineId: h.routine.id, stage: 'readback', reason: 'ack_lost', outcome: 'reconciled', at: at + index * HOUR });
    const recorded = await h.store.recordRecoveryEvent({
      occurrenceId, routineId: h.routine.id, stage: 'delivery', reason: 'completed', outcome: 'recovered', at: at + index * HOUR + 1,
    });
    assert.equal(Boolean(recorded.incident), index >= 2, `the third recovered occurrence opens the pattern incident (${index})`);
  }
  const repeated = (await h.store.listUnreportedOperatorIncidents()).filter(({ kind }) => kind === 'repeated_recoveries');
  assert.equal(repeated.length, 1);
  assert.equal(repeated[0]!.incidentKey, `repeat:${h.routine.id}:${new Date(at).toISOString().slice(0, 10)}`);
  assert.equal(repeated[0]!.attemptCount, 2);

  const stored = JSON.stringify({
    incidents: await h.store.listUnreportedOperatorIncidents(),
    events: await h.store.listRecoveryEvents({ routineId: h.routine.id }),
  });
  for (const content of [TASK, BRIEF, ROUTINE_NAME, MEMBER, 'Pace']) {
    assert.equal(stored.includes(content), false, `no ${content} in incidents or events`);
  }
});

test('a run that recovered its delivery leaves content-free recovery events only', async (t) => {
  const h = await harness(t, 'recovery_events_content');
  h.slack.postModes.push('accepted_lost');
  await h.execute();
  h.clock.at += SETTLED;
  await h.execute();
  const stored = JSON.stringify(await h.store.listRecoveryEvents({ occurrenceId: h.run.id }));
  for (const content of [TASK, BRIEF, ROUTINE_NAME, MEMBER]) assert.equal(stored.includes(content), false);
});
