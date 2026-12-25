import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { AgentRunError, type AgentInstanceHandle, type AgentReply, type DispatchReceipt } from '@flue/runtime';
import { WebClient } from '@slack/web-api';
import * as v from 'valibot';

import { ROUTINE_RESULT_DATA_NAME } from '../src/agents/routine-execution.ts';
import { RoutineModelResultSchema, ROUTINE_UNREAD_SOURCE_INSTRUCTION } from '../src/agents/routine-result.ts';
import { parseRoutineExecutionInitialData } from '../src/agents/routine-execution-data.ts';
import { CfRoutineStore, FreshTagStateStubs, isStateStoreDisconnect } from '../src/config/cf-state-proxies.ts';
import type { EffectiveSlackConfig } from '../src/config/effective-config.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { closeNodeStateStores, getSlackStateStore } from '../src/config/state-backend.ts';
import type { TagStateRpc } from '../src/config/state-rpc.ts';
import type { EffectiveConnectionAccount } from '../src/connections/types.ts';
import { INTERACTIVE_SURFACE_SLOT, SLACK_SCHEDULED_SURFACE_DATA_NAME } from '../src/slack/ui/interactive-tools.ts';
import { postSurfaceSlot, uiSurfaceId } from '../src/slack/ui/surface.ts';
import type { StateDb } from '../src/state/state-db.ts';
import { RoutineAdmissionController } from '../src/routines/admission.ts';
import { claimRoutinePost, readBackOwnPost, RoutineDeliverySupersededError } from '../src/routines/day-post.ts';
import { drainRoutinePauseNotices } from '../src/routines/delivery.ts';
import { executeRoutineOccurrence } from '../src/routines/execution.ts';
import { ROUTINE_LIMITS } from '../src/routines/limits.ts';
import { routineNoticeCopy } from '../src/routines/notice-copy.ts';
import { compileEffectiveConnections, frozenConnectionsPermitted } from '../src/routines/reattachment.ts';
import type { PreparedRoutinePrompt } from '../src/routines/prompt.ts';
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
  blocks?: Array<Record<string, unknown>>;
  ts: string;
  user: string;
  text: string;
  thread_ts?: string;
  metadata?: { event_type?: string; event_payload?: Record<string, string> };
  /** The bot token that posted it. */
  token?: string;
}

/**
 * A post Slack takes and acknowledges, takes but loses the acknowledgement
 * of, drops before taking, or refuses because the bot is not in the Channel
 * or the thread it replies under is gone.
 */
type PostMode = 'ok' | 'accepted_lost' | 'dropped' | 'not_in_channel' | 'thread_not_found';

const BASE_TOKEN = 'xoxb-recovery';
const APP_TOKEN = 'xoxb-recovery-app';
const APP_BOT = 'U0RECOVERYAPPBOT';

function fakeSlack() {
  const topLevel: SlackMessage[] = [];
  const threads = new Map<string, SlackMessage[]>();
  const posts: SlackMessage[] = [];
  const postModes: PostMode[] = [];
  const calls = { history: 0, replies: 0, posts: 0 };
  const reads = { failing: false };
  /** Decides one post as it arrives, before `postModes`; it may also move the test's clock or run a sweep. */
  const hooks: {
    onPost?: (post: { token: string; text: string; threadTs?: string }) => Promise<PostMode | undefined>;
    /** Runs as a read back reads Slack, before Slack answers. */
    onRead?: (() => Promise<void>) | undefined;
  } = {};
  let sequence = 0;
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const method = new URL(request.url).pathname.split('/').at(-1)!;
    const form = new URLSearchParams(await request.clone().text().catch(() => ''));
    if (method === 'chat.postMessage') {
      calls.posts += 1;
      const token = request.headers.get('authorization')?.replace(/^Bearer\s+/, '') || form.get('token') || '';
      const threadTs = form.get('thread_ts') ?? undefined;
      const mode = await hooks.onPost?.({ token, text: form.get('text') ?? '', ...(threadTs ? { threadTs } : {}) })
        ?? postModes.shift() ?? 'ok';
      if (mode === 'dropped') throw new Error('socket hang up before Slack took the post');
      if (mode === 'not_in_channel' || mode === 'thread_not_found') return Response.json({ ok: false, error: mode });
      sequence += 1;
      const metadata = form.get('metadata');
      const message: SlackMessage = {
        ts: `17964${String(sequence).padStart(5, '0')}.000200`,
        user: BOT,
        text: form.get('text') ?? '',
        blocks: JSON.parse(form.get('blocks') ?? '[]'),
        ...(threadTs ? { thread_ts: threadTs } : {}),
        ...(metadata ? { metadata: JSON.parse(metadata) } : {}),
        token,
      };
      posts.push(message);
      if (message.thread_ts) threads.set(message.thread_ts, [...threads.get(message.thread_ts) ?? [], message]);
      else topLevel.push(message);
      if (mode === 'accepted_lost') throw new Error('socket hang up after Slack took the post');
      return Response.json({ ok: true, channel: CHANNEL, ts: message.ts });
    }
    if (method === 'conversations.history') {
      calls.history += 1;
      await hooks.onRead?.();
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
  const clientFor = (token: string) => new WebClient(token, { retryConfig: { retries: 0 }, fetch } as never);
  return {
    client: clientFor(BASE_TOKEN), clientFor, calls, reads, postModes, posts, hooks,
    /** A post already in the Channel, as an earlier run of the day left it. */
    seed(message: SlackMessage) {
      topLevel.push(message);
    },
    briefs: () => posts.filter((post) => post.text.includes(BRIEF)),
    notices: () => posts.filter((post) => !post.text.includes(BRIEF) && !post.text.includes('Raise the daily budget')),
    cards: () => posts.filter((post) => post.text.includes('Raise the daily budget')),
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
  usage: SqliteUsageStore;
  slack: ReturnType<typeof fakeSlack>;
  clock: { at: number };
  run: RoutineRun;
  routine: RoutineDefinition;
  attempt: number;
  dispatches: { count: number };
  reads: { count: number };
  prompts: { count: number };
  persistenceErrors: Array<Record<string, unknown>>;
  /**
   * Each live access resolve answers with the next entry; an empty script
   * answers with access as it was. A function runs at the resolve.
   */
  accessScript: Array<AccessAnswer | (() => AccessAnswer)>;
  /** Each memory delivery lease answers with the next entry; an empty script holds. */
  leaseScript: Array<boolean | Error>;
  /** The bot each fresh memory lease was prepared for. */
  leasesFor: string[];
  /** Thread record writes: each post's thread root, and each thread routed to the Agent. */
  records: { contexts: Array<{ rootTs: string; messageTs: string }>; routes: number };
  /** Each wait delivery asked for: between a run's posts, and before a rate-limited retry. */
  sleeps: number[];
  /** The run's live access as it was admitted. */
  access(): RoutineRuntimeAccess;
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

type AccessAnswer = 'ok' | Error | Partial<RoutineRuntimeAccess>;

const SUBMISSION = 'submission_recovery';

function reply(data: Record<string, unknown> = {}): AgentReply {
  return {
    submissionId: SUBMISSION, uid: 'uid_recovery', text: BRIEF,
    data: { [ROUTINE_RESULT_DATA_NAME]: [{ outcome: 'succeeded', message: BRIEF, ...data }] },
    metadata: { chickpea: { schemaVersion: 1, requestedModel: config.model, usage: { input: 120, output: 40, totalTokens: 160 } } },
  };
}

async function harness(t: TestContext, suffix: string, options: {
  destination?: RoutineDestination;
  /** Merged into the access every resolve starts from. */
  access?: Partial<RoutineRuntimeAccess>;
  /** Merged into the prompt the dispatching observer builds. */
  prompt?: Partial<PreparedRoutinePrompt>;
} = {}): Promise<Harness> {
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
  const leasesFor: string[] = [];
  const records: Harness['records'] = { contexts: [], routes: 0 };
  const sleeps: number[] = [];
  const nextLease = async () => {
    const next = leaseScript.shift() ?? true;
    if (next instanceof Error) throw next;
    return next;
  };
  const receipt: DispatchReceipt = { submissionId: SUBMISSION, acceptedAt: new Date(NOW).toISOString(), uid: 'uid_recovery' };
  const baseAccess = (): RoutineRuntimeAccess => ({
    config: { ...config, workspaceId: routine.workspaceId, channelId: routine.channelId },
    accessHash: 'a'.repeat(64), botToken: BASE_TOKEN, botUserId: BOT, client: slack.client,
    actorSlackUserId: MEMBER, channelShared: false,
    ...options.access,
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
      sleep: async (delayMs) => { sleeps.push(delayMs); },
      settingsStore: settings,
      usageRecordingEnabled: true,
      usageStore: usage,
      persistenceTelemetrySink: { info: () => {}, error: (record) => persistenceErrors.push(record) },
      loadCatalog: async () => ({ status: 'bundled' as const, revision: 0 }),
      resolveCredential: async () => null,
      resolveModel: async () => ({ model: config.model }),
      codingWorkspaceConfigured: async () => false,
      resolveAccess: async () => {
        const entry = accessScript.shift() ?? 'ok';
        const next = typeof entry === 'function' ? entry() : entry;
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
          ...options.prompt,
        };
      },
      prepareMemoryLease: async (_run, _routine, current) => {
        leasesFor.push(current.botUserId);
        return nextLease;
      },
      threadRecord: {
        getWorkspaceInstallation: async () => ({ runtimeContract: 'chickpea-v1' }),
        putSlackPublicContext: async (entry: { rootTs: string; messageTs: string }) => {
          records.contexts.push({ rootTs: entry.rootTs, messageTs: entry.messageTs });
        },
        putAgentThreadRoute: async () => { records.routes += 1; },
      } as never,
      handle,
    });
    return {
      outcome,
      control: { reading: Promise.race([reading.promise, outcome.then(() => undefined)]), finish: released.resolve },
    };
  };

  return {
    store, settings, usage, slack, clock, routine, attempt: admission.attempt, dispatches, reads, prompts,
    persistenceErrors, accessScript, leaseScript, leasesFor, records, sleeps, access: baseAccess, observe,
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
// result is withheld, and the one notice names the blocker and its fix. A
// Channel that became shared outside the workspace gets no notice at all:
// even the schedule's name would reach the new outside members.
const revocations: Array<{
  name: string;
  revoke: (h: Harness) => void;
  failureClass: string;
  says?: RegExp;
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
    failureClass: 'access_denied',
  },
  {
    name: 'its Channel gains a pending Slack Connect share',
    revoke: (h) => { h.accessScript.push('ok', { accessHash: 'd'.repeat(64), channelShared: true }); },
    failureClass: 'access_denied',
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
    if (says) {
      assert.equal(h.slack.notices().length, 1, 'one notice');
      assert.match(h.slack.notices()[0]!.text, says);
      assert.match(h.slack.notices()[0]!.text, /I withheld the report scheduled for/);
      assert.deepEqual([run.noticeDeliveryStatus, run.deliveryStatus], ['delivered', 'none']);
    } else {
      assert.equal(h.slack.calls.posts, 0, 'nothing reaches a Channel that grew more visible, not even a notice');
      assert.deepEqual([run.noticeDeliveryStatus, run.deliveryStatus], ['none', 'none']);
    }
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
      assert.equal(h.records.routes, 0, 'the saved thread keeps its owner');
    } else {
      assert.ok(h.slack.calls.history >= 1, 'the Channel was read');
      assert.equal(h.records.routes, 1, 'the post read back owns its thread, as one confirmed at once does');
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
// update that says the task timed out, no promise of a retry, and the next
// run stays on.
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
  assert.match(update!.text, /timed out before it finished\. If this keeps happening, try shortening the task or narrowing what it covers\. The next run, .*, stays on schedule\./);
  assert.doesNotMatch(update!.text, /Nothing is needed from you/);
  assert.doesNotMatch(update!.text, /retry|review|resume/i);
  const routine = await h.store.getRoutine(h.routine.id);
  assert.deepEqual([routine?.state, routine?.consecutiveFailures], ['active', 0]);
  const incidents = await h.store.listUnreportedOperatorIncidents();
  assert.deepEqual(incidents.map(({ kind, failedStage, resultStatus }) => [kind, failedStage, resultStatus]),
    [['delivery_failed_after_recovery', 'execution', 'deadline_exceeded']]);
});

// 8b. Something else ends a run while its observer still reads it. The
// store refuses the observer's settlement, and the model use the observer
// spent is still recorded.
test('a run ended under its observer still records the usage the observer spent', async (t) => {
  const h = await harness(t, 'ended');
  const observer = h.observe({ immediate: false });
  await observer.control.reading;
  await h.store.transitionRun({
    occurrenceId: h.run.id, from: ['running'], to: 'failed', at: h.clock.at,
    failureClass: 'workflow_interrupted', publicError: 'Synthetic.',
  });
  observer.control.finish();
  await assert.rejects(observer.outcome, { code: 'routine_run_transition_invalid' });
  const operation = await h.usage.getOperation(h.run.id);
  assert.equal(operation?.measurements.length, 1, 'the attempt recorded its terminal usage');
  const [measurement] = operation!.measurements;
  assert.deepEqual(
    [measurement!.inputTokens, measurement!.outputTokens, measurement!.totalTokens, measurement!.billingRunId],
    [120, 40, 160, SUBMISSION],
    'with the tokens the model reported, billed to its submission',
  );
  assert.deepEqual(h.persistenceErrors, []);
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

// ---------------------------------------------------------------------------
// Fix round 1: every case below is synthetic, as above.

const CRM_WRITE: StreamEvent = { type: 'tool-input', messageId: 'msg_1', toolCallId: 'call_crm', toolName: 'mcp__crm__update_deal', input: {} };
const outage = () => new RoutineRuntimeError('slack_rate_limited', 'Current Slack channel access could not be verified.');
const ownBot = (h: Harness): Partial<RoutineRuntimeAccess> => ({
  speaker: { kind: 'own_bot', botUserId: APP_BOT }, botUserId: APP_BOT, botToken: APP_TOKEN, client: h.slack.clientFor(APP_TOKEN),
});
const dbOf = (h: Harness) => (h.store as unknown as { db: StateDb }).db;
const recoverySteps = async (h: Harness) => (await h.store.listRecoveryEvents({ occurrenceId: h.run.id }))
  .map(({ stage, reason, outcome }) => `${stage}:${reason}:${outcome}`);
const pastWindow = async (h: Harness) => Math.max(
  h.run.deadlineAt, (await h.current()).flueAgentSettlement!.settledAt + ROUTINE_LIMITS.deliveryRecoveryWindowMs,
) + 1;
const EARLIER_TS = '1796400030.000100';

/** An earlier run of the same report date that posted at the top level, as the store and Slack hold it. */
async function earlierDeliveredRun(h: Harness): Promise<string> {
  // A routine holds one active occurrence at a time: the earlier one is seeded, settled, beside the harness run.
  const { status } = await h.current();
  dbOf(h).run("UPDATE routine_runs SET status = 'succeeded' WHERE id = ?", h.run.id);
  const earlier = await h.store.createOccurrence({
    runId: `${h.run.id}_earlier`, idempotencyKey: `run:${h.run.id}:earlier`, routineId: h.routine.id, routineVersion: 1,
    scheduledFor: NOW, triggerSource: 'run_now', requestedBy: MEMBER, queuedAt: NOW - HOUR,
    deadlineAt: NOW + ROUTINE_LIMITS.occurrenceDeadlineMs,
  });
  const settlement = {
    schemaVersion: 1, outcome: 'completed', settledAt: NOW - HOUR,
    result: {
      status: 'succeeded', message: 'Synthetic earlier brief.', changeKeyHash: null, suppressedAsNoOp: false, toolCallCount: 0,
      usage: {
        requestedModel: config.model, returnedModel: null, inputTokens: null, outputTokens: null,
        cacheReadTokens: null, cacheWriteTokens: null, totalTokens: null, completeness: 'not_reported',
      },
    },
  };
  dbOf(h).run(
    `UPDATE routine_runs SET status = 'succeeded', delivery_status = 'delivered', delivery_channel_id = ?,
       delivery_message_ts = ?, finished_at = ?, flue_agent_settlement_json = ? WHERE id = ?`,
    CHANNEL, EARLIER_TS, NOW - HOUR, JSON.stringify(settlement), earlier.id,
  );
  dbOf(h).run('UPDATE routine_runs SET status = ? WHERE id = ?', status, h.run.id);
  h.slack.seed({
    ts: EARLIER_TS, user: BOT, text: 'Synthetic earlier brief.',
    metadata: { event_type: 'chickpea_scheduled_post', event_payload: { schedule_id: h.routine.id, run_id: earlier.id, report_date: '2026-12-03' } },
  });
  return earlier.id;
}

// 11. Overlapping observers that disagree: the first saved settlement stands.
test('an observer that meets its own error after another saved the finished report adopts that report: one brief, no warning', async (t) => {
  const h = await harness(t, 'disagree');
  const first = h.observe({ immediate: false });
  await first.control.reading;
  h.clock.at += ROUTINE_LIMITS.observationLeaseMs + 1;
  const second = h.observe({ immediate: false, readError: providerFailure });
  await second.control.reading;
  first.control.finish();
  assert.equal(await first.outcome, 'completed');
  second.control.finish();
  assert.equal(await second.outcome, 'completed');
  await assertDeliveredOnce(h);
  assert.equal((await h.current()).flueAgentSettlement?.outcome, 'completed', 'the later local error did not replace it');
  assert.deepEqual(h.persistenceErrors, []);
  assert.deepEqual(await h.store.listUnreportedOperatorIncidents(), []);
});

// 12. A Worker of the previous build overlapping a deploy still gets its conflict.
test("a settlement from the previous build that differs from the saved one gets its conflict; one from this build gets the saved settlement", async (t) => {
  const h = await harness(t, 'settlement_shapes');
  assert.equal(await h.execute(), 'completed');
  const saved = (await h.current()).flueAgentSettlement!;
  const previousBuild = {
    schemaVersion: 1 as const, outcome: 'failed' as const, settledAt: saved.settledAt + 1,
    failureClass: 'tool_failed' as const, publicError: 'The routine could not complete safely.', toolCallCount: 0, usage: null,
  };
  await assert.rejects(async () => h.store.recordAgentSettlement({ occurrenceId: h.run.id, settlement: previousBuild }),
    { message: 'Routine agent settlement conflicts.' });
  const thisBuild = await h.store.recordAgentSettlement({
    occurrenceId: h.run.id, settlement: { ...previousBuild, sideEffects: { confirmedWrites: 0, uncertainWrites: 0, categories: [] } },
  });
  assert.deepEqual(thisBuild.flueAgentSettlement, saved);
  assert.deepEqual((await h.store.recordAgentSettlement({ occurrenceId: h.run.id, settlement: saved })).flueAgentSettlement, saved);
});

// 13. The pause sweep and the run's own notice never both warn.
test("the pause sweep that runs while the run's own notice is posting leaves the pause to it: one warning", async (t) => {
  const h = await harness(t, 'sweep_leased');
  let during: string | undefined;
  let swept: { scanned: number; settled: number } | undefined;
  h.slack.hooks.onPost = async () => {
    if (!swept) {
      during = (await h.current()).noticeDeliveryStatus;
      swept = await drainRoutinePauseNotices({ store: h.store, env: {} }, { resolveAccess: async () => h.access(), now: () => h.clock.at });
    }
    return undefined;
  };
  assert.equal(await h.execute({ events: [CRM_WRITE], readError: providerFailure }), 'completed');
  assert.equal(during, 'leased');
  assert.deepEqual(swept, { scanned: 1, settled: 0 }, 'the sweep left it pending');
  assert.equal(h.slack.notices().length, 1);
  assert.equal((await h.store.getRecoveryDelivery(h.run.id))?.status, 'accepted', "the run's own notice settled it");
  h.clock.at += 2 * ROUTINE_LIMITS.deliveryLeaseMs;
  assert.deepEqual(await drainRoutinePauseNotices({ store: h.store, env: {} }, { resolveAccess: async () => h.access(), now: () => h.clock.at }),
    { scanned: 0, settled: 0 });
  assert.equal(h.slack.calls.posts, 1, 'never a second warning');
});

test('the pause sweep waits while the run may still notice it, settles by a notice that reached Slack, and posts only once none can', async (t) => {
  const h = await harness(t, 'sweep_states');
  const sweep = (target: Harness) => drainRoutinePauseNotices(
    { store: target.store, env: {} }, { resolveAccess: async () => target.access(), now: () => target.clock.at },
  );
  const at = h.clock.at;
  await h.store.transitionRun({
    occurrenceId: h.run.id, from: ['admitting'], to: 'failed', at, failureClass: 'unknown_external_outcome', publicError: 'Synthetic.',
  });
  assert.equal((await h.store.getRecoveryDelivery(h.run.id))?.status, 'pending');
  assert.deepEqual(await sweep(h), { scanned: 1, settled: 0 }, 'its observer has not claimed its notice yet');
  await h.store.claimNoticeDelivery({ occurrenceId: h.run.id, at, leaseUntil: at + ROUTINE_LIMITS.deliveryLeaseMs, kind: 'uncertain_effect' });
  assert.deepEqual(await sweep(h), { scanned: 1, settled: 0 }, 'its notice is posting');
  await h.store.recordNoticeDelivery({ occurrenceId: h.run.id, outcome: 'delivered', at, channelId: CHANNEL, messageTs: '1796400100.000100' });
  assert.deepEqual(await sweep(h), { scanned: 1, settled: 1 });
  const settled = await h.store.getRecoveryDelivery(h.run.id);
  assert.deepEqual([settled?.status, settled?.messageTs], ['accepted', '1796400100.000100']);
  assert.equal(h.slack.calls.posts, 0, 'the sweep posted nothing beside the run\'s own notice');

  const late = await harness(t, 'sweep_late');
  await late.store.transitionRun({
    occurrenceId: late.run.id, from: ['admitting'], to: 'failed', at, failureClass: 'unknown_external_outcome', publicError: 'Synthetic.',
  });
  late.clock.at = at + ROUTINE_LIMITS.deliveryLeaseMs - 1;
  assert.deepEqual(await sweep(late), { scanned: 1, settled: 0 });
  assert.equal(late.slack.calls.posts, 0);
  late.clock.at = at + ROUTINE_LIMITS.deliveryLeaseMs;
  assert.deepEqual(await sweep(late), { scanned: 1, settled: 1 }, 'its observer never claimed its notice');
  assert.equal(late.slack.notices().length, 1);
  assert.match(late.slack.notices()[0]!.text, /paused scheduled work because a result may have been delivered/);
});

// 14. A read-only tool that failed never makes an outcome uncertain.
test('failed read-only tools and a provider error fail the run as a task failure, never an uncertain change, and keep the schedule on', async (t) => {
  const h = await harness(t, 'read_only_failed');
  const reads = ['read', 'inspect_routines', 'browser_snapshot'].flatMap((toolName, index) => [
    { type: 'tool-input', messageId: 'msg_1', toolCallId: `call_read_${index}`, toolName, input: {} },
    ...(index === 0 ? [{ type: 'tool-output-error', toolCallId: `call_read_${index}`, errorText: 'not found' }] : []),
  ]);
  assert.equal(await h.execute({ events: reads, readError: providerFailure }), 'completed');
  const run = await h.current();
  assert.deepEqual([run.status, run.failureClass], ['failed', 'tool_failed']);
  assert.deepEqual(run.sideEffects, { confirmedWrites: 0, uncertainWrites: 0, categories: [] });
  const routine = await h.store.getRoutine(h.routine.id);
  assert.deepEqual([routine?.state, routine?.consecutiveFailures], ['active', 1]);
  assert.doesNotMatch(h.slack.notices()[0]!.text, /could not confirm/);
});

// 15. The post speaks as live access, and respeaks only as checked access.
test('a saved result posts as the live access checked just before it, with the memory lease checked for that bot', async (t) => {
  const h = await harness(t, 'fresh_access');
  h.accessScript.push('ok', { botToken: 'xoxb-recovery-rotated', client: h.slack.clientFor('xoxb-recovery-rotated'), botUserId: 'U0RECOVERYROTATED' });
  assert.equal(await h.execute(), 'completed');
  await assertDeliveredOnce(h);
  assert.equal(h.slack.briefs()[0]!.token, 'xoxb-recovery-rotated', 'not the token the run began with');
  assert.deepEqual(h.leasesFor, ['U0RECOVERYROTATED'], 'the lease was checked for the bot that speaks now');
});

for (const [name, widened, admitted] of [
  ['shared outside the workspace', { accessHash: 'c'.repeat(64), channelShared: true }, {}],
  ['public', { accessHash: 'e'.repeat(64), channelPrivate: false }, { channelPrivate: true }],
] as Array<[string, Partial<RoutineRuntimeAccess>, Partial<RoutineRuntimeAccess>]>) {
  test(`a result whose own bot left mid-post respeaks only as checked access: nothing posts once its Channel became ${name}`, async (t) => {
    const h = await harness(t, `respeak_${name.split(' ')[0]}`, { access: admitted });
    h.slack.hooks.onPost = async ({ token }) => token === APP_TOKEN ? 'not_in_channel' : undefined;
    h.accessScript.push('ok', ownBot(h), widened);
    assert.equal(await h.execute(), 'completed');
    const run = await h.current();
    assert.deepEqual([run.status, run.failureClass, run.deliveryStatus], ['failed', 'access_denied', 'none']);
    assert.equal(h.slack.calls.posts, 1, "the departed bot's refusal only: no respoken post, and no notice in the wider Channel");
    assert.equal(h.slack.posts.length, 0);
    assert.notEqual((await h.store.getRoutine(h.routine.id))?.state, 'active');
  });

  test(`a reattached observer posts no notice when its Channel became ${name}`, async (t) => {
    const h = await harness(t, `reattach_widened_${name.split(' ')[0]}`, { access: admitted });
    assert.equal(await h.execute({ readError: () => new DOMException('The read was interrupted.', 'AbortError') }), 'resumable');
    h.clock.at += ROUTINE_LIMITS.observationLeaseMs + 1;
    h.accessScript.push(widened, widened);
    assert.equal(await h.execute(), 'completed');
    const run = await h.current();
    assert.deepEqual([run.status, run.failureClass], ['failed', 'access_denied']);
    assert.equal(h.slack.calls.posts, 0, 'nothing leaks into the wider Channel on reattach');
    assert.equal(h.slack.posts.length, 0);
  });
}

test('a stalled observer posts no second warning once the pause sweep already posted the recovery notice', async (t) => {
  const h = await harness(t, 'stalled_after_sweep');
  const at = h.clock.at;
  await h.store.transitionRun({
    occurrenceId: h.run.id, from: ['admitting'], to: 'failed', at, failureClass: 'unknown_external_outcome', publicError: 'Synthetic.',
  });
  h.clock.at = at + ROUTINE_LIMITS.deliveryLeaseMs + 1;
  assert.deepEqual(
    await drainRoutinePauseNotices({ store: h.store, env: {} }, { resolveAccess: async () => h.access(), now: () => h.clock.at }),
    { scanned: 1, settled: 1 },
  );
  assert.equal(h.slack.notices().length, 1);
  const { deliverOneNotice } = await import('../src/routines/recovery.ts');
  const threadRecord = {
    getWorkspaceInstallation: async () => undefined,
    putSlackPublicContext: async () => undefined,
    putAgentThreadRoute: async () => undefined,
  } as never;
  await deliverOneNotice({ store: h.store, runId: h.run.id, access: h.access(), threadRecord, now: () => h.clock.at }, 'Synthetic.');
  assert.equal(h.slack.notices().length, 1, 'no second warning after the sweep already posted');
});

test('a result whose own bot left mid-post does not respeak once the memory lease stops holding, and its notice speaks as live access', async (t) => {
  const h = await harness(t, 'respeak_lease');
  h.slack.hooks.onPost = async ({ token }) => token === APP_TOKEN ? 'not_in_channel' : undefined;
  h.accessScript.push('ok', ownBot(h));
  h.leaseScript.push(true, false);
  assert.equal(await h.execute(), 'completed');
  const run = await h.current();
  assert.deepEqual([run.status, run.failureClass, run.deliveryStatus], ['failed', 'access_denied', 'none']);
  assert.equal(h.slack.briefs().length, 0);
  assert.equal(h.slack.notices().length, 1);
  assert.equal(h.slack.notices()[0]!.token, BASE_TOKEN);
});

// 16. A quarantined memory never delivers, whoever observes the run.
test('a run dispatched with its memory quarantined is withheld by an observer that reattaches, though a fresh lease would hold', async (t) => {
  const h = await harness(t, 'quarantine_reattach', { prompt: { memoryEpoch: Number.MAX_SAFE_INTEGER } });
  assert.equal(await h.execute({ readError: () => new DOMException('The read was interrupted.', 'AbortError') }), 'resumable');
  h.clock.at += ROUTINE_LIMITS.observationLeaseMs + 1;
  assert.equal(await h.execute(), 'completed');
  const run = await h.current();
  assert.deepEqual([run.status, run.failureClass], ['failed', 'access_denied']);
  assert.equal(h.slack.briefs().length, 0);
  assert.deepEqual([h.dispatches.count, h.prompts.count], [1, 1]);
  assert.deepEqual(h.leasesFor, [], 'no fresh lease is asked');
});

test('a run whose memory is quarantined as it is prepared is never dispatched', async (t) => {
  const h = await harness(t, 'quarantine_dispatch', { prompt: { memoryEpoch: Number.MAX_SAFE_INTEGER, quarantined: true } });
  assert.equal(await h.execute(), 'completed');
  const run = await h.current();
  assert.deepEqual([run.status, run.failureClass], ['failed', 'access_denied']);
  assert.deepEqual([h.dispatches.count, h.reads.count, h.slack.briefs().length], [0, 0, 0]);
});

// 17. A connection narrowed while the run works withholds its result.
function teamConnection(id: string, policy: Record<string, unknown>): EffectiveConnectionAccount {
  return {
    account: {
      id, workspaceId: WORKSPACE, revision: 1, ownerKind: 'team', createdByMembershipId: 'mem_admin', providerId: 'crm',
      label: 'Sample CRM', secretRefId: `secret_${id}`, lifecycle: 'ready', createdAt: 1, updatedAt: 1, policy,
    },
    binding: { agentId: 'agent_recovery', connectionAccountId: id, providerId: 'crm', allowedCapabilities: [], enabled: true, createdAt: 1, updatedAt: 1 },
    policy,
    scope: 'team',
  } as unknown as EffectiveConnectionAccount;
}
const apiConnection = (methods: string[], hosts = ['api.example.com'], pathPrefixes: string[] = ['/v1']) => teamConnection('crm_api', {
  kind: 'api', allowedHosts: hosts, pathPrefixes, headerName: 'authorization', headerValuePrefix: 'Bearer ',
  allowedMethods: methods, authMode: 'credential',
});
const mcpConnection = (tools: string[], extra: Record<string, unknown> = {}) => teamConnection('crm_mcp', {
  kind: 'mcp', url: 'https://mcp.example.com/mcp', transport: 'streamable-http', authMode: 'none', headerNames: [],
  discoveredTools: tools.map((name) => ({ name })), allowedTools: tools, ...extra,
});
const managedConnection = (capabilities: string[], handles?: string[]) => teamConnection('crm_managed', {
  kind: 'managed', adapterId: 'composio', toolkit: 'hubspot', principalRef: 'principal', accountRef: 'account',
  allowedCapabilities: capabilities,
  ...(handles ? { resourceConstraints: { pipeline: handles.map((handle) => ({ handle, providerRef: `ref_${handle}`, label: handle })) } } : {}),
});

test('a connection narrowed while the run works withholds its result; one widened still delivers', async (t) => {
  const narrowed = await harness(t, 'connection_narrowed', { access: { effectiveConnections: [apiConnection(['GET', 'POST'])] } });
  narrowed.accessScript.push('ok', { effectiveConnections: [apiConnection(['GET'])] });
  assert.equal(await narrowed.execute(), 'completed');
  const run = await narrowed.current();
  assert.equal(parseRoutineExecutionInitialData(run.flueAgentEnvelope!.initialData).runtimePlan.apiConnections.length, 1, 'the plan mounted it');
  assert.deepEqual([run.status, run.failureClass], ['failed', 'access_denied']);
  assert.equal(narrowed.slack.briefs().length, 0);

  const widened = await harness(t, 'connection_widened', { access: { effectiveConnections: [apiConnection(['GET'])] } });
  widened.accessScript.push('ok', { effectiveConnections: [apiConnection(['GET', 'POST'], ['api.example.com', 'files.example.com'])] });
  assert.equal(await widened.execute(), 'completed');
  await assertDeliveredOnce(widened);
});

test("a frozen plan's connections stay permitted only while live grants are at least as wide", () => {
  const permitted = (frozen: EffectiveConnectionAccount[], live: EffectiveConnectionAccount[]) =>
    frozenConnectionsPermitted(compileEffectiveConnections(frozen), live);
  const constrained = (values: string[]) => ({
    toolPolicies: { update_deal: { effect: 'write', argumentConstraints: { pipeline: values } } },
  });
  // MCP tools, argument values and OAuth scope.
  assert.equal(permitted([mcpConnection(['get_deal', 'update_deal'])], [mcpConnection(['get_deal', 'update_deal', 'list_deals'])]), true);
  assert.equal(permitted([mcpConnection(['get_deal', 'update_deal'])], [mcpConnection(['get_deal'])]), false, 'a tool removed');
  assert.equal(permitted([mcpConnection(['get_deal', 'update_deal'])], [mcpConnection(['get_deal', 'update_deal'], constrained(['sales']))]), false, 'a limit added');
  assert.equal(permitted([mcpConnection(['update_deal'], constrained(['sales', 'renewals']))], [mcpConnection(['update_deal'], constrained(['sales']))]), false, 'a limit lost a value');
  assert.equal(permitted([mcpConnection(['update_deal'], constrained(['sales']))], [mcpConnection(['update_deal'], constrained(['sales', 'renewals']))]), true);
  assert.equal(permitted([mcpConnection(['get_deal'], { authMode: 'oauth', oauthScope: 'deals.read deals.write' })],
    [mcpConnection(['get_deal'], { authMode: 'oauth', oauthScope: 'deals.read' })]), false, 'an OAuth scope removed');
  assert.equal(permitted([mcpConnection(['get_deal'], { authMode: 'oauth' })],
    [mcpConnection(['get_deal'], { authMode: 'oauth', oauthScope: 'deals.read' })]), false, 'an OAuth scope narrowed from unset');
  // API path prefixes: empty means whole host.
  assert.equal(permitted([apiConnection(['GET'], ['api.example.com'], [])],
    [apiConnection(['GET'], ['api.example.com'], ['/v1/read'])]), false, 'whole host narrowed to a prefix');
  assert.equal(permitted([apiConnection(['GET'], ['api.example.com'], ['/v1'])],
    [apiConnection(['GET'], ['api.example.com'], ['/v1/read'])]), false, 'prefix narrowed');
  assert.equal(permitted([apiConnection(['GET'], ['api.example.com'], ['/v1/read'])],
    [apiConnection(['GET'], ['api.example.com'], [])]), true, 'prefix widened to whole host');
  // Managed capabilities and resources.
  assert.equal(permitted([managedConnection(['hubspot.read_deals', 'hubspot.update_deal'])], [managedConnection(['hubspot.read_deals'])]), false);
  assert.equal(permitted([managedConnection(['hubspot.read_deals'])], [managedConnection([])]), false, 'every capability removed');
  assert.equal(permitted([managedConnection(['hubspot.read_deals'])], [managedConnection(['hubspot.read_deals'], ['p1'])]), false, 'a resource limit added');
  assert.equal(permitted([managedConnection(['hubspot.read_deals'], ['p1', 'p2'])], [managedConnection(['hubspot.read_deals'], ['p1'])]), false);
  assert.equal(permitted([managedConnection(['hubspot.read_deals'], ['p1'])], [managedConnection(['hubspot.read_deals', 'hubspot.update_deal'])]), true);
  // API methods, and a connection gone.
  assert.equal(permitted([apiConnection(['GET', 'POST'])], [apiConnection(['GET'])]), false);
  assert.equal(permitted([apiConnection(['GET'])], []), false);
  assert.equal(permitted([], []), true);
});

// 18. A post read back under today's earlier post keeps that thread.
for (const check of ['authorized', 'revoked'] as const) {
  test(`a post read back under today's earlier post is recorded in that thread, and its buttons follow only when live access is ${check}`, async (t) => {
    const h = await harness(t, `readback_day_${check}`);
    await earlierDeliveredRun(h);
    h.slack.postModes.push('accepted_lost');
    const asking = () => ({ ...reply(), data: { ...reply().data, [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [{
      kind: 'question', question: { question: 'Raise the daily budget to $120?', options: [{ label: 'Raise to $120' }, { label: 'Keep $100' }] },
    }] } });
    assert.equal(await h.execute({ reply: asking }), 'resumable');
    assert.equal(h.slack.briefs()[0]!.thread_ts, EARLIER_TS, 'it replied under the earlier post');

    h.clock.at += SETTLED;
    h.accessScript.push('ok', check === 'authorized' ? 'ok' : { accessHash: 'c'.repeat(64), channelShared: true });
    assert.equal(await h.execute(), 'completed');
    const run = await h.current();
    assert.deepEqual([run.status, run.deliveryStatus, run.deliveryMessageTs], ['succeeded', 'delivered', h.slack.briefs()[0]!.ts]);
    assert.deepEqual(h.records.contexts, [{ rootTs: EARLIER_TS, messageTs: h.slack.briefs()[0]!.ts }]);
    if (check === 'authorized') {
      assert.equal(h.slack.cards().length, 1, 'its question posts under it');
      assert.equal(h.slack.cards()[0]!.thread_ts, EARLIER_TS);
    } else {
      assert.equal(h.slack.cards().length, 0, 'no button posts as access that no longer holds');
      assert.equal(h.records.routes, 0);
    }
  });
}

test("a private schedule's post read back in its DM thread is found there", async (t) => {
  const h = await harness(t, 'readback_dm');
  const thread = '1796400000.000300';
  const own = { ts: '1796400100.000200', user: BOT, metadata: { event_type: 'chickpea_scheduled_post', event_payload: {
    schedule_id: h.routine.id, run_id: h.run.id, report_date: '2026-12-03',
  } } };
  const asked: string[] = [];
  const client = {
    conversations: {
      replies: async (args: { ts: string }) => { asked.push(args.ts); return { ok: true, messages: [own], has_more: false }; },
      history: async () => { throw new Error('a DM thread post is never looked for at the top level'); },
    },
  } as unknown as WebClient;
  const run = { ...await h.current(), deliveryLeaseUntil: NOW + ROUTINE_LIMITS.deliveryLeaseMs, deliveryThreadTs: null };
  const routine = {
    ...h.routine, destination: { kind: 'direct_thread' as const, conversationId: 'D_RECOVERY', threadTs: thread, ownerMembershipId: 'mem_owner' },
  };
  const found = await readBackOwnPost({ store: h.store, run, routine, access: h.access(), now: () => NOW + 10 * 60_000 }, client);
  assert.deepEqual(found, { messageTs: own.ts }, "a saved thread is the schedule's own destination, not today's post");
  assert.deepEqual(asked, [thread]);
});

// 19. A claim that could lapse mid-post gives itself back.
test('a post whose claim would lapse mid-call gives the claim back, posts nothing, and posts once on a later heartbeat', async (t) => {
  const h = await harness(t, 'lease_lapsed');
  h.slack.hooks.onPost = async ({ token }) => {
    if (token !== APP_TOKEN) return undefined;
    h.clock.at += ROUTINE_LIMITS.deliveryLeaseMs - 5_000;
    return 'not_in_channel';
  };
  h.accessScript.push('ok', ownBot(h));
  assert.equal(await h.execute(), 'resumable');
  const run = await h.current();
  assert.deepEqual([run.status, run.deliveryStatus], ['running', 'none'], 'the claim was given back unposted');
  assert.equal(h.slack.posts.length, 0);
  assert.deepEqual(await recoverySteps(h), ['delivery:lease_lapsed:deferred']);
  h.clock.at += 1_000;
  assert.equal(await h.execute(), 'completed');
  await assertDeliveredOnce(h);
});

// 20. An outage that outlasts the window is Chickpea's miss, not the task's.
for (const where of ['heartbeat', 'pre-delivery check'] as const) {
  test(`an access outage at the ${where} that outlasts the recovery window keeps the schedule on and says the report was finished`, async (t) => {
    const h = await harness(t, `outage_${where.split(' ')[0]}`);
    h.accessScript.push('ok', outage());
    assert.equal(await h.execute(), 'resumable');
    h.clock.at = await pastWindow(h);
    h.accessScript.push(...(where === 'heartbeat' ? [outage()] : ['ok' as const, outage()]));
    assert.equal(await h.execute(), 'completed');
    const run = await h.current();
    assert.deepEqual([run.status, run.failureClass], ['failed', 'slack_rate_limited']);
    assert.match(run.publicError ?? '', /could not verify access to post this run before its recovery window ended/);
    const routine = await h.store.getRoutine(h.routine.id);
    assert.deepEqual([routine?.state, routine?.consecutiveFailures], ['active', 0], 'not a task failure toward a pause');
    // A fresh destination check can authorize a notice even if the run's access check failed.
    assert.equal(h.slack.notices().length, 1);
    assert.match(h.slack.notices()[0]!.text, /I finished the report scheduled for .*, but couldn't deliver it in time\. Nothing is needed from you\./);
    const incidents = await h.store.listUnreportedOperatorIncidents();
    assert.deepEqual(incidents.map(({ kind, failedStage, resultStatus, nextRecoveryStep }) => [kind, failedStage, resultStatus, nextRecoveryStep]),
      [['delivery_failed_after_recovery', 'authorization', 'slack_rate_limited', 'next_run_scheduled']]);
  });
}

test('a notice says what happened in its own terms: a retried unconfirmed post, and why a schedule is paused', async (t) => {
  const h = await harness(t, 'notice_copy');
  assert.equal(await h.execute(), 'completed');
  const run = await h.current();
  const unconfirmed = { ...run, status: 'failed' as const, failureClass: 'delivery_unknown' as const };
  assert.match(routineNoticeCopy({ ...unconfirmed, deliveryAttempts: 1 }, h.routine, 'x').text, /so I did not post it again\./);
  const retried = routineNoticeCopy({ ...unconfirmed, deliveryAttempts: 2 }, h.routine, 'x').text;
  assert.match(retried, /I stopped retrying so you do not get a duplicate\./);
  assert.doesNotMatch(retried, /did not post it again/);
  const failed = { ...run, status: 'failed' as const, failureClass: 'tool_failed' as const, flueAgentSettlement: null };
  const paused = (pausedReason: string | null) =>
    routineNoticeCopy(failed, { ...h.routine, state: 'paused', pausedReason }, 'The routine could not complete safely.').text;
  assert.match(paused('consecutive_failures'), /After three failed runs in a row, I paused the schedule\./);
  assert.match(paused('unknown_external_outcome'), /a change it made could not be confirmed/);
  assert.match(paused('credential_unavailable'), /until its access is restored/);
  assert.match(paused('member_pause'), /This schedule is paused\./);
  assert.doesNotMatch(paused('member_pause'), /three failed runs/);
});

// 21. The heartbeat's backstop: customer blockers open no incident, and old-store settlements keep their writes.
test("the heartbeat backstop opens no operator incident for a customer's blocker, logs one it opens, and reads an older store's settlement", async (t) => {
  const settleAfterInterruption = async (suffix: string, settlement: Record<string, unknown>) => {
    const h = await harness(t, suffix);
    assert.equal(await h.execute({ readError: () => new DOMException('The read was interrupted.', 'AbortError') }), 'resumable');
    await h.store.recordAgentSettlement({ occurrenceId: h.run.id, settlement: settlement as never });
    // As a store of the previous build saved it: the summary only in the settlement.
    dbOf(h).run('UPDATE routine_runs SET side_effects_json = NULL WHERE id = ?', h.run.id);
    assert.equal(await h.store.settleExpiredRuns(h.run.deadlineAt + 2 * HOUR), 1);
    return h;
  };
  const template = await harness(t, 'backstop_template');
  assert.equal(await template.execute(), 'completed');
  const completed = (await template.current()).flueAgentSettlement!;
  const logged: unknown[] = [];
  t.mock.method(console, 'error', (record: unknown) => {
    if ((record as { event?: string } | null)?.event === 'routine.operator_incident') logged.push(record);
  });
  const failedSettlement = (failureClass: string) => ({
    schemaVersion: 1, outcome: 'failed', settledAt: NOW + 2_000, failureClass, publicError: 'Synthetic.', toolCallCount: 0, usage: null,
    sideEffects: { confirmedWrites: 0, uncertainWrites: 0, categories: [] },
  });

  const blocked = await settleAfterInterruption('backstop_blocker', failedSettlement('credential_unavailable'));
  assert.equal((await blocked.current()).failureClass, 'credential_unavailable');
  assert.deepEqual(await blocked.store.listUnreportedOperatorIncidents(), []);
  assert.deepEqual(logged, []);

  const task = await settleAfterInterruption('backstop_task', failedSettlement('tool_failed'));
  assert.deepEqual((await task.store.listUnreportedOperatorIncidents()).map(i => [i.kind, i.incidentKey]),
    [['delivery_failed_after_recovery', 'occ:' + task.run.id]]);
  logged.length = 0;

  const uncertain = await settleAfterInterruption('backstop_uncertain', {
    ...completed, sideEffects: { confirmedWrites: 0, uncertainWrites: 1, categories: ['mcp'], uncertainCategories: ['mcp'] },
  });
  assert.equal((await uncertain.current()).failureClass, 'delivery_unknown');
  assert.equal((await uncertain.store.getRoutine(uncertain.routine.id))?.state, 'paused', 'its uncertain write still pauses');
  const [incident] = await uncertain.store.listUnreportedOperatorIncidents();
  assert.deepEqual([incident?.kind, incident?.uncertainWrites], ['uncertain_external_effect', 1]);
  assert.deepEqual(logged.map((record) => (record as { event?: string }).event), ['routine.operator_incident']);
});

// 22. Bounds, races and the store proxy.
test('operator incidents and recovery events refuse a time no date can print', async (t) => {
  const h = await harness(t, 'time_bounds');
  const base = {
    kind: 'delivery_failed_after_recovery' as const, routineId: h.routine.id, occurrenceId: h.run.id,
    failedStage: 'readback', resultStatus: 'delivery_unknown', deliveryStatus: 'unknown',
    confirmedWrites: 0, uncertainWrites: 0, effectCategories: [], scheduleState: 'active', nextRecoveryStep: 'next_run_scheduled',
  };
  await assert.rejects(async () => h.store.recordOperatorIncident({ ...base, at: 8_640_000_000_000_001 }));
  await assert.rejects(async () => h.store.recordRecoveryEvent({
    occurrenceId: h.run.id, routineId: h.routine.id, stage: 'delivery', reason: 'completed', outcome: 'recovered', at: 8_640_000_000_000_001,
  }));
  assert.equal((await h.store.recordOperatorIncident({ ...base, at: NOW })).incidentKey, `occ:${h.run.id}`);
});

test("a delivery claim lost to an overlapping attempt of the same run is a race, not a post whose outcome went unknown", async (t) => {
  const h = await harness(t, 'claim_race');
  const run = await h.current();
  const input = (deliveryStatus: RoutineRun['deliveryStatus']) => ({
    store: { claimDelivery: async () => 'superseded', getRun: async () => ({ ...run, deliveryStatus }) } as never,
    run, routine: h.routine, access: h.access(), changeKeyHash: null, approvedOutput: BRIEF,
  });
  for (const status of ['leased', 'delivered'] as const) {
    await assert.rejects(claimRoutinePost(input(status), h.slack.client), RoutineDeliverySupersededError);
  }
  await assert.rejects(claimRoutinePost(input('unknown'), h.slack.client), (error: unknown) =>
    error instanceof RoutineRuntimeError && error.failureClass === 'delivery_unknown');
});

test("an earlier run of the day whose post is proven absent while it still runs gets its delivery back, not a failure", async (t) => {
  const h = await harness(t, 'earlier_running');
  const run = await h.current();
  const writes: string[] = [];
  const earlier = (status: RoutineRun['status']) => ({
    claimDelivery: async () => 'claimed',
    releaseDelivery: async () => run,
    listReportDateDeliveries: async () => [{
      runId: 'rrun_earlier', triggerSource: 'run_now', scheduledFor: run.scheduledFor, deliveryStatus: 'unknown',
      deliveryMessageTs: null, deliveryLeaseUntil: NOW - 10 * 60_000 + ROUTINE_LIMITS.deliveryLeaseMs, changeKeyHash: null,
    }],
    getRun: async (id: string) => id === 'rrun_earlier' ? { ...run, id, status } : run,
    resetUnpostedDelivery: async ({ occurrenceId }: { occurrenceId: string }) => { writes.push(`reset:${occurrenceId}`); return run; },
    reconcileDelivery: async ({ occurrenceId, outcome }: { occurrenceId: string; outcome: string }) => {
      writes.push(`${outcome}:${occurrenceId}`);
      return run;
    },
  }) as never;
  // Slack's history shows no post from the earlier attempt.
  const client = { conversations: { history: async () => ({ ok: true, messages: [], has_more: false }) } } as unknown as WebClient;
  const claim = (status: RoutineRun['status']) => claimRoutinePost({
    store: earlier(status), run, routine: h.routine, access: h.access(), changeKeyHash: null, approvedOutput: BRIEF, now: () => NOW,
  }, client);
  assert.deepEqual((await claim('running'))?.dayThreads, [], 'it posts at the top level');
  assert.deepEqual(writes, ['reset:rrun_earlier'], 'the earlier run may still post within its own window');
  writes.length = 0;
  await claim('failed');
  assert.deepEqual(writes, ['failed:rrun_earlier'], 'a settled one is marked unposted, as before');
});

test('a reattaching observer renews its lease as it starts reading, not one renewal period later', async (t) => {
  const h = await harness(t, 'renew_at_read');
  assert.equal(await h.execute({ readError: () => new DOMException('The read was interrupted.', 'AbortError') }), 'resumable');
  h.clock.at += ROUTINE_LIMITS.observationLeaseMs + 1;
  const claimedAt = h.clock.at;
  // Preparing the reattached run takes a minute.
  h.accessScript.push(() => { h.clock.at += 60_000; return 'ok'; });
  const observer = h.observe({ immediate: false });
  await observer.control.reading;
  const expected = claimedAt + 60_000 + ROUTINE_LIMITS.observationLeaseMs;
  let lease = (await h.current()).observationLeaseUntil;
  for (let tries = 0; tries < 20 && lease !== expected; tries += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    lease = (await h.current()).observationLeaseUntil;
  }
  assert.equal(lease, expected);
  observer.control.finish();
  assert.equal(await observer.outcome, 'completed');
});

test('a routine store that drops a recovery call replays it when it is safe to repeat and reports a disconnect otherwise', async () => {
  const dropped = () => Object.assign(new Error('Network connection lost.'), { retryable: true });
  const sent: string[] = [];
  const store = new CfRoutineStore(new FreshTagStateStubs(() => ({
    routinesRecovery: (request: { kind: string }) => {
      sent.push(request.kind);
      if (request.kind === 'claim_running_observation' && sent.length > 1) {
        return Promise.resolve({ ok: true, value: { kind: 'observation', outcome: 'held' } });
      }
      return Promise.reject(dropped());
    },
  }) as unknown as TagStateRpc));
  assert.equal(await store.claimRunningObservation({ occurrenceId: 'rrun_proxy', owner: 'observer_proxy', at: NOW, leaseUntil: NOW + 1_000 }), 'held');
  assert.deepEqual(sent, ['claim_running_observation', 'claim_running_observation'], 'replayed once on a fresh stub');
  sent.length = 0;
  await assert.rejects(store.recordNoticeDelivery({ occurrenceId: 'rrun_proxy', outcome: 'unknown', at: NOW }), (error: unknown) => isStateStoreDisconnect(error));
  assert.deepEqual(sent, ['record_notice_delivery'], 'a notice receipt is never sent twice');
});

test('a routine store on the previous build answers each recovery method as that build behaved', async () => {
  const older = new CfRoutineStore({} as unknown as TagStateRpc);
  const at = NOW;
  assert.equal(await older.claimRunningObservation({ occurrenceId: 'rrun_old', owner: 'observer_old', at, leaseUntil: at + 1_000 }), 'claimed');
  assert.equal(await older.renewRunningObservation({ occurrenceId: 'rrun_old', owner: 'observer_old', at, leaseUntil: at + 1_000 }), 'claimed');
  assert.equal(await older.releaseRunningObservation({ occurrenceId: 'rrun_old', owner: 'observer_old' }), undefined);
  assert.equal(await older.claimNoticeDelivery({ occurrenceId: 'rrun_old', at, leaseUntil: at + 1_000, kind: 'missed' }), 'superseded',
    'no notice is posted against an older store');
  assert.deepEqual(await older.listUnreportedOperatorIncidents(), []);
  assert.deepEqual(await older.listRecoveryEvents({ occurrenceId: 'rrun_old' }), []);
  assert.equal(await older.settleExpiredRuns(at), 0, 'it settles expired runs in its own maintenance');
  await assert.rejects(older.resetUnpostedDelivery({ occurrenceId: 'rrun_old', at }), /could not answer reset_unposted_delivery/);
  await assert.rejects(older.recordRecoveryEvent({
    occurrenceId: 'rrun_old', routineId: 'routine_old', stage: 'delivery', reason: 'completed', outcome: 'recovered', at,
  }), /could not answer record_recovery_event/);

  const current = new CfRoutineStore({
    routinesRecovery: async (request: { kind: string }) => ({ ok: true, value: request.kind === 'record_operator_incident'
      ? { kind: 'operator_incident', incident: null }
      : { kind: 'recovery_event', event: { id: 'revt_1' } } }),
  } as unknown as TagStateRpc);
  assert.deepEqual(await current.recordRecoveryEvent({
    occurrenceId: 'rrun_new', routineId: 'routine_new', stage: 'delivery', reason: 'completed', outcome: 'recovered', at,
  }), { event: { id: 'revt_1' } });
  await assert.rejects(current.recordOperatorIncident({
    kind: 'delivery_failed_after_recovery', routineId: 'routine_new', occurrenceId: 'rrun_new', failedStage: 'delivery',
    resultStatus: 'delivery_unknown', deliveryStatus: 'unknown', confirmedWrites: 0, uncertainWrites: 0, effectCategories: [],
    scheduleState: 'active', nextRecoveryStep: 'next_run_scheduled', at,
  }), /Unexpected routine state response/);
});

// Several posts from one run: each finding is its own post, and a post whose
// outcome went unknown is settled before the rest go, so none posts twice.
const FINDINGS = [BRIEF, `${BRIEF} Finding two.`, `${BRIEF} Finding three.`];
const findingsReply = () => reply({ moreMessages: FINDINGS.slice(1) });

test('a run with three findings posts three top-level messages, each starting a thread routed to its Agent', async (t) => {
  const h = await harness(t, 'three_posts');
  assert.equal(await h.execute({ reply: findingsReply }), 'completed');
  const briefs = h.slack.briefs();
  assert.deepEqual(briefs.map(({ text }) => text.split('\n')[0]), FINDINGS, 'each finding is its own post, in order');
  assert.deepEqual(briefs.map(({ thread_ts }) => thread_ts), [undefined, undefined, undefined]);
  assert.deepEqual(briefs.map(({ metadata }) => metadata?.event_payload?.post), [undefined, '1', '2'],
    'the first post carries the metadata a single post always had');
  assert.equal(h.records.routes, 3, 'a reply under any of them reaches the Agent');
  assert.deepEqual(h.records.contexts.map(({ rootTs, messageTs }) => rootTs === messageTs), [true, true, true]);
  const run = await h.current();
  assert.deepEqual([run.status, run.deliveryStatus, run.deliveryMessageTs], ['succeeded', 'delivered', briefs[0]!.ts]);
  assert.deepEqual(run.deliveryPosts?.posted, briefs.map(({ ts }) => ts));
  assert.deepEqual(h.sleeps, [ROUTINE_LIMITS.postSpacingMs, ROUTINE_LIMITS.postSpacingMs], 'posts are paced');
  assert.equal(h.slack.notices().length, 0);
});

test('a one-message result keeps no record of several posts and waits for nothing', async (t) => {
  const h = await harness(t, 'one_post');
  assert.equal(await h.execute(), 'completed');
  await assertDeliveredOnce(h);
  const run = await h.current();
  assert.equal(run.deliveryPosts, undefined);
  assert.equal(h.slack.briefs()[0]!.metadata?.event_payload?.post, undefined);
  assert.deepEqual(h.sleeps, []);
});

test('a later post whose acknowledgement was lost is read back, and only the posts after it go', async (t) => {
  const h = await harness(t, 'lost_second');
  h.slack.postModes.push('ok', 'accepted_lost');
  assert.equal(await h.execute({ reply: findingsReply }), 'resumable');
  let run = await h.current();
  assert.deepEqual([run.deliveryStatus, run.deliveryPosts?.posted.length], ['unknown', 1]);
  assert.equal(run.deliveryMessageTs, h.slack.briefs()[0]!.ts, 'the first post shows while the rest settle');
  h.clock.at += SETTLED + 30_000;
  assert.equal(await h.execute({ reply: findingsReply }), 'completed');
  run = await h.current();
  assert.deepEqual(h.slack.briefs().map(({ text }) => text.split('\n')[0]), FINDINGS, 'no finding posted twice');
  assert.deepEqual([run.status, run.deliveryStatus], ['succeeded', 'delivered']);
  assert.deepEqual(run.deliveryPosts?.posted, h.slack.briefs().map(({ ts }) => ts));
  assert.equal(h.records.routes, 3);
  assert.deepEqual(await recoverySteps(h), ['delivery:ack_lost:deferred', 'readback:ack_lost:reconciled', 'delivery:completed:recovered']);
});

test('a later post that may still land is not called absent before its claim ends; then only it posts again', async (t) => {
  const h = await harness(t, 'late_second');
  h.slack.postModes.push('ok', 'dropped');
  assert.equal(await h.execute({ reply: findingsReply }), 'resumable');
  const claimedAt = (await h.current()).deliveryLeaseUntil! - ROUTINE_LIMITS.deliveryLeaseMs;
  h.clock.at = claimedAt + 90_000;
  assert.equal(await h.execute({ reply: findingsReply }), 'resumable', 'a post sent late in the claim could still land');
  assert.equal(h.slack.calls.posts, 2, 'nothing posted while it could');
  h.clock.at = claimedAt + ROUTINE_LIMITS.deliveryLeaseMs + 30_000;
  assert.equal(await h.execute({ reply: findingsReply }), 'completed');
  assert.deepEqual(h.slack.briefs().map(({ text }) => text.split('\n')[0]), FINDINGS);
  assert.equal(h.slack.calls.posts, 4, 'the dropped post went once more, then the last');
  assert.equal((await h.current()).deliveryStatus, 'delivered');
});

test('a run that stops after some of its posts says how many went out', async (t) => {
  const h = await harness(t, 'partial_notice');
  h.slack.postModes.push('ok', 'dropped');
  assert.equal(await h.execute({ reply: findingsReply }), 'resumable');
  h.slack.reads.failing = true;
  h.clock.at = await pastWindow(h);
  assert.equal(await h.execute({ reply: findingsReply }), 'completed');
  const run = await h.current();
  assert.deepEqual([run.status, run.failureClass, run.deliveryMessageTs], ['failed', 'delivery_unknown', h.slack.briefs()[0]!.ts]);
  assert.match(h.slack.notices()[0]!.text, /1 of its 3 posts went out before it stopped\. I finished the report/);
});

const RAISE = { kind: 'question', question: { question: 'Raise the daily budget to $120?', options: [{ label: 'Raise to $120' }, { label: 'Keep $100' }] } };
/** Three findings, the second asking its own question. */
const findingsAsking = () => {
  const findings = findingsReply();
  return { ...findings, data: { ...findings.data, [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [{ ...RAISE, post: 2 }] } };
};
const surfaceOf = async (id: string) => {
  const response = await getSlackStateStore().executeUiSurface!({ kind: 'get_surface', id });
  return response.kind === 'surface' ? response.surface ?? undefined : undefined;
};

for (const carried of [true, false]) {
  test(`a lost acknowledgement binds steps only when the post read back ${carried ? 'carries' : 'omits'} them`, async (t) => {
    const h = await harness(t, `lost_steps_${carried}`);
    h.slack.postModes.push('ok', 'accepted_lost');
    const steps = { kind: 'actions', actions: { actions: [{ label: 'Ignore' }] } };
    const findings = findingsReply();
    assert.equal(await h.execute({ reply: () => ({
      ...findings, data: { ...findings.data, [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [{ ...steps, post: 2 }] },
    }) }), 'resumable');
    const post = h.slack.briefs()[1]!;
    assert.match(JSON.stringify(post.blocks), /post_step/);
    // Only the steps' own block says the post carries them, wherever it sits among the post's blocks.
    const another = { type: 'actions', block_id: 'another', elements: [] };
    post.blocks = carried ? [another, ...post.blocks!] : [another, ...post.blocks!.filter(({ type }) => type !== 'actions')];
    h.clock.at += SETTLED + 30_000;
    assert.equal(await h.execute(), 'completed');
    const surface = await surfaceOf(uiSurfaceId(`occurrence:${h.run.id}`, postSurfaceSlot(2, INTERACTIVE_SURFACE_SLOT)));
    assert.deepEqual(surface?.spec, carried ? { ...steps, inMessage: true, postStart: FINDINGS[1] } : steps);
    const replies = h.slack.posts.filter(({ thread_ts }) => thread_ts === post.ts);
    assert.equal(replies.length, carried ? 0 : 1);
    assert.deepEqual([surface?.status, surface?.threadTs, surface?.messageTs], ['open', post.ts, carried ? post.ts : replies[0]!.ts]);
  });
}

test('a later post read back after its acknowledgement was lost posts its own question under it, once', async (t) => {
  const h = await harness(t, 'lost_second_question');
  h.slack.postModes.push('ok', 'accepted_lost');
  assert.equal(await h.execute({ reply: findingsAsking }), 'resumable');
  assert.equal(h.slack.cards().length, 0, 'nothing posts under a post still in doubt');
  h.clock.at += SETTLED + 30_000;
  assert.equal(await h.execute(), 'completed');
  const briefs = h.slack.briefs();
  assert.deepEqual(briefs.map(({ text }) => text.split('\n')[0]), FINDINGS, 'no finding posted twice');
  assert.deepEqual(h.slack.cards().map(({ thread_ts }) => thread_ts), [briefs[1]!.ts], "its question posts once, in post 2's thread");
  const surface = await surfaceOf(uiSurfaceId(`occurrence:${h.run.id}`, postSurfaceSlot(2, INTERACTIVE_SURFACE_SLOT)));
  assert.deepEqual([surface?.status, surface?.threadTs, surface?.messageTs], ['open', briefs[1]!.ts, h.slack.cards()[0]!.ts]);
  assert.deepEqual(await recoverySteps(h), ['delivery:ack_lost:deferred', 'readback:ack_lost:reconciled', 'delivery:completed:recovered']);
});

for (const [build, stored] of [
  ['before later posts had components', () => undefined],
  ['that saved them as anything but a list', (saved: unknown[]) => ({ ...saved })],
] as const) {
  test(`a settlement from a build ${build} leaves its later posts their text`, async (t) => {
    const h = await harness(t, `older_settlement_${build.length}`);
    h.slack.postModes.push('ok', 'accepted_lost');
    assert.equal(await h.execute({ reply: findingsAsking }), 'resumable');
    const saved = (await h.current()).flueAgentSettlement as unknown as { result: Record<string, unknown> };
    assert.ok(Array.isArray(saved.result.moreComponents), 'this build saved the later posts\' components');
    const older = { ...saved, result: { ...saved.result, moreComponents: stored(saved.result.moreComponents as unknown[]) } };
    dbOf(h).run('UPDATE routine_runs SET flue_agent_settlement_json = ? WHERE id = ?', JSON.stringify(older), h.run.id);
    h.clock.at += SETTLED + 30_000;
    assert.equal(await h.execute(), 'completed');
    assert.deepEqual(h.slack.briefs().map(({ text }) => text.split('\n')[0]), FINDINGS);
    assert.deepEqual(h.slack.cards(), [], 'no question moves to another post, and none posts');
    assert.equal((await h.current()).deliveryStatus, 'delivered');
  });
}

test("a schedule that posts in a saved thread makes each post a separate reply there", async (t) => {
  const h = await harness(t, 'thread_posts', { destination: { kind: 'channel', channelId: CHANNEL, threadTs: SAVED_THREAD } });
  assert.equal(await h.execute({ reply: findingsReply }), 'completed');
  assert.deepEqual(h.slack.briefs().map(({ thread_ts }) => thread_ts), [SAVED_THREAD, SAVED_THREAD, SAVED_THREAD]);
  assert.equal(h.records.routes, 0, 'the thread already belongs to the conversation');
  assert.equal((await h.current()).deliveryStatus, 'delivered');
});

test('an attempt whose read back another attempt already settled leaves the run to that attempt, which posts the rest', async (t) => {
  const h = await harness(t, 'overlapping_settle');
  h.slack.postModes.push('ok', 'accepted_lost');
  assert.equal(await h.execute({ reply: findingsReply }), 'resumable');
  const [, inDoubt] = h.slack.briefs();
  h.clock.at += SETTLED + 30_000;
  // While this attempt reads the post back, another settles the same post and claims the rest.
  h.slack.hooks.onRead = async () => {
    h.slack.hooks.onRead = undefined;
    await h.store.reconcileDelivery({ occurrenceId: h.run.id, at: h.clock.at, outcome: 'delivered', channelId: CHANNEL, messageTs: inDoubt!.ts });
    assert.equal(await h.store.claimDelivery({ occurrenceId: h.run.id, at: h.clock.at, leaseUntil: h.clock.at + 60_000 }), 'claimed');
  };
  assert.equal(await h.execute({ reply: findingsReply }), 'resumable', 'it never takes the run for delivered');
  assert.equal(h.slack.hooks.onRead, undefined, 'the other attempt settled it during this one\'s read back');
  let run = await h.current();
  assert.deepEqual([run.status, run.deliveryStatus, run.deliveryPosts?.posted.length], ['running', 'leased', 2]);
  // That attempt's claim lapsed unposted: the run posts its last finding once.
  await h.store.releaseDelivery({ occurrenceId: h.run.id });
  assert.equal(await h.execute({ reply: findingsReply }), 'completed');
  run = await h.current();
  assert.deepEqual(h.slack.briefs().map(({ text }) => text.split('\n')[0]), FINDINGS);
  assert.deepEqual([run.status, run.deliveryStatus, run.deliveryPosts?.posted.length], ['succeeded', 'delivered', 3]);
});

test("an attempt that outlives its lease while posting a later post's buttons leaves the next attempt's claim alone", async (t) => {
  const h = await harness(t, 'stale_release');
  const takingOver = deferred();
  const lastFindingInFlight = deferred();
  let next: Promise<string> | undefined;
  let lastFindingPosts = 0;
  h.slack.hooks.onPost = async ({ text, threadTs }) => {
    if (text.includes('Raise the daily budget') && threadTs && !next) {
      // The first attempt's lease ends while it posts post 2's question, and a later heartbeat takes the run over.
      h.clock.at += ROUTINE_LIMITS.deliveryLeaseMs + 21_000;
      next = h.execute();
      await Promise.race([takingOver.promise, next]);
    }
    if (text.startsWith(FINDINGS[2]!) && ++lastFindingPosts === 1) {
      takingOver.resolve();
      await lastFindingInFlight.promise;
    }
    return 'ok';
  };
  await h.execute({ reply: findingsAsking });
  lastFindingInFlight.resolve();
  assert.equal(await next, 'completed', 'the attempt that took over keeps its claim and settles the run');
  h.clock.at += ROUTINE_LIMITS.deliveryLeaseMs + 60_000;
  await h.execute();
  assert.deepEqual(h.slack.briefs().map(({ text }) => text.split('\n')[0]), FINDINGS, 'no finding posted twice');
  assert.equal((await h.current()).deliveryStatus, 'delivered');
});

test("an attempt that outlives its lease before it places its post leaves the next attempt's claim alone", async (t) => {
  const h = await harness(t, 'stale_place');
  // The first claim posts one finding and gives itself back, so the saved result has posts still to go.
  let lapsed = false;
  h.slack.hooks.onPost = async () => {
    if (!lapsed) h.clock.at += ROUTINE_LIMITS.deliveryLeaseMs - 5_000;
    lapsed = true;
    return 'ok';
  };
  assert.equal(await h.execute({ reply: findingsReply }), 'resumable');
  h.clock.at += 1_000;
  // This attempt claims, then its read of the run stalls past its lease and fails. By then the sweep has called
  // its outcome unknown, a read back has found nothing, and the next attempt holds the claim.
  let next: number | undefined;
  const stalling = new Proxy(h.store, {
    get(store, key) {
      if (key !== 'getRun' || next) return Reflect.get(store, key, store);
      return async (id: string) => {
        h.clock.at += ROUTINE_LIMITS.deliveryLeaseMs + 21_000;
        await store.recordDelivery({ occurrenceId: id, outcome: 'unknown', at: h.clock.at });
        await store.resetUnpostedDelivery({ occurrenceId: id, at: h.clock.at });
        next = h.clock.at + ROUTINE_LIMITS.deliveryLeaseMs;
        assert.equal(await store.claimDelivery({ occurrenceId: id, at: h.clock.at, leaseUntil: next }), 'claimed');
        throw new Error('the store dropped the read');
      };
    },
  });
  await assert.rejects(claimRoutinePost({
    store: stalling, run: await h.current(), routine: h.routine, access: h.access(), changeKeyHash: null,
    approvedOutput: FINDINGS[0]!,
    morePosts: FINDINGS.slice(1).map((text) => ({ rendered: { text, blocks: [] }, text })),
    now: () => h.clock.at,
  }, h.slack.client), /dropped the read/);
  const run = await h.current();
  assert.deepEqual([run.deliveryStatus, run.deliveryLeaseUntil], ['leased', next], "the next attempt's claim stands");
});

test('an attempt that wakes past the delivery window while another holds the claim leaves the run to that one', async (t) => {
  const h = await harness(t, 'stale_past_window');
  const takingOver = deferred();
  const lastFindingInFlight = deferred();
  let next: Promise<string> | undefined;
  let lastFindingPosts = 0;
  h.slack.hooks.onPost = async ({ text, threadTs }) => {
    if (text.includes('Raise the daily budget') && threadTs && !next) {
      h.clock.at += ROUTINE_LIMITS.deliveryLeaseMs + 21_000;
      next = h.execute();
      await Promise.race([takingOver.promise, next]);
      h.clock.at = await pastWindow(h);
    }
    if (text.startsWith(FINDINGS[2]!) && ++lastFindingPosts === 1) {
      takingOver.resolve();
      await lastFindingInFlight.promise;
    }
    return 'ok';
  };
  assert.equal(await h.execute({ reply: findingsAsking }), 'resumable', 'it neither fails the run nor gives notice');
  lastFindingInFlight.resolve();
  assert.equal(await next, 'completed');
  assert.deepEqual(h.slack.briefs().map(({ text }) => text.split('\n')[0]), FINDINGS, 'no finding posted twice');
  assert.equal(h.slack.notices().length, 0, 'no failure notice');
  const run = await h.current();
  assert.deepEqual([run.status, run.deliveryStatus], ['succeeded', 'delivered']);
});
