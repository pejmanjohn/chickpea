import { scheduleKit } from './helpers/funded-schedule.ts';
import { runRoutineHeartbeat } from '../src/routines/heartbeat.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import * as v from 'valibot';

import {
  AgentRunError,
  init,
  instrument,
  useDataWriter,
  useModel,
  useTool,
  type AgentInstanceHandle,
  type AgentReply,
  type DispatchReceipt,
} from '@flue/runtime';
import { start } from '@flue/runtime/node';
import { WebClient } from '@slack/web-api';

import type { EffectiveSlackConfig } from '../src/config/effective-config.ts';
import type { NonChatModelRole } from '../src/config/types.ts';
import { createDemoStarterAgent } from '../src/config/seed.ts';
import { SqliteConfigStore } from '../src/config/store.ts';
import {
  configureInstallationAdmission,
  resetInstallationAdmissionForTests,
} from '../src/config/installation-admission.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import {
  configurePlatformFunding,
  CreditsExhaustedError,
  DailyLimitError,
  platformCredentialRefId,
  resetPlatformFundingForTests,
  type CreditBackReason,
  type FeeOutcome,
  type FeePost,
  type RunRef,
} from '../src/config/platform-funding.ts';
import {
  executeRoutineOccurrence,
  REFUSED_SKIP,
} from '../src/routines/execution.ts';
import {
  resolveRoutineRuntimeAccess,
  RoutineRuntimeError,
} from '../src/routines/runtime.ts';
import { hashRoutineValue, routineDestinationBindingDigest } from '../src/routines/ids.ts';
import { agentRoutineDeletion, RoutineStoreLogic, SqliteRoutineStore } from '../src/routines/store.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { ChickpeaRoutineExecution } from '../src/agents/routine-execution.ts';
import { attachedContainerPlan } from './helpers/attached-container-plan.ts';
import type {
  RoutineDefinition,
  RoutineDefinitionContent,
  RoutineDestination,
  RoutineRun,
  RoutineStore,
} from '../src/routines/types.ts';
import {
  parseRoutineExecutionInitialData,
  routineArtifactPlan,
  ROUTINE_RESULT_DATA_NAME,
} from '../src/agents/routine-execution.ts';
import { settleCancelledOccurrences } from '../src/state/pending-work.ts';
import { CREDITS_EXHAUSTED_TEXT, dailyLimitText } from '../src/slack/web-client-presenter.ts';
import { assembleRetainedSlackContext, recordSlackThreadEventMessage } from '../src/slack/public-context.ts';
import { hydrateTurnSlackContext } from '../src/slack/turn-context-reads.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import { assembleSlackPrompt } from '../src/slack/web-client-context.ts';
import { SqliteUsageStore } from '../src/usage/store.ts';
import type { UsageMicros } from '../src/usage/usage-display.ts';
import type { UsageStore } from '../src/usage/types.ts';
import { SqliteWorkStore } from '../src/work/store.ts';
import type { RunExecutionId, RunId, WorkStore } from '../src/work/types.ts';
import type { ProductTelemetryEventInput } from '../src/telemetry/events.ts';
import { withEnv } from './helpers/env.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';
import { SCRIPTED_MODEL, scriptedMessage, scriptedProvider } from './helpers/scripted-provider.ts';
import {
  configureModelAccessResolver,
  createModelAccessInterceptor,
  resetModelAccessForTests,
} from '../src/config/model-access.ts';
import { registeredPiProvider } from '../src/config/pi-provider-registry.ts';
import { ANTHROPIC_COMPAT_PROVIDER_ID } from '../src/model-catalog/provider-alias.ts';
import { RoutineModelResultSchema } from '../src/agents/routine-result.ts';
import { prepareRoutinePrompt } from '../src/routines/prompt.ts';
import { ROUTINE_DAY_POST_INSTRUCTION } from '../src/routines/day-post.ts';

const NOW = Date.UTC(2026, 6, 27, 12);
const offlineSlackClient = {
  chat: {
    postMessage: async () => ({
      ok: true,
      channel: 'C_TEST',
      ts: '1785153600.000000',
    }),
  },
} as unknown as WebClient;

for (const rejection of ['channel_not_found', 'is_archived', 'not_in_channel', 'ratelimited']) {
  test(`completed execution settles definite delivery rejection ${rejection} without rewriting its result`, async () => {
    const store = new SqliteRoutineStore(':memory:', () => NOW);
    let posts = 0;
    const client = new WebClient('xoxb-test', {
      retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, slackApiUrl: 'https://slack.invalid/api/',
      fetch: async () => {
        posts += 1;
        return Response.json({ ok: false, error: rejection }, rejection === 'ratelimited'
          ? { status: 429, headers: { 'retry-after': '120' } } : {});
      },
    });
    try {
      const fixture = await admittedFixture(store, rejection);
      const base = dependencies();
      const deps = { ...base,
        resolveAccess: async (...args: Parameters<typeof base.resolveAccess>) => ({ ...await base.resolveAccess(...args), client }),
        handle: fakeHandle({ reply: successfulReply() }),
      };
      const input = { env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt };
      if (rejection === 'ratelimited') {
        // Refused before Slack took it: the claim is released for a later heartbeat.
        assert.equal(await executeRoutineOccurrence(input, deps), 'resumable');
        const run = await store.getRun(fixture.run.id);
        assert.deepEqual([run?.status, run?.deliveryStatus, run?.deliveryAttempts], ['running', 'none', 1]);
        assert.equal(run?.flueAgentSettlement?.outcome, 'completed');
        assert.equal((await store.getRoutine(fixture.routine.id))?.state, 'active');
        assert.equal(posts, 1);
        return;
      }
      assert.equal(await executeRoutineOccurrence(input, deps), 'completed');
      const run = await store.getRun(fixture.run.id);
      const routine = await store.getRoutine(fixture.routine.id);
      assert.equal(run?.flueAgentSettlement?.outcome, 'completed');
      assert.equal(run?.status, 'failed');
      assert.equal(run?.deliveryStatus, 'failed');
      assert.equal(run?.failureClass, 'channel_destination_unavailable');
      assert.equal(routine?.state, 'paused');
      assert.equal(await store.getRecoveryDelivery(fixture.run.id), undefined);
      assert.equal(await executeRoutineOccurrence(input, deps), 'superseded');
      assert.equal(posts, 1, 'the channel that refused the result is sent no notice');
    } finally { store.close(); }
  });
}

test('Slack rate limits defer a saved result\'s post, which retries delivery only and never pauses the schedule', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  let posts = 0;
  let reads = 0;
  const client = new WebClient('xoxb-test', {
    retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, slackApiUrl: 'https://slack.invalid/api/',
    fetch: async () => {
      posts += 1;
      return posts < 3
        ? Response.json({ ok: false, error: 'ratelimited' }, { status: 429, headers: { 'retry-after': '120' } })
        : Response.json({ ok: true, channel: 'C_TEST', ts: '1785153600.000003' });
    },
  });
  try {
    const fixture = await admittedFixture(store, 'repeated_rate_limit');
    const base = dependencies();
    const handle = fakeHandle({ reply: successfulReply() });
    const read = handle.read.bind(handle);
    const deps = { ...base,
      resolveAccess: async (...args: Parameters<typeof base.resolveAccess>) => ({ ...await base.resolveAccess(...args), client }),
      handle: { ...handle, read: async (...args: Parameters<typeof read>) => { reads += 1; return read(...args); } },
    };
    const input = { env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt };
    assert.equal(await executeRoutineOccurrence(input, deps), 'resumable');
    assert.equal(await executeRoutineOccurrence(input, deps), 'resumable');
    assert.equal(await executeRoutineOccurrence(input, deps), 'completed');
    const run = await store.getRun(fixture.run.id);
    assert.deepEqual([run?.status, run?.deliveryStatus, run?.deliveryAttempts], ['succeeded', 'delivered', 3]);
    const routine = await store.getRoutine(fixture.routine.id);
    assert.deepEqual([routine?.state, routine?.consecutiveFailures], ['active', 0]);
    assert.equal(reads, 1, 'the model ran once');
    assert.equal(posts, 3, 'three tries of one post, and no notice');
    assert.equal(run?.noticeDeliveryStatus, 'none');
    const events = await store.listRecoveryEvents({ occurrenceId: run!.id });
    assert.deepEqual(events.map(({ stage, reason, outcome }) => `${stage}:${reason}:${outcome}`), [
      'delivery:slack_rate_limited:deferred', 'delivery:slack_rate_limited:deferred', 'delivery:completed:recovered',
    ]);
  } finally { store.close(); }
});

test('a Slack outage while a run checks its Channel defers it, then misses it without pausing; Slack refusing access disables', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  try {
    const fixture = await admittedFixture(store, 'channel_check_outage');
    let conversationError = 'ratelimited';
    const base = dependencies();
    const deps = { ...base,
      resolveAccess: (run: RoutineRun, routine: RoutineDefinition) => resolveRoutineRuntimeAccess(run, routine, undefined, {
        credentials: async () => ({ botToken: 'xoxb-test', signingSecret: undefined, botUserId: 'UBOT' }),
        authTest: async () => ({
          ok: true, error: undefined, teamId: 'T_TEST', teamName: 'Test', botName: 'Chickpea', botUserId: 'UBOT',
        }),
        conversation: async () => ({
          ok: false, error: conversationError, channel: undefined, facts: undefined, retryAfterMs: undefined,
        }),
        config: async () => config,
      }),
    };
    assert.equal(await executeRoutineOccurrence(
      { env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt }, deps,
    ), 'resumable', 'an outage proves nothing about access: the run waits for a later heartbeat');
    assert.equal((await store.getRun(fixture.run.id))?.status, 'admitting');
    assert.equal(await executeRoutineOccurrence(
      { env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt }, { ...deps, now: () => NOW + 120_000 },
    ), 'completed', 'past its deadline the occurrence is missed');
    assert.equal((await store.getRun(fixture.run.id))?.failureClass, 'slack_rate_limited');
    const counted = await store.getRoutine(fixture.routine.id);
    assert.equal(counted?.state, 'active', 'an outage never pauses or disables the routine');
    assert.equal(counted?.consecutiveFailures, 0, 'nor counts toward a pause');
    assert.equal((await store.listUnreportedOperatorIncidents()).length, 1, 'the operator hears of the missed run');

    conversationError = 'missing_scope';
    const run = await store.createOccurrence({
      runId: 'rrun_channel_check_refused', idempotencyKey: 'channel-check:refused',
      routineId: fixture.routine.id, routineVersion: fixture.routine.version,
      scheduledFor: NOW + 1, triggerSource: 'schedule', queuedAt: NOW, deadlineAt: NOW + 60_000,
    });
    const attempt = await store.startAdmissionAttempt({
      occurrenceId: run.id, owner: 'heartbeat', invokeStartedAt: NOW, leaseUntil: NOW + 30_000,
    });
    assert.equal(await executeRoutineOccurrence({ env: {}, store, occurrenceId: run.id, attempt: attempt.attempt }, deps), 'completed');
    assert.equal((await store.getRun(run.id))?.failureClass, 'access_denied');
    const disabled = await store.getRoutine(fixture.routine.id);
    assert.equal(disabled?.state, 'disabled');
    assert.equal(disabled?.disabledReason, 'access_denied');
  } finally { store.close(); }
});

for (const outcome of ['delivered', 'failed', 'unknown', 'leased'] as const) {
  test(`reentry uses durable ${outcome} delivery after a finalization interruption`, async () => {
    const store = new SqliteRoutineStore(':memory:', () => NOW);
    try {
      const fixture = await admittedFixture(store, `receipt_${outcome}`);
      const deps = dependencies();
      // First persist a genuine execution envelope/settlement but stop at the
      // delivery boundary, simulating a process interruption.
      const claim = store.claimDelivery.bind(store);
      store.claimDelivery = async () => { throw new Error('process interrupted'); };
      await assert.rejects(executeRoutineOccurrence(
        { env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt },
        { ...deps, handle: fakeHandle({ reply: successfulReply() }) },
      ), /process interrupted/);
      store.claimDelivery = claim;
      const saved = (await store.getRun(fixture.run.id))!.flueAgentSettlement;
      assert.equal(saved?.outcome, 'completed');
      await store.claimDelivery({ occurrenceId: fixture.run.id, at: NOW, leaseUntil: NOW + 10_000 });
      if (outcome !== 'leased') await store.recordDelivery({
        occurrenceId: fixture.run.id, outcome, at: NOW,
        ...(outcome === 'delivered' ? { channelId: 'C_TEST', messageTs: '1785153600.000001' }
          : { failureClass: outcome === 'failed' ? 'slack_rate_limited' : 'delivery_unknown' }),
      });
      const posts: string[] = [];
      const client = new WebClient('xoxb-test', {
        retryConfig: { retries: 0 },
        fetch: async (url, init) => {
          // An unknown post is read back first: this channel holds none.
          if (String(url).endsWith('conversations.history')) return Response.json({ ok: true, messages: [], has_more: false });
          posts.push(new URLSearchParams(String(init?.body ?? '')).get('text') ?? String(init?.body ?? ''));
          return Response.json({ ok: true, channel: 'C_TEST', ts: '1785153600.000002' });
        },
      });
      const result = await executeRoutineOccurrence(
        { env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt },
        { ...deps, resolveAccess: async (...args: Parameters<typeof deps.resolveAccess>) => ({ ...await deps.resolveAccess(...args), client }) },
      );
      assert.equal(result, outcome === 'leased' ? 'resumable' : 'completed');
      const run = await store.getRun(fixture.run.id);
      assert.deepEqual(run?.flueAgentSettlement, saved);
      // A post read back as absent is retried, and delivers; only a refused one fails.
      assert.equal(run?.status, outcome === 'leased' ? 'running' : outcome === 'failed' ? 'failed' : 'succeeded');
      if (outcome === 'failed') assert.equal(run?.failureClass, 'slack_rate_limited');
      assert.equal(posts.length, outcome === 'delivered' || outcome === 'leased' ? 0 : 1, 'one post: the retried result or one notice');
      if (outcome === 'unknown') assert.match(posts[0]!, /Routine result/);
      if (outcome === 'failed') assert.doesNotMatch(posts[0]!, /review|resume/i, 'a missed run asks nothing of the reader');
      assert.equal((await store.getRoutine(fixture.routine.id))?.state, 'active');
    } finally { store.close(); }
  });
}

const config = {
  workspaceId: 'T_TEST', channelId: 'C_TEST', agentId: 'agent_default',
  agent: {
    id: 'agent_default', kind: 'user', revision: 1, name: 'Chickpea', instructions: 'Be useful.', enabled: true,
    model: 'anthropic/claude-sonnet-4-6', skills: [], mcpServers: [], apiConnections: [], repositories: [],
  },
  model: 'anthropic/claude-sonnet-4-6', provider: 'anthropic', instructions: 'Be useful.',
  modelAttribution: { source: 'pinned', providerId: 'anthropic' },
} satisfies EffectiveSlackConfig;

async function admittedFixture(
  store: SqliteRoutineStore,
  suffix: string,
  beforeOccurrence?: (routine: RoutineDefinition) => Promise<void>,
  sourceVisibility?: 'public' | 'private' | 'unknown',
  deadlineAt = NOW + 60_000,
  destination?: RoutineDestination,
) {
  const definition: RoutineDefinitionContent = {
    name: 'Execution fixture', description: '', taskText: 'Inspect current state.',
    triggerKind: 'schedule', scheduleInput: '0 * * * *',
    scheduleJson: JSON.stringify({ version: 1, kind: 'cron', expression: '0 * * * *' }),
    timezone: 'UTC', outputPolicy: 'post', authorityMode: 'live_channel_v1',
  };
  const routineId = `routine_${suffix}`;
  const saved = await store.save({
    actorId: 'U_MEMBER', actorClass: 'member', workspaceId: 'T_TEST', channelId: 'C_TEST',
    draft: {
      action: 'create', routineId, definition, nextRunAt: NOW,
      projectedDailyStarts: 1, reservations: [{ windowStart: NOW, count: 1 }],
    },
    idempotencyKey: `create:${suffix}`,
    ...(sourceVisibility ? { sourceVisibility } : {}),
    ...(destination ? { destination } : {}),
  });
  await beforeOccurrence?.(saved);
  const run = await store.createOccurrence({
    runId: `rrun_${suffix}`,
    idempotencyKey: `run:${suffix}`,
    routineId,
    routineVersion: 1,
    scheduledFor: NOW,
    triggerSource: 'schedule',
    queuedAt: NOW,
    deadlineAt,
  });
  const attempt = await store.startAdmissionAttempt({
    occurrenceId: run.id,
    owner: 'heartbeat',
    invokeStartedAt: NOW,
    leaseUntil: NOW + 30_000,
  });
  return {
    run: (await store.getRun(run.id))!,
    routine: (await store.getRoutine(routineId))!,
    attempt,
  };
}

async function linkAgentSchedule(
  store: SqliteConfigStore,
  routine: RoutineDefinition,
): Promise<void> {
  const agent = await store.getAgent(config.agentId);
  if (!agent.model) {
    await store.updateAgent(config.agentId, { model: config.model }, agent.revision);
  }
  await store.putChannel({
    workspaceId: routine.workspaceId,
    channelId: routine.channelId,
    label: 'routine-reliability-lab',
    lifecycle: 'active',
  });
  await store.putAgentChannelGrant({
    workspaceId: routine.workspaceId,
    channelId: routine.channelId,
    agentId: config.agentId,
    status: 'active',
    createdByMembershipId: 'membership_routine_owner',
    channelLabel: 'routine-reliability-lab',
    channelIsPrivate: false,
  });
  await store.putAgentScheduleReference({
    boundRoutineVersion: routine.authorityBindingVersion ?? routine.version,
    scheduleId: routine.id,
    agentId: config.agentId,
    workspaceId: routine.workspaceId,
    channelId: routine.channelId,
    createdByMembershipId: 'membership_routine_owner',
    runsAsMembershipId: 'membership_routine_owner',
    authorityReceiptId: 'receipt_routine_reliability',
    requiredConnectionAccountIds: [],
    state: 'active',
  });
}

function dependencies(events: string[] = []) {
  return {
    now: () => NOW + 1,
    usageRecordingEnabled: false,
    resolveCredential: async () => null,
    resolveAccess: async (_run: RoutineRun, routine: RoutineDefinition) => {
      events.push('live-access');
      return {
        config: { ...config, workspaceId: routine.workspaceId, channelId: routine.channelId },
        accessHash: 'a'.repeat(64),
        botToken: 'xoxb-test',
        botUserId: 'UBOT',
      };
    },
    resolveModel: async () => {
      events.push('model');
      return { model: config.model };
    },
    codingWorkspaceConfigured: async () => false,
    preparePrompt: async (run: RoutineRun, routine: RoutineDefinition) => ({
      prompt: `Execute ${run.id}`,
      turn: {
        workspaceId: routine.workspaceId,
        channelId: routine.channelId,
        eventId: run.id,
        text: run.revision!.taskText,
        userId: routine.creatorUserId,
        messageTs: '1785100000.000100',
        threadTs: '1785100000.000100',
        source: 'app_mention' as const,
        contextMode: 'channel_history' as const,
      },
      memoryEpoch: 1,
      validateMemoryLease: async () => true,
      confirmMemory: async () => undefined,
    }),
    prepareMemoryLease: async () => async () => true,
  };
}

function offlineDependencies(events: string[] = []) {
  const base = dependencies(events);
  return {
    ...base,
    resolveAccess: async (...args: Parameters<typeof base.resolveAccess>) => ({
      ...await base.resolveAccess(...args),
      client: offlineSlackClient,
    }),
  };
}

function fakeHandle(input: {
  events?: string[];
  dispatches?: unknown[];
  reply?: AgentReply;
  dispatchError?: unknown;
  readError?: unknown;
}): AgentInstanceHandle {
  const receipt: DispatchReceipt = {
    submissionId: 'submission_test',
    acceptedAt: new Date(NOW).toISOString(),
    uid: 'uid_test',
  };
  return {
    id: 'routineagent_test',
    async dispatch(request) {
      input.events?.push('dispatch');
      input.dispatches?.push(request);
      if (input.dispatchError) throw input.dispatchError;
      return receipt;
    },
    async read() {
      input.events?.push('read');
      if (input.readError) throw input.readError;
      return input.reply ?? {
        submissionId: receipt.submissionId,
        uid: receipt.uid,
        text: '{"outcome":"succeeded"}',
        data: { [ROUTINE_RESULT_DATA_NAME]: [{ outcome: 'no_op', message: '' }] },
      };
    },
    async abort() {},
  };
}

function successfulReply(): AgentReply {
  return {
    submissionId: 'submission_test',
    uid: 'uid_test',
    text: 'Routine result',
    data: {
      [ROUTINE_RESULT_DATA_NAME]: [{ outcome: 'succeeded', message: 'Routine result' }],
    },
  };
}

function telemetrySink() {
  const info: string[] = [];
  const errors: string[] = [];
  return {
    info,
    errors,
    sink: {
      info: (message: Record<string, unknown>) => info.push(JSON.stringify(message)),
      error: (message: Record<string, unknown>) => errors.push(JSON.stringify(message)),
    },
  };
}

test('routine settlement persists measured cached tokens in the occurrence row', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  try {
    const fixture = await admittedFixture(store, 'cached_usage');
    const reply = { ...successfulReply(),
      data: { [ROUTINE_RESULT_DATA_NAME]: [{ outcome: 'no_op', message: '' }] },
      metadata: { chickpea: { schemaVersion: 1, requestedModel: 'openai/gpt-5.6-terra',
        usage: { input: 3, output: 45, cacheRead: 4482, cacheWrite: 10, totalTokens: 4540 } } },
    };
    await executeRoutineOccurrence({ env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt },
      { ...dependencies([]), handle: fakeHandle({ reply }) });
    const completed = await store.getRun(fixture.run.id);
    assert.equal(completed?.status, 'no_op');
    assert.equal(completed?.inputTokens, 3);
    assert.equal(completed?.outputTokens, 45);
    assert.equal(completed?.cacheReadTokens, 4482);
    assert.equal(completed?.cacheWriteTokens, 10);
  } finally { store.close(); }
});

test('a scheduled run refused for credits is recorded as failed with the credits reason, once', async (t) => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  resetPlatformFundingForTests();
  configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'platform', admit: async () => 'admitted', charge: async () => {} });
  t.after(() => resetPlatformFundingForTests());
  try {
    const fixture = await admittedFixture(store, 'credits_exhausted');
    const events: string[] = [];
    // A Flue submission's failure reaches Core as records whose messages carry the refusal's text.
    const refused = new AgentRunError({
      outcome: 'failed',
      submissionId: 'submission_test',
      cause: { type: 'operation_failed', message: 'dispatch(submission_test) failed: This installation is out of Chickpea credits (credits_exhausted).' },
    });
    await executeRoutineOccurrence({ env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt },
      { ...dependencies(events), handle: fakeHandle({ events, readError: refused }) });
    const failed = await store.getRun(fixture.run.id);
    assert.deepEqual([failed?.status, failed?.failureClass, failed?.publicError],
      ['failed', 'spend_limited', CREDITS_EXHAUSTED_TEXT]);
    assert.equal(events.filter((event) => event === 'dispatch').length, 1);
  } finally { store.close(); }
});

async function scheduledRunWithFees(
  t: TestContext,
  suffix: string,
  input: { outcome: FeeOutcome['kind']; port?: false; reply?: AgentReply; env?: Record<string, unknown> },
) {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  resetInstallationAdmissionForTests();
  resetPlatformFundingForTests();
  configureInstallationAdmission(async () => 'admitted');
  t.after(() => {
    store.close();
    resetInstallationAdmissionForTests();
    resetPlatformFundingForTests();
  });
  const events: string[] = [];
  const posts: FeePost[] = [];
  const messages: string[] = [];
  if (input.port !== false) {
    const outcome = input.outcome;
    configurePlatformFunding({
      ...EVERY_PROVIDER_FUNDED,
      ...NO_RUN_FEES,
      funding: async () => 'customer',
      admit: async () => 'admitted',
      charge: async () => {},
      postFee: async (post) => {
        events.push(`fee:${post.tier}`);
        posts.push(post);
        return { kind: outcome };
      },
    });
  }
  const client = {
    chat: {
      postMessage: async (message: { text?: string }) => {
        events.push('slack-post');
        messages.push(message.text ?? '');
        return { ok: true, channel: 'C_TEST', ts: '1785153600.000000' };
      },
    },
  } as unknown as WebClient;
  const fixture = await admittedFixture(store, suffix);
  const base = dependencies();
  const env = input.env ?? scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: `inst_${suffix}` });
  assert.equal(await executeRoutineOccurrence({ env, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt }, {
    ...base,
    resolveAccess: async (...args: Parameters<typeof base.resolveAccess>) => ({ ...await base.resolveAccess(...args), client }),
    handle: fakeHandle({ reply: input.reply ?? successfulReply() }),
  }), 'completed');
  return { run: await store.getRun(fixture.run.id), events, posts, messages };
}

test('a hosted scheduled run posts its task row once, before its result', async (t) => {
  const { run, events, posts } = await scheduledRunWithFees(t, 'fee_posted', { outcome: 'posted' });
  assert.equal(run?.status, 'succeeded');
  assert.deepEqual(events, ['fee:task', 'slack-post']);
  assert.deepEqual(posts, [{ installationId: 'inst_fee_posted', runId: 'submission_test', tier: 'task', agentId: config.agentId }]);
});

test('a scheduled run whose task row is a duplicate or carries no fee still posts its result', async (t) => {
  for (const outcome of ['duplicate', 'not_applicable'] as const) {
    const { run, events } = await scheduledRunWithFees(t, `fee_${outcome}`, { outcome });
    assert.equal(run?.status, 'succeeded', outcome);
    assert.deepEqual(events, ['fee:task', 'slack-post'], outcome);
  }
});

test('a quiet scheduled run posts no task row', async (t) => {
  const quiet = { ...successfulReply(), data: { [ROUTINE_RESULT_DATA_NAME]: [{ outcome: 'no_op', message: '' }] } };
  const { run, events } = await scheduledRunWithFees(t, 'fee_quiet', { outcome: 'posted', reply: quiet });
  assert.equal(run?.status, 'no_op');
  assert.deepEqual(events, []);
});

test('a scheduled run whose task row is refused still delivers its result, since it was admitted before it ran', async (t) => {
  const { run, events, messages } = await scheduledRunWithFees(t, 'fee_refused', { outcome: 'refused' });
  assert.deepEqual([run?.status, run?.failureClass], ['succeeded', null]);
  assert.deepEqual(events, ['fee:task', 'slack-post']);
  assert.deepEqual(messages.map((message) => message.includes('Routine result')), [true], 'the finished output is not thrown away');
});

/** A same-day run of the fixture's routine, admitted and ready to execute. */
async function sameDayRun(store: SqliteRoutineStore, routine: RoutineDefinition, index: number) {
  const run = await store.createOccurrence({
    runId: `rrun_same_day_${index}`, idempotencyKey: `run:same_day:${index}`, routineId: routine.id,
    routineVersion: routine.version, scheduledFor: NOW + index * 60_000, triggerSource: 'run_now', requestedBy: 'U_MEMBER',
    queuedAt: NOW, deadlineAt: NOW + 600_000,
  });
  const attempt = await store.startAdmissionAttempt({
    occurrenceId: run.id, owner: 'heartbeat', invokeStartedAt: NOW, leaseUntil: NOW + 30_000,
  });
  return { run, attempt };
}

function keyedReply(message: string, changeKey: string): AgentReply {
  return { ...successfulReply(), data: { [ROUTINE_RESULT_DATA_NAME]: [{ outcome: 'succeeded', message, changeKey }] } };
}

test('a same-day result the day\'s latest post already says is recorded suppressed, with no post and no task row', async (t) => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  resetInstallationAdmissionForTests();
  resetPlatformFundingForTests();
  configureInstallationAdmission(async () => 'admitted');
  t.after(() => {
    store.close();
    resetInstallationAdmissionForTests();
    resetPlatformFundingForTests();
  });
  const events: string[] = [];
  configurePlatformFunding({
    ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer', admit: async () => 'admitted', charge: async () => {},
    postFee: async (post) => { events.push(`fee:${post.tier}`); return { kind: 'posted' }; },
  });
  const posts: Array<{ text?: string; thread_ts?: string }> = [];
  const client = {
    chat: {
      postMessage: async (message: { text?: string; thread_ts?: string }) => {
        events.push('slack-post');
        posts.push(message);
        return { ok: true, channel: 'C_TEST', ts: `178515360${posts.length}.000000` };
      },
    },
  } as unknown as WebClient;
  const fixture = await admittedFixture(store, 'same_day_unchanged');
  const env = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: 'inst_same_day' });
  const base = dependencies();
  const execute = (run: RoutineRun, attempt: number, reply: AgentReply) => executeRoutineOccurrence(
    { env, store, occurrenceId: run.id, attempt },
    { ...base, handle: fakeHandle({ reply }),
      resolveAccess: async (...args: Parameters<typeof base.resolveAccess>) => ({ ...await base.resolveAccess(...args), client }) },
  );

  assert.equal(await execute(fixture.run, fixture.attempt.attempt, keyedReply('Summary: unchanged', 'summary-v1')), 'completed');
  const unchanged = await sameDayRun(store, fixture.routine, 1);
  assert.equal(await execute(unchanged.run, unchanged.attempt.attempt, keyedReply('Summary: still unchanged', 'summary-v1')), 'completed');
  const suppressed = await store.getRun(unchanged.run.id);
  assert.deepEqual(
    [suppressed?.status, suppressed?.suppressedAsNoOp, suppressed?.deliveryStatus, suppressed?.changeKeyHash],
    ['no_op', true, 'none', hashRoutineValue('summary-v1')],
  );
  assert.deepEqual(events, ['fee:task', 'slack-post'], 'the unchanged run posts nothing and is no task');

  const changed = await sameDayRun(store, fixture.routine, 2);
  assert.equal(await execute(changed.run, changed.attempt.attempt, keyedReply('Summary: one item changed', 'summary-v2')), 'completed');
  assert.equal((await store.getRun(changed.run.id))?.status, 'succeeded');
  assert.deepEqual(posts.map((post) => post.thread_ts), [undefined, '1785153601.000000'], 'a change replies in the day\'s thread');
});

test('a result waits while another run of its report date posts its notice, then posts at the top level', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  const posts: Array<{ thread_ts?: string }> = [];
  const client = {
    chat: {
      postMessage: async (message: { thread_ts?: string }) => {
        posts.push(message);
        return { ok: true, channel: 'C_TEST', ts: '1785153609.000000' };
      },
    },
  } as unknown as WebClient;
  try {
    const fixture = await admittedFixture(store, 'same_day_busy');
    // The first run failed; its notice is still being posted.
    await store.transitionRun({
      occurrenceId: fixture.run.id, from: ['admitting'], to: 'failed', at: NOW,
      failureClass: 'internal_error', publicError: 'The run stopped safely.',
    });
    assert.equal(await store.claimDelivery({
      occurrenceId: fixture.run.id, at: NOW, leaseUntil: NOW + 60_000,
    }), 'claimed');
    const next = await sameDayRun(store, fixture.routine, 1);
    const base = dependencies();
    const deps = { ...base, handle: fakeHandle({ reply: successfulReply() }),
      resolveAccess: async (...args: Parameters<typeof base.resolveAccess>) => ({ ...await base.resolveAccess(...args), client }) };
    const input = { env: {}, store, occurrenceId: next.run.id, attempt: next.attempt.attempt };

    assert.equal(await executeRoutineOccurrence(input, deps), 'resumable');
    assert.deepEqual([(await store.getRun(next.run.id))?.status, (await store.getRun(next.run.id))?.deliveryStatus], ['running', 'none']);
    assert.equal(posts.length, 0);

    await store.recordDelivery({
      occurrenceId: fixture.run.id, outcome: 'delivered', at: NOW + 1, channelId: 'C_TEST', messageTs: '1785153600.000000',
    });
    assert.equal(await executeRoutineOccurrence(input, deps), 'completed');
    assert.equal((await store.getRun(next.run.id))?.status, 'succeeded');
    assert.deepEqual(posts.map((post) => post.thread_ts), [undefined], 'a result never replies under a notice');
  } finally { store.close(); }
});

test('a run whose report date already has its post is prepared to reply in that thread', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  try {
    const fixture = await admittedFixture(store, 'same_day_hint');
    const base = dependencies();
    const told: Array<string | undefined> = [];
    const deps = { ...base,
      handle: fakeHandle({ reply: successfulReply() }),
      resolveAccess: async (...args: Parameters<typeof base.resolveAccess>) => ({ ...await base.resolveAccess(...args), client: offlineSlackClient }),
      preparePrompt: async (...args: Parameters<typeof prepareRoutinePrompt>) => {
        told.push(args[6]?.instruction);
        return base.preparePrompt(args[0], args[1]);
      },
    };
    await executeRoutineOccurrence({ env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt }, deps);
    const next = await sameDayRun(store, fixture.routine, 1);
    await executeRoutineOccurrence({ env: {}, store, occurrenceId: next.run.id, attempt: next.attempt.attempt }, deps);
    assert.deepEqual(told, [undefined, ROUTINE_DAY_POST_INSTRUCTION]);
  } finally { store.close(); }
});

function RoutineFeeProbe() {
  useModel(`${ANTHROPIC_COMPAT_PROVIDER_ID}/${SCRIPTED_MODEL}`);
  const writeResult = useDataWriter(ROUTINE_RESULT_DATA_NAME, { schema: RoutineModelResultSchema });
  useTool({
    name: 'submit_routine_result',
    description: 'Submit the result.',
    input: RoutineModelResultSchema,
    output: v.string(),
    run: ({ data }) => {
      writeResult(data);
      return { output: 'Routine result submitted.', terminate: true };
    },
  });
  return 'Submit the scripted result.';
}

test('a scheduled run\'s chat row and task row carry the one run ID its requests are recorded under', { timeout: 20_000 }, async (t) => {
  const installationId = 'inst_fee_run_id';
  const env = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId });
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  resetModelAccessForTests();
  resetInstallationAdmissionForTests();
  resetPlatformFundingForTests();
  t.after(() => {
    store.close();
    resetModelAccessForTests();
    resetInstallationAdmissionForTests();
    resetPlatformFundingForTests();
  });
  configureInstallationAdmission(async () => 'admitted');
  configureModelAccessResolver({ resolve: async () => ({ apiKey: 'sk-routine-fee-test-key' }) });
  const posts: FeePost[] = [];
  configurePlatformFunding({
    ...EVERY_PROVIDER_FUNDED,
    ...NO_RUN_FEES,
    funding: async () => 'customer',
    admit: async () => 'admitted',
    charge: async () => {},
    postFee: async (post) => {
      posts.push(post);
      return { kind: 'posted' };
    },
  });
  const modelAccess = createModelAccessInterceptor({
    lookup: async (context) => ({
      env,
      grant: {
        installationId, providerId: 'anthropic', runId: context.submissionId!, fundingSource: 'customer',
        credentialRefId: 'cred_anthropic', credentialVersion: 1,
      },
      agentId: config.agentId,
      runKind: 'scheduled',
    }),
    installationGrants: async () => [],
  });
  t.after(instrument({ key: Symbol('routine-fees'), interceptor: modelAccess, observe() {}, dispose() {} }));
  scriptedProvider([(model) => scriptedMessage(model, [{
    type: 'toolCall', id: 'call_submit', name: 'submit_routine_result',
    arguments: { outcome: 'succeeded', message: 'Routine result' },
  }], 'toolUse')]);
  const runtime = await start({
    agents: [{ agent: RoutineFeeProbe, name: 'routine-fee-probe' }],
    providers: [registeredPiProvider(ANTHROPIC_COMPAT_PROVIDER_ID)!],
  });
  t.after(() => runtime.stop());
  const fixture = await admittedFixture(store, 'fee_run_id');
  const base = offlineDependencies();

  assert.equal(await executeRoutineOccurrence(
    { env, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt },
    { ...base, handle: init(RoutineFeeProbe, { id: 'routine-fee-run-id' }) },
  ), 'completed');

  assert.equal((await store.getRun(fixture.run.id))?.status, 'succeeded');
  assert.deepEqual(posts.map(({ tier }) => tier), ['chat', 'task']);
  assert.match(posts[0]!.runId, /^sub_/);
  assert.equal(posts[1]!.runId, posts[0]!.runId);
  const [admission] = await store.listAdmissions(fixture.run.id);
  assert.equal(posts[1]!.runId, admission?.flueAgentReceipt?.submissionId, 'the receipt the run recorded');
});

test('a standalone scheduled run, or one with no host port, posts its result with no fee', async (t) => {
  const standalone = await scheduledRunWithFees(t, 'fee_standalone', { outcome: 'refused', env: {} });
  assert.equal(standalone.run?.status, 'succeeded');
  assert.deepEqual(standalone.events, ['slack-post']);
  const noPort = await scheduledRunWithFees(t, 'fee_no_port', { outcome: 'refused', port: false });
  assert.equal(noPort.run?.status, 'succeeded');
  assert.deepEqual(noPort.events, ['slack-post']);
});

const CREDITED_BACK = 'Usage for this reply was credited back to your plan.';
const TOOL_CALL = { type: 'tool-input', toolName: 'post_message', toolCallId: 'call_post' } as never;
const OUT_OF_USAGE = () => new AgentRunError({
  outcome: 'failed',
  submissionId: 'submission_test',
  cause: { type: 'operation_failed', message: 'dispatch(submission_test) failed: This installation is out of Chickpea credits (credits_exhausted).' },
});
const PROVIDER_FAILED = () => new AgentRunError({
  outcome: 'failed',
  submissionId: 'submission_test',
  cause: { type: 'operation_failed', message: 'dispatch(submission_test) failed: the model provider returned an error.' },
});
/** A provider's own billing error that happens to use the same word as Chickpea's refusal. */
const PROVIDER_CREDITS_TEXT = () => new AgentRunError({
  outcome: 'failed',
  submissionId: 'submission_test',
  cause: { type: 'credits_exhausted', message: 'dispatch(submission_test) failed: 402 {"error":{"code":"credits_exhausted"}}' },
});

/**
 * One hosted scheduled run against a host port that records its fee posts
 * and credit-backs in `events`, beside each Slack post. A `platformFunded`
 * run's plan freezes Chickpea's credential for its provider.
 */
async function scheduledRunSettlement(
  t: TestContext,
  suffix: string,
  input: {
    handle?: (clock: { at: number }) => AgentInstanceHandle;
    platformFunded?: boolean;
    fee?: FeeOutcome['kind'];
    /** Slack refuses every post with this error code; `unknown` loses the connection instead. */
    rejection?: string;
    env?: Record<string, unknown>;
    port?: false;
    /** Runs the occurrence once first, as an earlier heartbeat did, and moves the clock past its deadline. */
    deadlinePassesBeforeReattach?: boolean;
    /** The channel's membership changed while the run worked, so its memory lease no longer holds. */
    accessChanged?: boolean;
    /** Records the run's usage here. */
    usage?: UsageStore;
    /** Heartbeats the run waits through before it settles, and the clock each one moves to. */
    waits?: number[];
  } = {},
) {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  resetInstallationAdmissionForTests();
  resetPlatformFundingForTests();
  configureInstallationAdmission(async () => 'admitted');
  t.after(() => {
    store.close();
    resetInstallationAdmissionForTests();
    resetPlatformFundingForTests();
  });
  const events: string[] = [];
  const feeRuns: string[] = [];
  const creditBacks: Array<{ run: RunRef; reason: CreditBackReason }> = [];
  const statusesAtCreditBack: Array<string | undefined> = [];
  let occurrenceId: string | undefined;
  const messages: Array<{ text: string; blocks: Array<Record<string, unknown>> }> = [];
  if (input.port !== false) {
    configurePlatformFunding({
      ...EVERY_PROVIDER_FUNDED,
      ...NO_RUN_FEES,
      funding: async () => 'customer',
      admit: async () => 'admitted',
      charge: async () => {},
      postFee: async (post) => {
        events.push(`fee:${post.tier}`);
        feeRuns.push(post.runId);
        return { kind: input.fee ?? 'posted' };
      },
      creditBack: async (run, reason) => {
        events.push(`credit-back:${reason}`);
        creditBacks.push({ run, reason });
        statusesAtCreditBack.push((await store.getRun(occurrenceId!))?.status);
        return { kind: 'credited', usageMicros: 90_000 as UsageMicros };
      },
    });
  }
  const client = {
    chat: {
      postMessage: async (message: { text?: string; blocks?: Array<Record<string, unknown>> }) => {
        events.push('slack-post');
        if (suffix === 'subscription_refused') assert.equal((message as { channel?: string }).channel, 'C_TEST');
        messages.push({ text: message.text ?? '', blocks: message.blocks ?? [] });
        if (input.rejection === 'unknown') throw new Error('socket hang up');
        if (input.rejection) throw { data: { ok: false, error: input.rejection } };
        return { ok: true, channel: 'C_TEST', ts: '1785153600.000000' };
      },
    },
  } as unknown as WebClient;
  const fixture = await admittedFixture(store, suffix);
  occurrenceId = fixture.run.id;
  const clock = { at: NOW + 1 };
  const base = dependencies();
  const env = input.env ?? scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: `inst_${suffix}` });
  const deps = {
    ...base,
    now: () => clock.at,
    resolveAccess: async (...args: Parameters<typeof base.resolveAccess>) => ({ ...await base.resolveAccess(...args), client }),
    ...(input.platformFunded
      ? {
          resolveCredential: async () => ({
            credentialRefId: platformCredentialRefId('anthropic'), version: 1, providerId: 'anthropic',
            sourceKind: 'platform' as const, label: 'Chickpea', scopeLabel: null, unknownRotation: false,
          }),
        }
      : {}),
    ...(input.accessChanged
      ? {
          preparePrompt: async (...args: Parameters<typeof base.preparePrompt>) => ({
            ...await base.preparePrompt(...args), validateMemoryLease: async () => false,
          }),
        }
      : {}),
    handle: input.handle?.(clock) ?? fakeHandle({ reply: successfulReply() }),
    ...(input.usage ? { usageRecordingEnabled: true, usageStore: input.usage } : {}),
  };
  const occurrence = { env, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt };
  if (input.deadlinePassesBeforeReattach) {
    assert.equal(await executeRoutineOccurrence(occurrence, deps), 'resumable');
    clock.at = NOW + 120_000;
  }
  for (const at of input.waits ?? []) {
    assert.equal(await executeRoutineOccurrence(occurrence, deps), 'resumable');
    clock.at = at;
  }
  assert.equal(await executeRoutineOccurrence(occurrence, deps), 'completed');
  return { run: await store.getRun(fixture.run.id), events, feeRuns, creditBacks, statusesAtCreditBack, messages };
}

/** A handle whose read reports what the Agent did, then ends as told. */
function readingHandle(read: (options?: { onEvent?: (event: never) => void }) => Promise<AgentReply>): AgentInstanceHandle {
  return { ...fakeHandle({}), read: async (_receipt, options) => read(options) };
}

function routineFooter(message: { blocks: Array<Record<string, unknown>> } | undefined): string[] | undefined {
  return message?.blocks
    .flatMap((block) => block.type === 'context' ? block.elements as Array<{ text?: string }> : [])
    .map((element) => String(element.text))
    .find((text) => text.includes('Scheduled'))
    ?.split(' | ');
}

test('a delivered scheduled result posts its task row, then a footer that says nothing of what it used', async (t) => {
  for (const platformFunded of [false, true]) {
    const delivered = await scheduledRunSettlement(t, `delivered_${platformFunded}`, { platformFunded });
    assert.equal(delivered.run?.status, 'succeeded');
    assert.deepEqual(delivered.events, ['fee:task', 'slack-post']);
    assert.deepEqual(routineFooter(delivered.messages[0]), ['Chickpea', 'anthropic/claude-sonnet-4-6', 'Scheduled']);
  }
});

test('a routine attempt\'s usage measurement keeps the run key its task fee and credit-back used', async (t) => {
  const usage = new SqliteUsageStore(':memory:');
  t.after(() => usage.close());
  const delivered = await scheduledRunSettlement(t, 'keyed_delivered', { platformFunded: true, usage });
  const failed = await scheduledRunSettlement(t, 'keyed_failed', {
    platformFunded: true, usage, handle: () => fakeHandle({ readError: PROVIDER_FAILED() }),
  });
  const measuredKey = async (occurrenceId: string) =>
    (await usage.getOperation(occurrenceId))?.measurements.map((measurement) => measurement.billingRunId);
  assert.deepEqual(delivered.feeRuns, ['submission_test']);
  assert.deepEqual(await measuredKey(delivered.run!.id), delivered.feeRuns);
  assert.deepEqual(failed.creditBacks.map((credit) => credit.run.runId), ['submission_test']);
  assert.deepEqual(await measuredKey(failed.run!.id), failed.creditBacks.map((credit) => credit.run.runId));
});

test('a platform-funded scheduled run that failed as a whole is credited back, and its notice says so', async (t) => {
  const { run, creditBacks, statusesAtCreditBack, messages } = await scheduledRunSettlement(t, 'failed_platform', {
    platformFunded: true, handle: () => fakeHandle({ readError: PROVIDER_FAILED() }),
  });
  assert.deepEqual([run?.status, run?.failureClass], ['failed', 'tool_failed']);
  assert.deepEqual(creditBacks, [{ run: { installationId: 'inst_failed_platform', runId: 'submission_test' }, reason: 'provider' }]);
  assert.deepEqual(statusesAtCreditBack, ['running'], 'credited back before the run turns failed, so a crash retries it');
  assert.equal(messages.length, 1);
  assert.ok(messages[0]!.text.includes(`${run?.publicError} ${CREDITED_BACK}`), messages[0]!.text);
  assert.equal(run?.publicError?.includes(CREDITED_BACK), false, 'the stored error stays as it was');
  assert.equal(JSON.stringify(messages).includes('used $'), false);
});

test('an own-key scheduled run that failed as a whole is not credited back', async (t) => {
  const { run, creditBacks, messages } = await scheduledRunSettlement(t, 'failed_own_key', {
    handle: () => fakeHandle({ readError: PROVIDER_FAILED() }),
  });
  assert.deepEqual([run?.status, run?.failureClass], ['failed', 'tool_failed']);
  assert.deepEqual(creditBacks, []);
  assert.equal(JSON.stringify(messages).includes(CREDITED_BACK), false);
});

test('an own-key scheduled run that ran past its deadline after a tool call is credited back as a timeout', async (t) => {
  const { run, creditBacks, messages } = await scheduledRunSettlement(t, 'deadline_live', {
    handle: (clock) => readingHandle(async (options) => {
      options?.onEvent?.(TOOL_CALL);
      clock.at = NOW + 120_000;
      throw new DOMException('The read timed out.', 'TimeoutError');
    }),
  });
  assert.deepEqual([run?.status, run?.failureClass], ['failed', 'unknown_external_outcome']);
  assert.deepEqual(creditBacks, [{ run: { installationId: 'inst_deadline_live', runId: 'submission_test' }, reason: 'timeout' }]);
  assert.ok(messages.some(({ text }) => text.includes(CREDITED_BACK)));
});

test('a dispatched scheduled run whose deadline passes before it reattaches is credited back as a timeout', async (t) => {
  const { run, creditBacks, statusesAtCreditBack, messages } = await scheduledRunSettlement(t, 'deadline_reattach', {
    deadlinePassesBeforeReattach: true,
    handle: (clock) => readingHandle(async () => {
      if (clock.at < NOW + 120_000) throw new DOMException('The read timed out.', 'TimeoutError');
      throw new Error('reattached after the deadline');
    }),
  });
  assert.deepEqual([run?.status, run?.failureClass], ['failed', 'deadline_exceeded']);
  assert.deepEqual(creditBacks, [{ run: { installationId: 'inst_deadline_reattach', runId: 'submission_test' }, reason: 'timeout' }]);
  assert.deepEqual(statusesAtCreditBack, ['running'], 'credited back before the run turns failed, so a crash retries it');
  assert.equal(messages.length, 1);
  assert.match(messages[0]!.text, /timed out before it finished\. If this keeps happening, try shortening the task/);
  assert.doesNotMatch(messages[0]!.text, /Nothing is needed from you/);
  assert.ok(messages[0]!.text.includes(CREDITED_BACK), messages[0]!.text);
});

test('a scheduled run that ran out of usage, before or after a tool call, is not credited back', async (t) => {
  const before = await scheduledRunSettlement(t, 'usage_before_tool', {
    platformFunded: true, handle: () => fakeHandle({ readError: OUT_OF_USAGE() }),
  });
  assert.deepEqual([before.run?.status, before.run?.failureClass], ['failed', 'spend_limited']);
  const after = await scheduledRunSettlement(t, 'usage_after_tool', {
    platformFunded: true,
    handle: () => readingHandle(async (options) => { options?.onEvent?.(TOOL_CALL); throw OUT_OF_USAGE(); }),
  });
  assert.deepEqual([after.run?.status, after.run?.failureClass], ['failed', 'unknown_external_outcome']);
  for (const { creditBacks, messages } of [before, after]) {
    assert.deepEqual(creditBacks, []);
    assert.equal(JSON.stringify(messages).includes(CREDITED_BACK), false);
  }
});

test('a standalone subscription refusal posts one generic failure in the schedule destination', async t => {
  const { ModelAccessError } = await import('../src/config/model-access.ts');
  const { run, messages } = await scheduledRunSettlement(t, 'subscription_refused', {
    port: false, env: {}, handle: () => fakeHandle({
      readError: new ModelAccessError('scope_missing', 'Scheduled runs cannot use subscription funding.'),
    }),
  });
  assert.deepEqual([run?.status, run?.failureClass], ['failed', 'tool_failed']);
  assert.equal(messages.length, 1);
  assert.match(JSON.stringify(messages), /The routine could not complete safely/);
  assert.doesNotMatch(JSON.stringify(messages), /subscription funding/);
});

test('a scheduled run whose request outgrew the model says so', async t => {
  const { run, messages } = await scheduledRunSettlement(t, 'context_too_long', {
    port: false, env: {}, handle: () => fakeHandle({ readError: new AgentRunError({
      outcome: 'failed', submissionId: 'submission_test',
      cause: { type: 'operation_failed', message: 'dispatch(submission_test) failed: The model request failed. (request_too_large)' },
    }) }),
  });
  assert.deepEqual([run?.status, run?.failureClass], ['failed', 'tool_failed']);
  assert.match(String(run?.publicError), /^This run turned up more than the selected model can read at once\./);
  assert.match(JSON.stringify(messages), /Ask for less in each run, or choose another model\./);
});

test('a scheduled run gets the out-of-usage notice only for a hosted installation\'s credits refusal', async (t) => {
  const ordinary = ['failed', 'tool_failed', 'The routine could not complete safely.'];
  const cases = [
    ['standalone_provider_text', { port: false, env: {} }, PROVIDER_CREDITS_TEXT, ordinary],
    ['standalone_refusal_text', { port: false, env: {} }, OUT_OF_USAGE, ordinary],
    ['hosted_provider_text', {}, PROVIDER_CREDITS_TEXT, ordinary],
    ['hosted_flue_refusal', {}, OUT_OF_USAGE, ['failed', 'spend_limited', CREDITS_EXHAUSTED_TEXT]],
    ['hosted_refusal', {}, () => new CreditsExhaustedError({ kind: 'top_up_limit', limitCents: 5_000 }),
      ['failed', 'spend_limited', CREDITS_EXHAUSTED_TEXT]],
  ] as const;
  for (const [suffix, setup, error, expected] of cases) {
    const { run, messages } = await scheduledRunSettlement(t, suffix, {
      ...setup, handle: () => fakeHandle({ readError: error() }),
    });
    assert.deepEqual([run?.status, run?.failureClass, run?.publicError], expected, suffix);
    const notice = JSON.stringify(messages);
    assert.equal(notice.includes('because this workspace is out of usage'), expected[1] === 'spend_limited', suffix);
    assert.equal(notice.includes('Execution fixture is paused'), expected[1] === 'spend_limited', suffix);
    assert.equal(notice.includes('$50'), false, 'the channel is told no amount');
  }
});

test('a scheduled run at a daily limit fails spend-limited with its scope\'s notice in UTC, only when hosted', async (t) => {
  const limit = { scope: 'workspace', resumesAt: Date.UTC(2026, 10, 5) } as const;
  const notice = 'This workspace has reached its daily trial limit. ' +
    'Chickpea resumes Nov 5, 2026 at 00:00 UTC, or an Owner can choose a plan to continue now.';
  assert.equal(dailyLimitText(limit, 'utc'), notice);
  const fleetNotice = 'Chickpea has paused trial usage for now. ' +
    'It resumes Nov 5, 2026 at 00:00 UTC, or an Owner can choose a plan to continue now.';
  const dailyLimit = () => new AgentRunError({
    outcome: 'failed',
    submissionId: 'submission_test',
    cause: { type: 'operation_failed', message: `dispatch(submission_test) failed: ${new DailyLimitError(limit).message}` },
  });
  const cases = [
    ['standalone_daily_limit_text', { port: false, env: {} }, dailyLimit,
      ['failed', 'tool_failed', 'The routine could not complete safely.']],
    ['hosted_flue_daily_limit', {}, dailyLimit, ['failed', 'spend_limited', notice]],
    ['hosted_daily_limit', {}, () => new DailyLimitError(limit), ['failed', 'spend_limited', notice]],
    ['hosted_fleet_limit', {}, () => new DailyLimitError({ ...limit, scope: 'fleet' }),
      ['failed', 'spend_limited', fleetNotice]],
  ] as const;
  const shown = {
    standalone_daily_limit_text: 'The routine could not complete safely.',
    hosted_flue_daily_limit: "because this workspace reached today's free trial limit. It runs again on schedule after the limit resets.",
    hosted_daily_limit: "because this workspace reached today's free trial limit.",
    hosted_fleet_limit: 'because Chickpea has paused free trial usage for now. It runs again on schedule once trials resume.',
  };
  for (const [suffix, setup, error, expected] of cases) {
    const { run, messages, creditBacks } = await scheduledRunSettlement(t, suffix, {
      ...setup, handle: () => fakeHandle({ readError: error() }),
    });
    assert.deepEqual([run?.status, run?.failureClass, run?.publicError], expected, suffix);
    assert.ok(JSON.stringify(messages).includes(shown[suffix]), suffix);
    assert.equal(JSON.stringify(messages).includes('trial'), expected[1] === 'spend_limited', suffix);
    assert.equal(JSON.stringify(messages).includes('out of usage'), false, suffix);
    assert.deepEqual(creditBacks, [], suffix);
  }
});

test('a scheduled run whose channel access changed after a tool call withholds its result and is not credited back', async (t) => {
  const { run, creditBacks, messages } = await scheduledRunSettlement(t, 'access_changed', {
    platformFunded: true,
    accessChanged: true,
    handle: () => readingHandle(async (options) => { options?.onEvent?.(TOOL_CALL); return successfulReply(); }),
  });
  assert.deepEqual([run?.status, run?.failureClass], ['failed', 'access_denied']);
  assert.equal(messages.some(({ text }) => text.includes('Routine result')), false, 'the result is withheld');
  assert.deepEqual(creditBacks, []);
  assert.equal(JSON.stringify(messages).includes(CREDITED_BACK), false);
});

test('a platform-funded scheduled run that called a tool and then failed as a whole is not credited back', async (t) => {
  const { run, creditBacks, messages } = await scheduledRunSettlement(t, 'failed_after_tool', {
    platformFunded: true,
    handle: () => readingHandle(async (options) => { options?.onEvent?.(TOOL_CALL); throw PROVIDER_FAILED(); }),
  });
  assert.deepEqual([run?.status, run?.failureClass, run?.toolCallCount], ['failed', 'unknown_external_outcome', 1]);
  assert.deepEqual(creditBacks, []);
  assert.equal(JSON.stringify(messages).includes(CREDITED_BACK), false);
});

test('a platform-funded scheduled run that ended without a valid result is credited back only if it called no tool', async (t) => {
  const noResult = { ...successfulReply(), data: {} };
  const quiet = await scheduledRunSettlement(t, 'no_result', {
    platformFunded: true, handle: () => readingHandle(async () => noResult),
  });
  assert.deepEqual([quiet.run?.status, quiet.run?.failureClass], ['failed', 'result_invalid']);
  assert.deepEqual(quiet.creditBacks, [{ run: { installationId: 'inst_no_result', runId: 'submission_test' }, reason: 'provider' }]);

  const afterTool = await scheduledRunSettlement(t, 'no_result_after_tool', {
    platformFunded: true,
    handle: () => readingHandle(async (options) => { options?.onEvent?.(TOOL_CALL); return noResult; }),
  });
  assert.deepEqual([afterTool.run?.status, afterTool.run?.failureClass, afterTool.run?.toolCallCount],
    ['failed', 'unknown_external_outcome', 1]);
  assert.deepEqual(afterTool.creditBacks, []);
  assert.equal(JSON.stringify(afterTool.messages).includes(CREDITED_BACK), false);
});

test('a scheduled run whose task row is refused delivers and is not credited back', async (t) => {
  const { run, creditBacks, messages } = await scheduledRunSettlement(t, 'task_refused', { platformFunded: true, fee: 'refused' });
  assert.deepEqual([run?.status, run?.failureClass], ['succeeded', null]);
  assert.deepEqual(creditBacks, []);
  assert.equal(JSON.stringify(messages).includes(CREDITED_BACK), false);
});

test('a routine out of usage posts one notice for the pause, edits it at its next good run, and is never paused for it', async (t) => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  resetInstallationAdmissionForTests();
  resetPlatformFundingForTests();
  configureInstallationAdmission(async () => 'admitted');
  configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer', admit: async () => 'admitted', charge: async () => {} });
  t.after(() => {
    store.close();
    resetInstallationAdmissionForTests();
    resetPlatformFundingForTests();
  });
  const posts: Array<{ text?: string; thread_ts?: string }> = [];
  const updates: Array<{ channel: string; ts: string; text: string }> = [];
  let refuseNextPost = false;
  const client = {
    chat: {
      postMessage: async (message: { text?: string; thread_ts?: string }) => {
        if (refuseNextPost) {
          refuseNextPost = false;
          throw { data: { ok: false, error: 'not_in_channel' } };
        }
        posts.push(message);
        return { ok: true, channel: 'C_TEST', ts: `178515360${posts.length}.000000` };
      },
      update: async (message: { channel: string; ts: string; text: string }) => {
        updates.push(message);
        return { ok: true };
      },
    },
  } as unknown as WebClient;
  const fixture = await admittedFixture(store, 'pause_notice', async (routine) => {
    for (let index = 0; index < 11; index += 1) {
      await store.createOccurrence({
        runId: `rrun_pause_notice_later_${index}`, idempotencyKey: `run:pause_notice:later:${index}`,
        routineId: routine.id, routineVersion: 1, scheduledFor: NOW + 3_600_000 + index, triggerSource: 'schedule',
        queuedAt: NOW, deadlineAt: NOW + 7_200_000,
      });
      await (store as unknown as Pick<RoutineStoreLogic, 'cancelPendingWork'>)
        .cancelPendingWork(NOW, { failureClass: null, publicError: null, skipReason: 'operator_restore' });
    }
  });
  const env = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: 'inst_pause_notice' });
  const base = dependencies();
  const record = await threadRecord(t);
  const noticeRows = async () => (await record.listSlackPublicContext('T_TEST', 'C_TEST', '1785153601.000000'))
    .map(({ messageTs, role, agentId, text }) => ({ messageTs, role, agentId, text }));
  const occurrence = async (index: number, handle: AgentInstanceHandle) => {
    let { run, attempt } = fixture;
    if (index > 0) {
      run = await store.createOccurrence({
        runId: `rrun_pause_notice_${index}`, idempotencyKey: `run:pause_notice:${index}`, routineId: fixture.routine.id,
        routineVersion: 1, scheduledFor: NOW + index * 60_000, triggerSource: 'schedule', queuedAt: NOW,
        deadlineAt: NOW + 600_000,
      });
      attempt = await store.startAdmissionAttempt({
        occurrenceId: run.id, owner: 'heartbeat', invokeStartedAt: NOW, leaseUntil: NOW + 30_000,
      });
    }
    assert.equal(await executeRoutineOccurrence({ env, store, occurrenceId: run.id, attempt: attempt.attempt }, {
      ...base,
      resolveAccess: async (...args: Parameters<typeof base.resolveAccess>) => ({ ...await base.resolveAccess(...args), client }),
      handle,
      threadRecord: record,
    }), 'completed');
  };

  for (const index of [0, 1, 2]) await occurrence(index, fakeHandle({ readError: OUT_OF_USAGE() }));
  assert.equal(posts.length, 1, 'only the pause\'s first skipped run posts, though skipped later runs sort before it');
  assert.match(posts[0]!.text ?? '', /^⏸️ Execution fixture is paused\n/);
  assert.match(posts[0]!.text ?? '', /It didn't run at \d{1,2}:\d{2} [AP]M UTC because this workspace is out of usage\./);
  assert.match(posts[0]!.text ?? '', /Until then I'll skip runs without posting again\./);
  const routine = await store.getRoutine(fixture.routine.id);
  assert.deepEqual([routine?.state, routine?.consecutiveFailures], ['active', 0], 'running out of usage never pauses a routine');
  const [paused] = await noticeRows();
  assert.deepEqual([paused?.role, paused?.agentId], ['agent', 'agent_default'], 'the notice is the Agent\'s own message');
  assert.match(paused?.text ?? '', /^⏸️ \*\*Execution fixture is paused\*\*\n/);

  await occurrence(3, fakeHandle({ reply: successfulReply() }));
  assert.equal(posts.length, 2);
  assert.match(posts[1]!.text ?? '', /Routine result/);
  assert.equal(posts[1]!.thread_ts, undefined, 'a result never replies under the pause\'s notice');
  assert.equal(updates.length, 1);
  assert.deepEqual([updates[0]!.channel, updates[0]!.ts], ['C_TEST', '1785153601.000000'], 'the pause\'s notice is edited');
  assert.match(updates[0]!.text, /^▶️ Execution fixture is back on\n/);
  assert.match(updates[0]!.text, /It skipped 3 runs and ran again /);
  const edited = await noticeRows();
  assert.equal(edited.length, 1, 'the edit replaces the notice\'s row');
  assert.deepEqual([edited[0]?.role, edited[0]?.agentId], ['agent', 'agent_default']);
  assert.match(edited[0]?.text ?? '', /^▶️ \*\*Execution fixture is back on\*\*\n\nIt skipped 3 runs and ran again /);

  await occurrence(4, fakeHandle({ reply: successfulReply() }));
  assert.equal(updates.length, 1, 'a later good run edits nothing');
  refuseNextPost = true;
  await occurrence(5, fakeHandle({ readError: OUT_OF_USAGE() }));
  assert.equal(posts.length, 3, 'a new pause\'s notice that Slack refused');
  await occurrence(6, fakeHandle({ readError: OUT_OF_USAGE() }));
  assert.equal(posts.length, 4, 'is posted by the pause\'s next skipped run');
  assert.match(posts[3]!.text ?? '', /is paused/);
  await occurrence(7, fakeHandle({ readError: OUT_OF_USAGE() }));
  assert.equal(posts.length, 4);
});

/** The thread record on the chickpea-v1 contract, which a Slack turn's replies go in. */
async function threadRecord(t: TestContext): Promise<SqliteConfigStore> {
  const record = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [createDemoStarterAgent()] });
  t.after(() => record.close());
  await record.ensureWorkspaceInstallation({ workspaceId: 'T_TEST', transportMode: 'gateway' });
  return record;
}

/** A routine fixture whose run posts `ts` through `client`, recorded in `record`. */
async function postingRun(t: TestContext, suffix: string, destination: RoutineDestination, record: SqliteConfigStore) {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  t.after(() => store.close());
  const fixture = await admittedFixture(store, suffix, undefined, undefined, undefined, destination);
  const posts: Array<{ thread_ts?: string; text?: string }> = [];
  const client = {
    chat: {
      postMessage: async (message: { thread_ts?: string; text?: string }) => {
        posts.push(message);
        return { ok: true, channel: 'C_TEST', ts: `17851536${posts.length}0.000100` };
      },
    },
  } as unknown as WebClient;
  const base = dependencies();
  const execute = (handle: AgentInstanceHandle, routines: RoutineStore = store) => executeRoutineOccurrence(
    { env: {}, store: routines, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt },
    {
      ...base,
      resolveAccess: async (...args: Parameters<typeof base.resolveAccess>) => ({ ...await base.resolveAccess(...args), client }),
      handle,
      threadRecord: record,
    },
  );
  return { store, fixture, posts, execute };
}

const SCHEDULE_THREAD = '1785100000.000100';

test('a reply where a run posted reads the run\'s result as the Agent\'s own', async (t) => {
  const record = await threadRecord(t);
  // The shared app reads a thread once a minute, and the run that just
  // posted took this minute's read. An install's own app reads Slack freely.
  const spentBudget = {
    async reserveSlackRead() { return { outcome: 'exhausted' as const, retryAt: NOW + 60_000, budgetVersion: 1 }; },
    async applySlackReadCooldown() { return { cooldownUntil: 0, budgetVersion: 1 }; },
  };
  // What each reply reads as the result, so one run shows every case that fails.
  const read: Record<string, unknown> = {};
  // In the thread the schedule was made in, and at the top of its Channel, where the result starts the thread.
  for (const [where, destination] of [
    ['thread', { kind: 'channel', channelId: 'C_TEST', threadTs: SCHEDULE_THREAD }],
    ['channel', { kind: 'channel', channelId: 'C_TEST' }],
  ] as const) {
    const run = await postingRun(t, `history_${where}`, destination, record);
    assert.equal(await run.execute(fakeHandle({ reply: successfulReply() })), 'completed');
    assert.equal(run.posts.length, 1);
    assert.equal(run.posts[0]?.thread_ts, 'threadTs' in destination ? SCHEDULE_THREAD : undefined);
    const postedTs = '1785153610.000100';
    const root = 'threadTs' in destination ? destination.threadTs : postedTs;
    const reply: NormalizedSlackTurn = {
      workspaceId: 'T_TEST',
      channelId: 'C_TEST',
      eventId: `Ev_history_${where}`,
      text: 'What did you post here, and who posted it?',
      userId: 'U_MEMBER',
      messageTs: '1785153700.000100',
      threadTs: root,
      source: 'app_mention',
      contextMode: 'thread',
    };
    // Slack's copy of the result: posted under the Agent's name, with no author user.
    const slack = {
      conversations: {
        async replies() {
          return {
            ok: true,
            messages: [
              ...(root === postedTs ? [] : [{ type: 'message', user: 'U_MEMBER', ts: root, text: 'Check this every hour' }]),
              { type: 'message', subtype: 'bot_message', bot_id: 'BCHICKPEA1', username: 'Chickpea', ts: postedTs, thread_ts: root, text: 'Routine result' },
              { type: 'message', user: 'U_MEMBER', ts: reply.messageTs, thread_ts: root, text: reply.text },
            ],
          };
        },
      },
    };
    for (const sharedAppReads of [true, false]) {
      const hydrated = await hydrateTurnSlackContext({
        client: slack as never,
        turn: reply,
        sharedAppReads,
        botUserId: 'UBOT',
        state: spentBudget,
        record,
      });
      const context = await assembleRetainedSlackContext(hydrated, reply, { store: record, agentId: 'agent_default' });
      const posted = context.messages.find((message) => message.ts === postedTs);
      const row = assembleSlackPrompt(reply, context).split('\n').find((line) => line.includes(`; ${postedTs} `));
      read[`${where}, shared app: ${sharedAppReads}`] = posted
        ? { role: posted.role, agentId: posted.agentId, text: posted.text, prompt: row?.includes(` role=agent root=${root}] `) && row.endsWith(': Routine result') }
        : 'missing';
    }
  }
  // Posted by the Agent answering the reply, not by an outside app, and the prompt says so.
  const own = { role: 'agent', agentId: 'agent_default', text: 'Routine result', prompt: true };
  assert.deepEqual(read, {
    'thread, shared app: true': own,
    'thread, shared app: false': own,
    'channel, shared app: true': own,
    'channel, shared app: false': own,
  });
});

test('Slack\'s echo of a run\'s post on the install\'s own app leaves it the Agent\'s own', async (t) => {
  const record = await threadRecord(t);
  const run = await postingRun(t, 'history_echo', { kind: 'channel', channelId: 'C_TEST', threadTs: SCHEDULE_THREAD }, record);
  assert.equal(await run.execute(fakeHandle({ reply: successfulReply() })), 'completed');
  const postedTs = '1785153610.000100';
  // Slack sends the app that posted it its own post back, under the Agent's name with no author user.
  const echo = {
    type: 'message', subtype: 'bot_message', channel: 'C_TEST', ts: postedTs, thread_ts: SCHEDULE_THREAD,
    bot_id: 'BCHICKPEA1', app_id: 'ACHICKPEA1', username: 'Chickpea', text: 'Routine result',
  };
  await recordSlackThreadEventMessage(record, 'T_TEST', echo as never, { botUserId: 'UBOT' });
  const reply: NormalizedSlackTurn = {
    workspaceId: 'T_TEST', channelId: 'C_TEST', eventId: 'Ev_history_echo',
    text: 'Did you post that yourself?', userId: 'U_MEMBER', messageTs: '1785153700.000100',
    threadTs: SCHEDULE_THREAD, source: 'app_mention', contextMode: 'thread',
  };
  const slack = {
    conversations: {
      async replies() {
        return { ok: true, messages: [
          { type: 'message', user: 'U_MEMBER', ts: SCHEDULE_THREAD, text: 'Check this every hour' },
          echo,
          { type: 'message', user: 'U_MEMBER', ts: reply.messageTs, thread_ts: SCHEDULE_THREAD, text: reply.text },
        ] };
      },
    },
  };
  const hydrated = await hydrateTurnSlackContext({
    client: slack as never, turn: reply, sharedAppReads: false, botUserId: 'UBOT', record,
  });
  const context = await assembleRetainedSlackContext(hydrated, reply, { store: record, agentId: 'agent_default' });
  const posted = context.messages.find((message) => message.ts === postedTs);
  const row = assembleSlackPrompt(reply, context).split('\n').find((line) => line.includes(`; ${postedTs} `));
  assert.deepEqual(
    { role: posted?.role, agentId: posted?.agentId, prompt: row?.includes(` role=agent root=${SCHEDULE_THREAD}] `) },
    { role: 'agent', agentId: 'agent_default', prompt: true },
  );
});

test('a run that posted and is run again writes no second row for its post', async (t) => {
  const record = await threadRecord(t);
  const run = await postingRun(t, 'history_again', { kind: 'channel', channelId: 'C_TEST', threadTs: SCHEDULE_THREAD }, record);
  // The run stops after its post, before it settles, and the heartbeat runs it again.
  let stopAfterPost = true;
  const stopping = new Proxy(run.store, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (property === 'transitionRun') {
        return async (input: Parameters<RoutineStore['transitionRun']>[0]) => {
          if (stopAfterPost && input.to === 'succeeded') {
            stopAfterPost = false;
            throw new Error('the Worker restarted');
          }
          return target.transitionRun(input);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as RoutineStore;
  const handle = fakeHandle({ reply: successfulReply() });
  await assert.rejects(run.execute(handle, stopping), /the Worker restarted/);
  assert.equal(await run.execute(handle, stopping), 'completed');
  assert.equal(await run.execute(handle, stopping), 'superseded');
  assert.equal((await run.store.getRun(run.fixture.run.id))?.status, 'succeeded');
  assert.equal(run.posts.length, 1, 'the run posted once');
  const rows = await record.listSlackPublicContext('T_TEST', 'C_TEST', SCHEDULE_THREAD);
  assert.deepEqual(rows.map(({ messageTs, role, agentId, text }) => ({ messageTs, role, agentId, text })), [
    { messageTs: '1785153610.000100', role: 'agent', agentId: 'agent_default', text: 'Routine result' },
  ]);
});

test('a run\'s "needs attention" notice is the Agent\'s own message in its thread', async (t) => {
  const record = await threadRecord(t);
  const run = await postingRun(t, 'history_notice', { kind: 'channel', channelId: 'C_TEST', threadTs: SCHEDULE_THREAD }, record);
  assert.equal(await run.execute(fakeHandle({ readError: new Error('provider down') })), 'completed');
  assert.equal(run.posts.length, 1);
  assert.match(run.posts[0]?.text ?? '', /Execution fixture[\s\S]*didn't finish/);
  const rows = await record.listSlackPublicContext('T_TEST', 'C_TEST', SCHEDULE_THREAD);
  assert.deepEqual(rows.map(({ messageTs, role, agentId }) => ({ messageTs, role, agentId })), [
    { messageTs: '1785153610.000100', role: 'agent', agentId: 'agent_default' },
  ]);
  assert.match(rows[0]!.text, /^⚠️ \*\*Execution fixture\*\*\n\n/);
});

test('when the thread record cannot take a run\'s post, the post stands and one line is logged', async (t) => {
  const record = await threadRecord(t);
  record.putSlackPublicContext = () => { throw new Error('state down'); };
  const warn = t.mock.method(console, 'warn', () => undefined);
  const run = await postingRun(t, 'history_unrecorded', { kind: 'channel', channelId: 'C_TEST', threadTs: SCHEDULE_THREAD }, record);
  assert.equal(await run.execute(fakeHandle({ reply: successfulReply() })), 'completed');
  const settled = await run.store.getRun(run.fixture.run.id);
  assert.deepEqual([settled?.status, settled?.deliveryStatus, run.posts.length], ['succeeded', 'delivered', 1]);
  assert.deepEqual(
    warn.mock.calls.map((call) => call.arguments).filter(([line]) => String(line).includes('not recorded')),
    [['[chickpea] routine post not recorded in its thread', '{"errorName":"Error"}']],
  );
});

test('a result Slack could not take is credited back only when Slack refused it for load', async (t) => {
  // A rate limit retries delivery until its claims run out; a lost connection
  // waits to read the post back until its window ends; a refusal fails at once.
  const cases = [
    ['ratelimited', 'slack_rate_limited', 'chickpea', [NOW + 1, NOW + 1]],
    ['channel_not_found', 'channel_destination_unavailable', undefined, []],
    ['unknown', 'delivery_unknown', undefined, [NOW + 10 * 60_000]],
  ] as const;
  for (const [rejection, failureClass, reason, waits] of cases) {
    const { run, creditBacks, messages } = await scheduledRunSettlement(t, `undelivered_${failureClass}`, {
      platformFunded: true, rejection, waits: [...waits],
    });
    assert.deepEqual([run?.status, run?.failureClass], ['failed', failureClass], rejection);
    assert.deepEqual(creditBacks.map((call) => call.reason), reason ? [reason] : [], rejection);
    assert.equal(JSON.stringify(messages).includes(CREDITED_BACK), false, 'nothing posted says so');
  }
});

test('a private schedule whose thread can no longer take its result is not credited back', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-direct-thread-credit-'));
  const path = join(dir, 'state.db');
  const store = new SqliteRoutineStore(path, () => NOW);
  const configStore = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
  resetInstallationAdmissionForTests();
  configureInstallationAdmission(async () => 'admitted');
  const creditBacks: CreditBackReason[] = [];
  configurePlatformFunding({
    ...EVERY_PROVIDER_FUNDED,
    ...NO_RUN_FEES,
    funding: async () => 'customer',
    admit: async () => 'admitted',
    charge: async () => {},
    creditBack: async (_run, reason) => {
      creditBacks.push(reason);
      return { kind: 'credited', usageMicros: 90_000 as UsageMicros };
    },
  });
  t.after(() => {
    configStore.close();
    store.close();
    resetInstallationAdmissionForTests();
    resetPlatformFundingForTests();
    rmSync(dir, { recursive: true, force: true });
  });
  const destination = {
    kind: 'direct_thread' as const,
    conversationId: 'D_DIRECT',
    threadTs: '1787853827.722389',
    ownerMembershipId: 'membership_direct',
  };
  await configStore.createAgent({
    id: 'agent_direct', name: 'Direct Agent', instructions: 'Run private work.', enabled: true,
    lifecycle: 'active', creatorMembershipId: destination.ownerMembershipId,
    editPolicy: 'creator_and_admins', model: config.model,
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  const pending = await store.save({
    actorId: 'U_DIRECT', actorClass: 'member', workspaceId: 'T_TEST',
    channelId: destination.conversationId, destination,
    draft: {
      action: 'create', routineId: 'routine_direct_credit',
      definition: {
        name: 'Direct fixture', description: '', taskText: 'Inspect current state.',
        triggerKind: 'schedule', scheduleInput: '0 * * * *',
        scheduleJson: JSON.stringify({ version: 1, kind: 'cron', expression: '0 * * * *' }),
        timezone: 'UTC', outputPolicy: 'post', authorityMode: 'live_direct_member_v1',
      },
      nextRunAt: NOW, projectedDailyStarts: 1,
      reservations: [{ windowStart: NOW, count: 1 }],
    },
    idempotencyKey: 'create:direct-credit', sourceVisibility: 'private',
  });
  const digest = routineDestinationBindingDigest(pending.id, pending.workspaceId, destination);
  const reference = await configStore.putAgentScheduleReference({
    boundRoutineVersion: pending.authorityBindingVersion ?? pending.version,
    scheduleId: pending.id, agentId: 'agent_direct', workspaceId: pending.workspaceId,
    channelId: destination.conversationId, destinationKind: 'direct_thread',
    destinationBindingDigest: digest, createdByMembershipId: destination.ownerMembershipId,
    runsAsMembershipId: destination.ownerMembershipId,
    authorityReceiptId: 'receipt_direct', requiredConnectionAccountIds: [], state: 'active',
  });
  const routine = await store.activateDirectRoutine({
    routineId: pending.id, expectedVersion: pending.version,
    expectedReferenceRevision: reference.revision, destinationBindingDigest: digest,
  });
  const run = await store.createOccurrence({
    runId: 'rrun_direct_credit', idempotencyKey: 'run:direct-credit',
    routineId: routine.id, routineVersion: routine.version, scheduledFor: NOW,
    triggerSource: 'schedule', queuedAt: NOW, deadlineAt: NOW + 60_000,
  });
  const attempt = await store.startAdmissionAttempt({
    occurrenceId: run.id, owner: 'heartbeat', invokeStartedAt: NOW, leaseUntil: NOW + 30_000,
  });
  const client = {
    conversations: { open: async () => ({ ok: true, channel: { id: destination.conversationId, is_im: true } }) },
    chat: {
      postMessage: async (input: Record<string, unknown>) => {
        if ('thread_ts' in input) throw { data: { error: 'cannot_reply_to_message' } };
        return { ok: true, channel: destination.conversationId, ts: '1787853828.000100' };
      },
    },
  };
  await executeRoutineOccurrence({
    env: scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: 'inst_direct_credit' }),
    store, occurrenceId: run.id, attempt: attempt.attempt,
  }, {
    ...dependencies(),
    resolveCredential: async () => ({
      credentialRefId: platformCredentialRefId('anthropic'), version: 1, providerId: 'anthropic',
      sourceKind: 'platform' as const, label: 'Chickpea', scopeLabel: null, unknownRotation: false,
    }),
    resolveAccess: async () => ({
      config: {
        ...config,
        channelId: destination.conversationId,
        agentId: 'agent_direct',
        agent: { ...config.agent, id: 'agent_direct', name: 'Direct Agent' },
      },
      accessHash: 'a'.repeat(64),
      botToken: 'xoxb-test',
      botUserId: 'UBOT',
      actorSlackUserId: 'U_DIRECT',
      actorMembershipId: destination.ownerMembershipId,
      authorityReceiptId: 'receipt_direct',
      client: client as never,
    }),
    handle: fakeHandle({ reply: successfulReply() }),
  });
  assert.equal((await store.getRun(run.id))?.failureClass, 'direct_thread_unavailable');
  assert.deepEqual(creditBacks, []);
});

test('standalone, and hosted with no port, a scheduled run asks the host nothing and posts what it posted before', async (t) => {
  const standalone = await scheduledRunSettlement(t, 'settle_standalone', { env: {} });
  resetPlatformFundingForTests();
  const standaloneNoPort = await scheduledRunSettlement(t, 'settle_standalone', { env: {}, port: false });
  assert.deepEqual(standalone.events, ['slack-post']);
  assert.deepEqual(standalone.messages, standaloneNoPort.messages);
  assert.deepEqual(routineFooter(standalone.messages[0]), ['Chickpea', 'anthropic/claude-sonnet-4-6', 'Scheduled']);

  const failed = await scheduledRunSettlement(t, 'settle_standalone_failed', {
    env: {}, platformFunded: true, handle: () => fakeHandle({ readError: PROVIDER_FAILED() }),
  });
  assert.deepEqual(failed.creditBacks, []);
  assert.equal(JSON.stringify(failed.messages).includes(CREDITED_BACK), false);

  const portless = await scheduledRunSettlement(t, 'settle_portless', { port: false });
  assert.deepEqual(portless.events, ['slack-post']);
  assert.deepEqual(routineFooter(portless.messages[0]), ['Chickpea', 'anthropic/claude-sonnet-4-6', 'Scheduled']);
});

test('a scheduled run refused for credits after a tool call still pauses for its unknown outcome', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  try {
    const fixture = await admittedFixture(store, 'credits_after_tool');
    const refused = new AgentRunError({
      outcome: 'failed',
      submissionId: 'submission_test',
      cause: { type: 'operation_failed', message: 'dispatch(submission_test) failed: This installation is out of Chickpea credits (credits_exhausted).' },
    });
    const handle: AgentInstanceHandle = {
      ...fakeHandle({}),
      async read(_receipt, options) {
        options?.onEvent?.({ type: 'tool-input', toolName: 'post_message', toolCallId: 'call_post' } as never);
        throw refused;
      },
    };
    await executeRoutineOccurrence({ env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt },
      { ...dependencies([]), handle });
    const failed = await store.getRun(fixture.run.id);
    assert.deepEqual([failed?.status, failed?.failureClass], ['failed', 'unknown_external_outcome']);
    assert.equal((await store.getRoutine(fixture.run.routineId))?.state, 'paused');
  } finally { store.close(); }
});

test('a routine settlement keeps one-hour cache writes, so its Usage estimate stays partial', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  const usage = new SqliteUsageStore(':memory:');
  try {
    const runs: Record<string, string> = {};
    for (const [suffix, cacheWrite1h] of [['short_cache', undefined], ['long_cache', 10]] as const) {
      const fixture = await admittedFixture(store, suffix);
      runs[suffix] = fixture.run.id;
      const reply = { ...successfulReply(),
        data: { [ROUTINE_RESULT_DATA_NAME]: [{ outcome: 'no_op', message: '' }] },
        metadata: { chickpea: { schemaVersion: 1, requestedModel: 'anthropic/claude-haiku-4-5',
          usage: { input: 3, output: 45, cacheRead: 4482, cacheWrite: 10, totalTokens: 4540,
            ...(cacheWrite1h ? { cacheWrite1h } : {}) } } },
      };
      await executeRoutineOccurrence({ env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt },
        { ...dependencies([]), usageRecordingEnabled: true, usageStore: usage, handle: fakeHandle({ reply }) });
    }
    const settlement = (await store.getRun(runs.long_cache!))?.flueAgentSettlement;
    assert.equal(settlement?.outcome === 'completed' ? settlement.result.usage.cacheWrite1hTokens : undefined, 10);
    const estimate = async (suffix: string) => {
      const measurement = (await usage.getOperation(runs[suffix]!))?.measurements[0];
      return [measurement?.estimateCompleteness, measurement?.priceUnknownReason];
    };
    // Nothing prices this model on the fixture's date; one-hour writes still read as partial.
    assert.deepEqual(await estimate('short_cache'), ['unknown', 'price_unknown']);
    assert.deepEqual(await estimate('long_cache'), ['partial', 'pricing_dimension_unknown']);
  } finally {
    usage.close();
    store.close();
  }
});

test('the routine envelope freezes the image capability its Agent role resolves', async () => {
  const roleReader = (modelId?: string) => ({
    async getWorkspaceModelRole(workspaceId: string, role: NonChatModelRole) {
      return modelId
        ? { workspaceId, role, modelId, revision: 1, createdAt: NOW, updatedAt: NOW }
        : undefined;
    },
    async getAgentModelRole() {
      return undefined;
    },
  });
  const freeze = async (suffix: string, modelId?: string) => {
    const store = new SqliteRoutineStore(':memory:', () => NOW);
    try {
      const fixture = await admittedFixture(store, suffix);
      await executeRoutineOccurrence(
        { env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt },
        { ...dependencies([]), handle: fakeHandle({}), modelRoleReader: roleReader(modelId) },
      );
      const envelope = (await store.getRun(fixture.run.id))?.flueAgentEnvelope;
      return parseRoutineExecutionInitialData(envelope?.initialData).runtimePlan;
    } finally { store.close(); }
  };

  await withEnv({ OPENAI_API_KEY: 'sk-image-role-routine' }, async () => {
    const unset = await freeze('image_role_unset');
    assert.deepEqual(unset.imageCapability, {
      role: 'image', filled: false, acceptsImageInput: false,
    });

    const filled = await freeze('image_role_filled', 'openai/gpt-image-2.5-flare');
    assert.deepEqual(filled.imageCapability, {
      role: 'image', filled: true, acceptsImageInput: true,
    });
    assert.notEqual(filled.harnessRevision, unset.harnessRevision);
  });
});

test('live access and a frozen app checkpoint precede Flue dispatch', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  const events: string[] = [];
  const productEvents: unknown[] = [];
  const dispatches: unknown[] = [];
  try {
    const fixture = await admittedFixture(store, 'order');
    await executeRoutineOccurrence({
      env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, {
      ...dependencies(events),
      handle: fakeHandle({ events, dispatches }),
      productTelemetry: { capture: (event: ProductTelemetryEventInput) => productEvents.push(event) },
    });

    assert.deepEqual(events, ['live-access', 'model', 'dispatch', 'read']);
    const completed = await store.getRun(fixture.run.id);
    assert.equal(completed?.status, 'no_op');
    assert.deepEqual(productEvents, [{
      event: 'run_completed',
      workspaceId: 'T_TEST',
      agentId: 'agent_default',
      triggerKind: 'scheduled',
      outcome: 'no_op',
    }]);
    assert.equal(completed?.flueRunId, null);
    assert.equal(completed?.flueAgentEnvelope?.idempotencyKey, fixture.attempt.attemptId);
    const dispatched = dispatches[0] as {
      idempotencyKey: string;
      message: unknown;
    };
    assert.equal(dispatched.idempotencyKey, fixture.attempt.attemptId);
    assert.deepEqual(dispatched.message, {
      kind: 'signal',
      type: 'schedule',
      body: `Execute ${fixture.run.id}`,
      attributes: {
        routineId: fixture.routine.id,
        occurrenceId: fixture.run.id,
        workspaceId: 'T_TEST',
        conversationId: 'C_TEST',
        destinationKind: 'channel',
        ownerAgentId: 'agent_default',
        ownerMembershipId: 'legacy_membership',
        threadTs: '',
        triggerSource: 'schedule',
        scheduledFor: String(NOW),
        // The member the saved task runs as, mirrored from the prompt envelope
        // so admission can cross-check identity as well as the due time.
        actorSlackUserId: 'U_MEMBER',
      },
    });
    assert.equal(completed?.flueAgentEnvelope?.schemaVersion, 2);
    const executionInstructions = parseRoutineExecutionInitialData(completed?.flueAgentEnvelope?.initialData).runtimePlan.instructions;
    assert.match(executionInstructions, /saved occurrence is due now/);
    assert.match(executionInstructions, /not an acknowledgement that it has been scheduled/);
    assert.deepEqual(
      parseRoutineExecutionInitialData(completed?.flueAgentEnvelope?.initialData)
        .connectorUsageCorrelation,
      { operationId: fixture.run.id },
    );
    assert.equal(
      (await store.listAdmissions(fixture.run.id))[0]?.flueAgentReceipt?.submissionId,
      'submission_test',
    );
  } finally {
    store.close();
  }
});

test('an interrupted local read stays resumable and the next execution reads the saved receipt', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  const sandboxDependencies = {
    ...dependencies(),
    sandboxInstalled: () => true,
    codingWorkspaceConfigured: async () => true,
  };
  try {
    const fixture = await admittedFixture(store, 'resume');
    const interrupted = new DOMException('local reader stopped', 'AbortError');
    const first = await executeRoutineOccurrence({
      env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, { ...sandboxDependencies, handle: fakeHandle({ readError: interrupted }) });
    assert.equal(first, 'resumable');
    assert.equal((await store.getRun(fixture.run.id))?.status, 'running');

    let dispatches = 0;
    const resumed = fakeHandle({});
    resumed.dispatch = async () => { dispatches += 1; throw new Error('must not redispatch'); };
    const second = await executeRoutineOccurrence({
      env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, { ...sandboxDependencies, handle: resumed });
    assert.equal(second, 'completed');
    assert.equal(dispatches, 0);
    // The Agent opens and releases its own coding workspace; the relay never
    // touches the Sandbox Durable Object for a current plan.
    assert.equal((await store.getRun(fixture.run.id))?.status, 'no_op');
  } finally {
    store.close();
  }
});

test('a catalog refresh does not reject scheduled execution reattachment after fresh access checks', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  let catalogRevision = '0';
  let conversationChecks = 0;
  let membershipChecks = 0;
  let dispatches = 0;
  let catalogLoads = 0;
  const preparationOrder: string[] = [];
  const resolveAccess = async (run: RoutineRun, routine: RoutineDefinition) => {
    preparationOrder.push('access');
    const access = await resolveRoutineRuntimeAccess(run, routine, undefined, {
      credentials: async () => ({ botToken: 'xoxb-test', signingSecret: undefined, botUserId: 'UBOT' }),
      authTest: async () => ({
        ok: true, error: undefined, teamId: 'T_TEST', teamName: 'Test',
        botName: 'Chickpea', botUserId: 'UBOT',
      }),
      conversation: async () => {
        conversationChecks += 1;
        return {
          ok: true, error: undefined, retryAfterMs: undefined,
          channel: { id: routine.channelId, name: 'test', isPrivate: false, isMember: true },
          facts: {
            id: routine.channelId, name: 'test', private: false, archived: false,
            frozen: false, shared: false, externallyShared: false,
            organizationShared: false, pendingShared: false, member: true,
            teamId: routine.workspaceId,
          },
        };
      },
      members: async () => {
        membershipChecks += 1;
        return {
          ok: true, error: undefined, memberIds: ['U_MEMBER', 'UBOT'],
          nextCursor: undefined, retryAfterMs: undefined,
        };
      },
      config: async () => ({
        ...config,
        workspaceId: routine.workspaceId,
        channelId: routine.channelId,
        modelAttribution: {
          source: 'workspace_default' as const,
          providerId: 'anthropic',
          workspaceDefaultRevision: 2,
          catalogRevision,
        },
      }),
    });
    return catalogRevision === '0'
      ? {
          ...access,
          accessHash: access.legacyAccessHashForCatalogRevision!('0'),
        }
      : access;
  };
  try {
    const fixture = await admittedFixture(store, 'catalog_refresh_reattach');
    const first = await executeRoutineOccurrence({
      env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, {
      ...dependencies(),
      resolveAccess,
      loadCatalog: async () => {
        catalogLoads += 1;
        preparationOrder.push('catalog');
        if (catalogLoads === 2) throw new Error('transient catalog read failure');
        return { status: 'bundled', revision: 0 };
      },
      handle: fakeHandle({ readError: new DOMException('reader stopped', 'AbortError') }),
    });
    assert.equal(first, 'resumable');

    catalogRevision = '1';
    const resumed = fakeHandle({});
    resumed.dispatch = async () => {
      dispatches += 1;
      throw new Error('must not redispatch');
    };
    const second = await executeRoutineOccurrence({
      env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, {
      ...dependencies(),
      resolveAccess,
      loadCatalog: async () => {
        catalogLoads += 1;
        preparationOrder.push('catalog');
        if (catalogLoads === 2) throw new Error('transient catalog read failure');
        return { status: 'activated', revision: 1 };
      },
      handle: resumed,
    });

    assert.equal(second, 'completed');
    assert.equal((await store.getRun(fixture.run.id))?.status, 'no_op');
    assert.equal(dispatches, 0);
    assert.equal(conversationChecks, 2);
    assert.equal(membershipChecks, 2);
    assert.equal(catalogLoads, 2);
    assert.deepEqual(preparationOrder, ['catalog', 'access', 'catalog', 'access']);
  } finally {
    store.close();
  }
});

test('an unresolved initial assignment records a skip without model or Agent side effects', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  const events: string[] = [];
  try {
    const fixture = await admittedFixture(store, 'assignment_missing');
    const outcome = await executeRoutineOccurrence({
      env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, {
      ...dependencies(events),
      resolveAccess: async () => {
        events.push('live-access');
        throw new RoutineRuntimeError(
          'assignment_missing',
          'This Channel does not have an active Chickpea Agent.',
        );
      },
      resolveModel: async () => {
        events.push('model');
        return { model: config.model };
      },
      preparePrompt: async () => {
        events.push('prompt');
        throw new Error('must not prepare a prompt without an assignment');
      },
      handle: fakeHandle({ events }),
    });

    assert.equal(outcome, 'completed');
    assert.deepEqual(events, ['live-access']);
    const skipped = await store.getRun(fixture.run.id);
    assert.equal(skipped?.status, 'skipped');
    assert.equal(skipped?.skipReason, 'unresolved_assignment');
    assert.equal(skipped?.failureClass, 'assignment_missing');
    assert.equal(skipped?.flueAgentEnvelope, null);
  } finally {
    store.close();
  }
});

test('a direct schedule with permanently missing Agent authority fails and auto-disables', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-direct-authority-loss-'));
  const path = join(dir, 'state.db');
  const store = new SqliteRoutineStore(path, () => NOW);
  const configStore = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
  const destination = {
    kind: 'direct_thread' as const,
    conversationId: 'D_DIRECT',
    threadTs: '1787853827.722389',
    ownerMembershipId: 'membership_direct',
  };
  try {
    await configStore.createAgent({
      id: 'agent_direct', name: 'Direct', instructions: 'Run private work.', enabled: true,
      lifecycle: 'active', creatorMembershipId: destination.ownerMembershipId,
      editPolicy: 'creator_and_admins', model: config.model,
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    const routine = await store.save({
      actorId: 'U_DIRECT', actorClass: 'member', workspaceId: 'T_TEST',
      channelId: destination.conversationId, destination,
      draft: {
        action: 'create', routineId: 'routine_direct_assignment_missing',
        definition: {
          name: 'Direct fixture', description: '', taskText: 'Inspect current state.',
          triggerKind: 'schedule', scheduleInput: '0 * * * *',
          scheduleJson: JSON.stringify({ version: 1, kind: 'cron', expression: '0 * * * *' }),
          timezone: 'UTC', outputPolicy: 'post', authorityMode: 'live_direct_member_v1',
        },
        nextRunAt: NOW, projectedDailyStarts: 1,
        reservations: [{ windowStart: NOW, count: 1 }],
      },
      idempotencyKey: 'create:direct-assignment-missing', sourceVisibility: 'private',
    });
    const digest = routineDestinationBindingDigest(routine.id, routine.workspaceId, destination);
    const reference = await configStore.putAgentScheduleReference({
      boundRoutineVersion: routine.authorityBindingVersion ?? routine.version,
      scheduleId: routine.id, agentId: 'agent_direct', workspaceId: routine.workspaceId,
      channelId: destination.conversationId, destinationKind: 'direct_thread',
      destinationBindingDigest: digest, createdByMembershipId: destination.ownerMembershipId,
      runsAsMembershipId: destination.ownerMembershipId,
      authorityReceiptId: 'receipt_direct', requiredConnectionAccountIds: [], state: 'active',
    });
    await store.activateDirectRoutine({
      routineId: routine.id, expectedVersion: routine.version,
      expectedReferenceRevision: reference.revision, destinationBindingDigest: digest,
    });
    const run = await store.createOccurrence({
      runId: 'rrun_direct_assignment_missing', idempotencyKey: 'run:direct-assignment-missing',
      routineId: routine.id, routineVersion: routine.version, scheduledFor: NOW,
      triggerSource: 'schedule', queuedAt: NOW, deadlineAt: NOW + 60_000,
    });
    const attempt = await store.startAdmissionAttempt({
      occurrenceId: run.id, owner: 'heartbeat', invokeStartedAt: NOW, leaseUntil: NOW + 30_000,
    });

    const outcome = await executeRoutineOccurrence({
      env: {}, store, occurrenceId: run.id, attempt: attempt.attempt,
    }, {
      ...dependencies(),
      resolveAccess: async () => {
        throw new RoutineRuntimeError('assignment_missing', 'The direct Agent is unavailable.');
      },
    });

    assert.equal(outcome, 'completed');
    assert.equal((await store.getRun(run.id))?.status, 'failed');
    const disabled = await store.getRoutine(routine.id);
    assert.equal(disabled?.state, 'disabled');
    assert.equal(disabled?.disabledReason, 'assignment_missing');
  } finally {
    configStore.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a definitive private-thread rejection pauses recurring work and posts one root notice', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-direct-thread-recovery-'));
  const path = join(dir, 'state.db');
  const store = new SqliteRoutineStore(path, () => NOW);
  const configStore = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
  const destination = {
    kind: 'direct_thread' as const,
    conversationId: 'D_DIRECT',
    threadTs: '1787853827.722389',
    ownerMembershipId: 'membership_direct',
  };
  const slackRequests: Array<Record<string, unknown>> = [];
  const productEvents: unknown[] = [];
  try {
    await configStore.createAgent({
      id: 'agent_direct', name: 'Direct Agent', instructions: 'Run private work.', enabled: true,
      lifecycle: 'active', creatorMembershipId: destination.ownerMembershipId,
      editPolicy: 'creator_and_admins', model: config.model,
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    });
    const pending = await store.save({
      actorId: 'U_DIRECT', actorClass: 'member', workspaceId: 'T_TEST',
      channelId: destination.conversationId, destination,
      draft: {
        action: 'create', routineId: 'routine_direct_thread_recovery',
        definition: {
          name: 'Direct recurring fixture', description: '', taskText: 'Inspect current state.',
          triggerKind: 'schedule', scheduleInput: '0 * * * *',
          scheduleJson: JSON.stringify({ version: 1, kind: 'cron', expression: '0 * * * *' }),
          timezone: 'UTC', outputPolicy: 'post', authorityMode: 'live_direct_member_v1',
        },
        nextRunAt: NOW, projectedDailyStarts: 1,
        reservations: [{ windowStart: NOW, count: 1 }],
      },
      idempotencyKey: 'create:direct-thread-recovery', sourceVisibility: 'private',
    });
    const digest = routineDestinationBindingDigest(pending.id, pending.workspaceId, destination);
    const reference = await configStore.putAgentScheduleReference({
      boundRoutineVersion: pending.authorityBindingVersion ?? pending.version,
      scheduleId: pending.id, agentId: 'agent_direct', workspaceId: pending.workspaceId,
      channelId: destination.conversationId, destinationKind: 'direct_thread',
      destinationBindingDigest: digest, createdByMembershipId: destination.ownerMembershipId,
      runsAsMembershipId: destination.ownerMembershipId,
      authorityReceiptId: 'receipt_direct', requiredConnectionAccountIds: [], state: 'active',
    });
    const routine = await store.activateDirectRoutine({
      routineId: pending.id, expectedVersion: pending.version,
      expectedReferenceRevision: reference.revision, destinationBindingDigest: digest,
    });
    const run = await store.createOccurrence({
      runId: 'rrun_direct_thread_recovery', idempotencyKey: 'run:direct-thread-recovery',
      routineId: routine.id, routineVersion: routine.version, scheduledFor: NOW,
      triggerSource: 'schedule', queuedAt: NOW, deadlineAt: NOW + 60_000,
    });
    const attempt = await store.startAdmissionAttempt({
      occurrenceId: run.id, owner: 'heartbeat', invokeStartedAt: NOW, leaseUntil: NOW + 30_000,
    });
    const client = {
      conversations: {
        open: async (input: Record<string, unknown>) => {
          slackRequests.push({ method: 'open', ...input });
          return { ok: true, channel: { id: destination.conversationId, is_im: true } };
        },
      },
      chat: {
        postMessage: async (input: Record<string, unknown>) => {
          slackRequests.push({ method: 'post', ...input });
          if ('thread_ts' in input) throw { data: { error: 'cannot_reply_to_message' } };
          return { ok: true, channel: destination.conversationId, ts: '1787853828.000100' };
        },
      },
    };

    const outcome = await executeRoutineOccurrence({
      env: {}, store, occurrenceId: run.id, attempt: attempt.attempt,
    }, {
      ...dependencies(),
      resolveAccess: async () => ({
        config: {
          ...config,
          channelId: destination.conversationId,
          agentId: 'agent_direct',
          agent: { ...config.agent, id: 'agent_direct', name: 'Direct Agent' },
        },
        accessHash: 'a'.repeat(64),
        botToken: 'xoxb-test',
        botUserId: 'UBOT',
        actorSlackUserId: 'U_DIRECT',
        actorMembershipId: destination.ownerMembershipId,
        authorityReceiptId: 'receipt_direct',
        client: client as never,
      }),
      handle: fakeHandle({ reply: successfulReply() }),
      productTelemetry: { capture: (event: ProductTelemetryEventInput) => productEvents.push(event) },
    });

    assert.equal(outcome, 'completed');
    const failed = await store.getRun(run.id);
    assert.equal(failed?.status, 'failed');
    assert.equal(failed?.failureClass, 'direct_thread_unavailable');
    // Files from a private schedule follow the saved originating thread.
    assert.equal(
      parseRoutineExecutionInitialData(failed?.flueAgentEnvelope?.initialData)
        .runtimePlan.artifactDestination.threadTs,
      destination.threadTs,
    );
    const legacyDirect = JSON.parse(JSON.stringify(failed!.flueAgentEnvelope!.initialData));
    delete legacyDirect.runtimePlan.artifactDestination.threadTs;
    const directEnvelope = failed!.flueAgentEnvelope!;
    assert.equal(directEnvelope.schemaVersion, 2);
    if (directEnvelope.schemaVersion !== 2) throw new Error('expected schedule signal');
    assert.equal(routineArtifactPlan(
      parseRoutineExecutionInitialData(legacyDirect).runtimePlan, directEnvelope.message,
    )?.artifactDestination.threadTs, destination.threadTs);
    assert.equal((await store.getRoutine(routine.id))?.state, 'paused');
    assert.equal((await store.getRoutine(routine.id))?.pausedReason, 'direct_thread_unavailable');
    assert.equal((await store.getRecoveryDelivery(run.id))?.status, 'accepted');
    assert.equal(slackRequests.length, 3);
    assert.equal(slackRequests[0]?.thread_ts, destination.threadTs);
    assert.deepEqual(slackRequests[1], { method: 'open', users: 'U_DIRECT' });
    assert.equal(slackRequests[2]?.thread_ts, undefined);
    assert.equal(slackRequests[2]?.username, 'Chickpea');
    assert.deepEqual(productEvents, [{
      event: 'run_completed',
      workspaceId: 'T_TEST',
      agentId: 'agent_direct',
      triggerKind: 'scheduled',
      outcome: 'failed',
    }]);
  } finally {
    configStore.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a Slack outage during the private-use check leaves a DM routine on; leaving the Channel disables it', async () => {
  const destination = {
    kind: 'direct_thread' as const,
    conversationId: 'D_PRIVATE_USE',
    threadTs: '1787853827.722389',
    ownerMembershipId: 'membership_direct',
  };
  const runOnce = async (
    suffix: string,
    slack: { channelInfo: (input: { channel: string }) => Promise<unknown>; memberChannels: string[] },
    expected: 'completed' | 'resumable' = 'completed',
  ) => {
    const dir = mkdtempSync(join(tmpdir(), `chickpea-private-use-${suffix}-`));
    const path = join(dir, 'state.db');
    const store = new SqliteRoutineStore(path, () => NOW);
    const configStore = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] });
    try {
      const agent = await configStore.createAgent({
        id: 'agent_room', name: 'Room Agent', instructions: 'Run private work.', enabled: true,
        lifecycle: 'active', creatorMembershipId: 'membership_other',
        editPolicy: 'creator_and_admins', model: config.model,
        skills: [], mcpServers: [], apiConnections: [], repositories: [],
      });
      const pending = await store.save({
        actorId: 'U_DIRECT', actorClass: 'member', workspaceId: 'T_TEST',
        channelId: destination.conversationId, destination,
        draft: {
          action: 'create', routineId: `routine_private_use_${suffix}`,
          definition: {
            name: 'Private use fixture', description: '', taskText: 'Inspect current state.',
            triggerKind: 'schedule', scheduleInput: '0 * * * *',
            scheduleJson: JSON.stringify({ version: 1, kind: 'cron', expression: '0 * * * *' }),
            timezone: 'UTC', outputPolicy: 'post', authorityMode: 'live_direct_member_v1',
          },
          nextRunAt: NOW, projectedDailyStarts: 1,
          reservations: [{ windowStart: NOW, count: 1 }],
        },
        idempotencyKey: `create:private-use-${suffix}`, sourceVisibility: 'private',
      });
      const digest = routineDestinationBindingDigest(pending.id, pending.workspaceId, destination);
      const reference = await configStore.putAgentScheduleReference({
        boundRoutineVersion: pending.authorityBindingVersion ?? pending.version,
        scheduleId: pending.id, agentId: agent.id, workspaceId: pending.workspaceId,
        channelId: destination.conversationId, destinationKind: 'direct_thread',
        destinationBindingDigest: digest, createdByMembershipId: destination.ownerMembershipId,
        runsAsMembershipId: destination.ownerMembershipId,
        authorityReceiptId: 'receipt_private_use', requiredConnectionAccountIds: [], state: 'active',
      });
      const routine = await store.activateDirectRoutine({
        routineId: pending.id, expectedVersion: pending.version,
        expectedReferenceRevision: reference.revision, destinationBindingDigest: digest,
      });
      const run = await store.createOccurrence({
        runId: `rrun_private_use_${suffix}`, idempotencyKey: `run:private-use-${suffix}`,
        routineId: routine.id, routineVersion: routine.version, scheduledFor: NOW,
        triggerSource: 'schedule', queuedAt: NOW, deadlineAt: NOW + 60_000,
      });
      const attempt = await store.startAdmissionAttempt({
        occurrenceId: run.id, owner: 'heartbeat', invokeStartedAt: NOW, leaseUntil: NOW + 30_000,
      });
      const client = {
        users: {
          info: async () => ({
            ok: true,
            user: {
              id: 'U_DIRECT', team_id: 'T_TEST', deleted: false, is_bot: false, is_app_user: false,
              is_restricted: false, is_ultra_restricted: false, is_stranger: false,
            },
          }),
          conversations: async () => ({
            ok: true,
            channels: slack.memberChannels.map((id) => ({ id })),
            response_metadata: { next_cursor: '' },
          }),
        },
        conversations: {
          open: async () => ({ ok: true, channel: { id: destination.conversationId, is_im: true } }),
          info: slack.channelInfo,
        },
      } as unknown as WebClient;
      const outcome = await executeRoutineOccurrence({
        env: {}, store, occurrenceId: run.id, attempt: attempt.attempt,
      }, {
        ...dependencies(),
        resolveAccess: (current, saved) => resolveRoutineRuntimeAccess(current, saved, undefined, {
          authority: async () => ({
            reference,
            agent,
            agentGrants: [{
              workspaceId: 'T_TEST', channelId: 'G_ROOM', agentId: agent.id, revision: 1,
              status: 'active', createdByMembershipId: 'membership_other', createdAt: 1, updatedAt: 1,
            }],
            assignment: {
              workspaceId: 'T_TEST', channelId: destination.conversationId, agentId: agent.id,
              agent, model: config.model, modelAttribution: config.modelAttribution,
            },
            actorSlackUserId: 'U_DIRECT',
            actorRole: 'member',
            effectiveConnections: [],
          }),
          installationExecution: async () => ({
            workspaceId: 'T_TEST', transportMode: 'gateway', sharedAppReads: false, botUserId: 'UBOT', client,
          }),
        }),
      });
      assert.equal(outcome, expected);
      return { run: await store.getRun(run.id), routine: await store.getRoutine(routine.id) };
    } finally {
      configStore.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  // Slack not answering proves nothing: the run waits for a later heartbeat.
  const outage = await runOnce('outage', {
    channelInfo: async () => { throw new Error('slack_unreachable'); },
    memberChannels: ['G_ROOM'],
  }, 'resumable');
  assert.equal(outage.routine?.state, 'active');
  assert.equal(outage.routine?.consecutiveFailures, 0);
  assert.equal(outage.run?.status, 'admitting');

  const left = await runOnce('left', {
    channelInfo: async ({ channel }) => ({
      ok: true, channel: { id: channel, is_private: true, is_member: true, is_archived: false },
    }),
    memberChannels: [],
  });
  assert.equal(left.run?.failureClass, 'access_denied');
  assert.equal(left.routine?.state, 'disabled');
  assert.equal(left.routine?.disabledReason, 'access_denied');
});

test('reattachment never combines a frozen Agent A envelope with current Agent B access', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  try {
    const fixture = await admittedFixture(store, 'reattach_agent_fence');
    const first = await executeRoutineOccurrence({
      env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, {
      ...dependencies(),
      handle: fakeHandle({ readError: new DOMException('reader stopped', 'AbortError') }),
    });
    assert.equal(first, 'resumable');
    const frozen = (await store.getRun(fixture.run.id))?.flueAgentEnvelope;
    assert.equal(
      parseRoutineExecutionInitialData(frozen?.initialData).runtimePlan.agentId,
      'agent_default',
    );

    const events: string[] = [];
    const second = await executeRoutineOccurrence({
      env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, {
      ...dependencies(events),
      resolveAccess: async (_run, routine) => {
        events.push('live-access-b');
        return {
          config: {
            ...config,
            workspaceId: routine.workspaceId,
            channelId: routine.channelId,
            agentId: 'agent_b',
            agent: { ...config.agent, id: 'agent_b', name: 'Agent B' },
          },
          accessHash: 'b'.repeat(64),
          botToken: 'xoxb-test',
          botUserId: 'UBOT',
          client: offlineSlackClient,
        };
      },
      resolveModel: async () => {
        events.push('model-b');
        return { model: config.model };
      },
      preparePrompt: async () => {
        events.push('prompt-b');
        throw new Error('must not prepare Agent B context for Agent A reattachment');
      },
      handle: fakeHandle({ events }),
    });

    assert.equal(second, 'completed');
    assert.deepEqual(events, ['live-access-b', 'live-access-b']);
    const failed = await store.getRun(fixture.run.id);
    assert.equal(failed?.status, 'failed');
    assert.equal(failed?.failureClass, 'access_denied');
    assert.equal(failed?.resolvedAgentId, 'agent_default');
    assert.deepEqual(failed?.flueAgentEnvelope, frozen);
  } finally {
    store.close();
  }
});

test('a preparation failure posts one notice when fresh access can still reach the destination', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  const posts: Array<Record<string, unknown>> = [];
  const recordedTerminalError = 'The recorded terminal failure won the race.';
  let wonTerminalRace = false;
  try {
    const fixture = await admittedFixture(store, 'reattach_failure_notice');
    const first = await executeRoutineOccurrence({
      env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, {
      ...dependencies(),
      handle: fakeHandle({ readError: new DOMException('reader stopped', 'AbortError') }),
    });
    assert.equal(first, 'resumable');

    const client = {
      chat: {
        postMessage: async (input: Record<string, unknown>) => {
          posts.push(input);
          return { ok: true, channel: 'C_TEST', ts: '1785153600.000003' };
        },
      },
    };
    const competingStore = new Proxy(store, {
      get(target, property, receiver) {
        if (property === 'transitionRun') {
          return async (input: Parameters<RoutineStore['transitionRun']>[0]) => {
            if (input.to === 'failed' && !wonTerminalRace) {
              wonTerminalRace = true;
              await target.transitionRun({
                ...input,
                failureClass: 'policy_denied',
                publicError: recordedTerminalError,
              });
            }
            return target.transitionRun(input);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as RoutineStore;
    const second = await executeRoutineOccurrence({
      env: {}, store: competingStore, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, {
      ...dependencies(),
      resolveAccess: async (_run, routine) => ({
        config: {
          ...config,
          workspaceId: routine.workspaceId,
          channelId: routine.channelId,
          agentId: 'agent_b',
          agent: { ...config.agent, id: 'agent_b', name: 'Agent B' },
        },
        accessHash: 'b'.repeat(64),
        botToken: 'xoxb-test',
        botUserId: 'UBOT',
        client: client as never,
      }),
      handle: fakeHandle({}),
    });

    assert.equal(second, 'completed');
    const failed = await store.getRun(fixture.run.id);
    assert.equal(failed?.status, 'failed');
    assert.equal(failed?.failureClass, 'policy_denied');
    assert.equal(failed?.publicError, recordedTerminalError);
    // The notice has its own receipt; the result's columns stay empty.
    assert.equal(failed?.noticeDeliveryStatus, 'delivered');
    assert.equal(failed?.deliveryStatus, 'none');
    assert.equal(wonTerminalRace, true);
    assert.equal(posts.length, 1);
    assert.match(String(posts[0]?.text), /didn't finish/);
    assert.match(String(posts[0]?.text), /The recorded terminal failure won the race/);
    assert.doesNotMatch(String(posts[0]?.text), /Channel access changed while the routine was running/);
    assert.doesNotMatch(String(posts[0]?.text), /Inspect current state/);
    assert.equal(await executeRoutineOccurrence({
      env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, { ...dependencies(), handle: fakeHandle({}) }), 'superseded');
    assert.equal(posts.length, 1);
  } finally {
    store.close();
  }
});

test('a preparation failure stays silent when fresh destination authorization fails', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  let accessChecks = 0;
  let posts = 0;
  try {
    const fixture = await admittedFixture(store, 'reattach_failure_unauthorized');
    assert.equal(await executeRoutineOccurrence({
      env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, {
      ...dependencies(),
      handle: fakeHandle({ readError: new DOMException('reader stopped', 'AbortError') }),
    }), 'resumable');

    assert.equal(await executeRoutineOccurrence({
      env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, {
      ...dependencies(),
      resolveAccess: async (_run, routine) => {
        accessChecks += 1;
        if (accessChecks === 2) {
          throw new RoutineRuntimeError('access_denied', 'Current channel access could not be verified.');
        }
        return {
          config: {
            ...config,
            workspaceId: routine.workspaceId,
            channelId: routine.channelId,
            agentId: 'agent_b',
            agent: { ...config.agent, id: 'agent_b', name: 'Agent B' },
          },
          accessHash: 'b'.repeat(64),
          botToken: 'xoxb-test',
          botUserId: 'UBOT',
          client: {
            chat: { postMessage: async () => {
              posts += 1;
              return { ok: true, channel: 'C_TEST', ts: '1785153600.000004' };
            } },
          } as never,
        };
      },
      handle: fakeHandle({}),
    }), 'completed');

    const failed = await store.getRun(fixture.run.id);
    assert.equal(failed?.status, 'failed');
    assert.equal(failed?.failureClass, 'access_denied');
    assert.equal(failed?.deliveryStatus, 'none');
    assert.equal(accessChecks, 2);
    assert.equal(posts, 0);
  } finally {
    store.close();
  }
});

test('an ambiguous dispatch freezes the coding workspace once', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  const events: string[] = [];
  let capabilityChecks = 0;
  const sandboxDependencies = {
    ...dependencies(events),
    sandboxInstalled: () => true,
    codingWorkspaceConfigured: async () => {
      capabilityChecks += 1;
      return capabilityChecks === 1;
    },
  };
  try {
    const fixture = await admittedFixture(store, 'dispatch_retry');
    const first = await executeRoutineOccurrence({
      env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, {
      ...sandboxDependencies,
      handle: fakeHandle({ events, dispatchError: new Error('connection ended after dispatch') }),
    });
    assert.equal(first, 'resumable');
    const frozen = (await store.getRun(fixture.run.id))?.flueAgentEnvelope;
    const plan = parseRoutineExecutionInitialData(frozen?.initialData).runtimePlan;
    assert.equal(plan.sandbox.mode, 'bash');
    assert.equal(plan.codingWorkspace?.available, true);

    const second = await executeRoutineOccurrence({
      env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, { ...sandboxDependencies, handle: fakeHandle({ events }) });
    assert.equal(second, 'completed');
    assert.equal(capabilityChecks, 1);
    assert.deepEqual((await store.getRun(fixture.run.id))?.flueAgentEnvelope, frozen);
    assert.equal(
      (await store.listAdmissions(fixture.run.id))[0]?.flueAgentReceipt?.submissionId,
      'submission_test',
    );
  } finally {
    store.close();
  }
});

test('an unconfigured coding workspace freezes no workspace capability', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  try {
    const fixture = await admittedFixture(store, 'workspace_unconfigured');
    const outcome = await executeRoutineOccurrence({
      env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, {
      ...dependencies(),
      sandboxInstalled: () => true,
      codingWorkspaceConfigured: async () => false,
      handle: fakeHandle({}),
    });
    assert.equal(outcome, 'completed');
    const plan = parseRoutineExecutionInitialData(
      (await store.getRun(fixture.run.id))?.flueAgentEnvelope?.initialData,
    ).runtimePlan;
    assert.equal(plan.sandbox.mode, 'bash');
    assert.equal(plan.codingWorkspace, undefined);
  } finally {
    store.close();
  }
});

test('an admitted routine with a pre-dispatch cloud plan narrows when the binding disappeared', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  try {
    const fixture = await admittedFixture(store, 'binding_removed');
    const first = await executeRoutineOccurrence({
      env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, {
      ...dependencies(),
      sandboxInstalled: () => false,
      codingWorkspaceConfigured: async () => true,
      handle: fakeHandle({}),
    });

    assert.equal(first, 'completed');
    const completed = await store.getRun(fixture.run.id);
    assert.equal(completed?.status, 'no_op');
    const plan = parseRoutineExecutionInitialData(completed?.flueAgentEnvelope?.initialData).runtimePlan;
    assert.equal(plan.sandbox.mode, 'bash');
    assert.equal(plan.codingWorkspace, undefined);
  } finally {
    store.close();
  }
});

test('a persisted workspace plan survives a missing binding on resume', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  try {
    const fixture = await admittedFixture(store, 'persisted_binding_removed');
    const first = await executeRoutineOccurrence({
      env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, {
      ...dependencies(),
      sandboxInstalled: () => true,
      codingWorkspaceConfigured: async () => true,
      handle: fakeHandle({ dispatchError: new Error('dispatch interrupted') }),
    });
    assert.equal(first, 'resumable');
    const persisted = (await store.getRun(fixture.run.id))?.flueAgentEnvelope;
    assert.equal(
      parseRoutineExecutionInitialData(persisted?.initialData).runtimePlan.codingWorkspace?.available,
      true,
    );

    const resumed = await executeRoutineOccurrence({
      env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, {
      ...dependencies(),
      sandboxInstalled: () => false,
      codingWorkspaceConfigured: async () => { throw new Error('must preserve stored plan'); },
      handle: fakeHandle({}),
    });

    assert.equal(resumed, 'completed');
    const completed = await store.getRun(fixture.run.id);
    assert.equal(completed?.status, 'no_op');
    assert.deepEqual(completed?.flueAgentEnvelope, persisted);
  } finally {
    store.close();
  }
});

test('a routine occurrence admitted by v0.1.26 with an attached container resumes on the workspace tools', async () => {
  // Skip-upgrade: v0.1.26 froze this occurrence's plan with an attached
  // container, and the install updated past the release that still ran it.
  const dir = mkdtempSync(join(tmpdir(), 'chickpea-legacy-routine-'));
  const path = join(dir, 'state.db');
  const store = new SqliteRoutineStore(path, () => NOW);
  const db = openStateDb(path);
  try {
    const fixture = await admittedFixture(store, 'legacy_attached');
    const first = await executeRoutineOccurrence({
      env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, { ...dependencies(), handle: fakeHandle({ dispatchError: new Error('dispatch interrupted') }) });
    assert.equal(first, 'resumable');
    const persisted = (await store.getRun(fixture.run.id))!.flueAgentEnvelope!;
    const current = parseRoutineExecutionInitialData(persisted.initialData);
    const legacyData = { ...current, runtimePlan: attachedContainerPlan(current.runtimePlan) };
    const legacyEnvelope = { ...persisted, initialData: legacyData };
    db.run(
      'UPDATE routine_runs SET flue_agent_envelope_json = ? WHERE id = ?',
      JSON.stringify(legacyEnvelope),
      fixture.run.id,
    );
    // The routine agent's creation-data contract still admits the stored plan.
    assert.equal(v.safeParse(ChickpeaRoutineExecution.initialData!, legacyData).success, true);

    const dispatches: unknown[] = [];
    const resumed = await executeRoutineOccurrence({
      env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, { ...dependencies(), handle: fakeHandle({ dispatches }) });

    assert.equal(resumed, 'completed');
    assert.equal((await store.getRun(fixture.run.id))?.status, 'no_op');
    // Flue counts creation data in the submission's identity: the retry
    // resends exactly what was admitted, never an upgraded copy.
    assert.deepEqual((dispatches[0] as { initialData: unknown }).initialData, legacyData);
    // Everything that reads the plan sees the virtual sandbox and a workspace.
    const plan = parseRoutineExecutionInitialData(legacyData).runtimePlan;
    assert.deepEqual(plan.sandbox, { mode: 'bash' });
    assert.deepEqual(plan.codingWorkspace, { available: true });
  } finally {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('missing, multiple, and free-form JSON results fail as result_invalid without delivery', async () => {
  for (const [suffix, data] of [
    ['missing', {}],
    ['multiple', { [ROUTINE_RESULT_DATA_NAME]: [
      { outcome: 'no_op', message: '' },
      { outcome: 'no_op', message: '' },
    ] }],
  ] as Array<[string, Record<string, unknown[]>]>) {
    const store = new SqliteRoutineStore(':memory:', () => NOW);
    try {
      const fixture = await admittedFixture(store, suffix);
      await executeRoutineOccurrence({
        env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
      }, {
        ...dependencies(),
        handle: fakeHandle({
          reply: {
            submissionId: 'submission_test',
            text: '{"outcome":"succeeded","message":"ignore me"}',
            data,
          },
        }),
      });
      const failed = await store.getRun(fixture.run.id);
      assert.equal(failed?.status, 'failed');
      assert.equal(failed?.failureClass, 'result_invalid');
      assert.notEqual(failed?.deliveryStatus, 'delivered');
    } finally {
      store.close();
    }
  }
});

test('the occurrence attempt id is stable, opaque, and unique per attempt', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  try {
    const fixture = await admittedFixture(store, 'identity');
    assert.match(fixture.attempt.attemptId, /^routineattempt_/);
    assert.equal(
      fixture.attempt.attemptId,
      (await store.listAdmissions(fixture.run.id))[0]?.attemptId,
    );
    assert.notEqual(hashRoutineValue(fixture.run.id), fixture.attempt.attemptId);
  } finally {
    store.close();
  }
});

test('routine Usage repairs failed admission and terminal persistence before completion', async () => {
  const routines = new SqliteRoutineStore(':memory:', () => NOW);
  const usage = new SqliteUsageStore(':memory:');
  let admissionCalls = 0;
  let terminalCalls = 0;
  const repairingUsage = new Proxy(usage, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      const bound = value.bind(target);
      if (property === 'admitOperation') {
        return async (...args: unknown[]) => {
          if (++admissionCalls === 1) throw new Error('temporary admission outage');
          return bound(...args);
        };
      }
      if (property === 'recordTerminal') {
        return async (...args: unknown[]) => {
          if (++terminalCalls === 1) throw new Error('temporary terminal outage');
          return bound(...args);
        };
      }
      return bound;
    },
  }) as UsageStore;
  const telemetry = telemetrySink();
  try {
    const fixture = await admittedFixture(routines, 'usage_repair');
    assert.equal(await executeRoutineOccurrence({
      env: {}, store: routines, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, {
      ...dependencies(),
      usageRecordingEnabled: true,
      usageStore: repairingUsage,
      persistenceTelemetrySink: telemetry.sink,
      handle: fakeHandle({}),
    }), 'completed');

    assert.equal((await usage.getOperation(fixture.run.id))?.operation.status, 'completed');
    assert.equal(admissionCalls, 2);
    assert.equal(terminalCalls, 2);
    assert.equal(telemetry.info.length, 1);
    assert.equal(telemetry.errors.length, 0);
    assert.match(telemetry.info[0]!, /"phase":"repair","outcome":"repaired"/);
  } finally {
    usage.close();
    routines.close();
  }
});

for (const replayReadOutage of [false, true]) {
  test(`saved routine settlement replays Usage after delivery interruption${replayReadOutage ? ' and a usage read outage' : ''}`, async () => {
    const routines = new SqliteRoutineStore(':memory:', () => NOW);
    const usage = new SqliteUsageStore(':memory:');
    const telemetry = telemetrySink();
    try {
      const fixture = await admittedFixture(routines, `usage_replay_${replayReadOutage}`);
      const input = { env: {}, store: routines, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt };
      const deps = {
        ...offlineDependencies(),
        usageRecordingEnabled: true,
        usageStore: usage,
        persistenceTelemetrySink: telemetry.sink,
      };
      const claim = routines.claimDelivery.bind(routines);
      routines.claimDelivery = async () => { throw new Error('process interrupted'); };
      await assert.rejects(executeRoutineOccurrence(input, {
        ...deps, handle: fakeHandle({ reply: successfulReply() }),
      }), /process interrupted/);
      routines.claimDelivery = claim;
      const before = await usage.getOperation(fixture.run.id);
      assert.equal(before?.measurements.length, 1);
      assert.equal((await routines.getRun(fixture.run.id))?.flueAgentSettlement?.outcome, 'completed');
      telemetry.info.length = 0;
      telemetry.errors.length = 0;
      const getOperation = usage.getOperation.bind(usage);
      let readFailed = false;
      usage.getOperation = async (id) => {
        if (replayReadOutage && !readFailed) {
          readFailed = true;
          throw new Error('temporary usage read outage');
        }
        return getOperation(id);
      };
      const dispatches: unknown[] = [];
      assert.equal(await executeRoutineOccurrence(input, {
        ...deps, now: () => NOW + 2_000, handle: fakeHandle({ dispatches }),
      }), 'completed');
      assert.deepEqual(dispatches, [], 'a saved settlement must not invoke the model again');
      assert.equal((await routines.getRun(fixture.run.id))?.deliveryStatus, 'delivered');
      assert.deepEqual((await usage.getOperation(fixture.run.id))?.measurements, before?.measurements);
      assert.deepEqual(telemetry.errors, []);
      assert.equal(telemetry.info.length, 1);
      assert.match(telemetry.info[0]!, replayReadOutage ? /"usage":"repaired"/ : /"usage":"recorded"/);
    } finally {
      usage.close();
      routines.close();
    }
  });
}

test('routine deadline bounds a stalled durable Usage owner before dispatch', { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
  const routines = new SqliteRoutineStore(':memory:', () => NOW);
  const telemetry = telemetrySink();
  const events: string[] = [];
  const deadlineAt = Date.now() + 50;
  let enteredUsage!: () => void;
  const usageEntered = new Promise<void>((resolve) => { enteredUsage = resolve; });
  const stalledUsage = {
    admitOperation: async () => {
      enteredUsage();
      return new Promise<never>(() => undefined);
    },
  } as unknown as UsageStore;
  let notices = 0;
  try {
    const fixture = await admittedFixture(
      routines,
      'usage_deadline',
      undefined,
      undefined,
      deadlineAt,
    );
    const startedAt = Date.now();
    const base = dependencies(events);
    const execution = executeRoutineOccurrence({
      env: {}, store: routines, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, {
      ...base,
      now: Date.now,
      usageRecordingEnabled: true,
      usageStore: stalledUsage,
      persistenceTelemetrySink: telemetry.sink,
      resolveAccess: async (...args: Parameters<typeof base.resolveAccess>) => ({
        ...await base.resolveAccess(...args),
        client: {
          chat: { postMessage: async () => {
            notices += 1;
            return { ok: true, channel: 'C_TEST', ts: '1785153600.000005' };
          } },
        } as never,
      }),
      handle: fakeHandle({ events }),
    });
    await usageEntered;
    t.mock.timers.tick(50);
    assert.equal(await execution, 'completed');

    assert.equal(Date.now() - startedAt, 50);
    assert.equal(events.filter((event) => event === 'dispatch').length, 0);
    assert.equal(notices, 1);
    assert.equal(telemetry.errors.length, 1);
    assert.match(telemetry.errors[0]!, /"usage":"unrepaired"/);
    assert.doesNotMatch(telemetry.errors[0]!, /usage_deadline|C_TEST/);
  } finally {
    routines.close();
  }
});

test('routine Usage and Work settle with the same canonical execution correlation', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-routine-correlation-'));
  const path = join(directory, 'state.sqlite');
  const configuration = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [createDemoStarterAgent()] });
  const routines = new SqliteRoutineStore(path, () => NOW);
  const usage = new SqliteUsageStore(':memory:');
  const work = new SqliteWorkStore(path, { now: () => NOW });
  const telemetry = telemetrySink();
  try {
    const fixture = await admittedFixture(
      routines,
      'correlation',
      (routine) => linkAgentSchedule(configuration, routine),
      'public',
    );
    assert.ok(fixture.run.canonicalRunId);
    await executeRoutineOccurrence({
      env: {}, store: routines, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, {
      ...dependencies(),
      usageRecordingEnabled: true,
      usageStore: usage,
      workStore: work,
      persistenceTelemetrySink: telemetry.sink,
      handle: fakeHandle({}),
    });

    const operation = await usage.getOperation(fixture.run.id);
    const executionId = operation?.measurements[0]?.runExecutionId;
    assert.equal(operation?.operation.runId, fixture.run.canonicalRunId);
    assert.ok(executionId);
    assert.equal(
      (await work.getRunExecution(executionId as RunExecutionId))?.runId,
      fixture.run.canonicalRunId,
    );
    assert.match(telemetry.info[0]!, /"usage":"recorded","work":"recorded"/);
    assert.deepEqual(telemetry.errors, []);
  } finally {
    work.close();
    usage.close();
    configuration.close();
    routines.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * A hosted occurrence whose first attempt stopped short under an admitted
 * installation, its read interrupted once dispatched or its dispatch failed,
 * so its Work execution and Usage operation are open. `refuse` runs it again
 * with the installation refused.
 */
async function interruptedHostedAttempt(t: TestContext, name: string, dispatched: boolean) {
  const directory = mkdtempSync(join(tmpdir(), `chickpea-routine-${name}-`));
  const path = join(directory, 'state.sqlite');
  const configuration = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [createDemoStarterAgent()] });
  const routines = new SqliteRoutineStore(path, () => NOW);
  const usage = new SqliteUsageStore(':memory:');
  const work = new SqliteWorkStore(path, { now: () => NOW });
  t.after(() => {
    resetInstallationAdmissionForTests();
    work.close();
    usage.close();
    configuration.close();
    routines.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const env = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: `inst_${name}` });
  resetInstallationAdmissionForTests();
  configureInstallationAdmission(async () => 'admitted');
  const fixture = await admittedFixture(
    routines,
    name,
    (routine) => linkAgentSchedule(configuration, routine),
    'public',
  );
  assert.ok(fixture.run.canonicalRunId);
  const runId = fixture.run.canonicalRunId as RunId;
  const input = { env, store: routines, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt };
  const events: string[] = [];
  assert.equal(await executeRoutineOccurrence(input, {
    ...dependencies(), usageRecordingEnabled: true, usageStore: usage, workStore: work,
    persistenceTelemetrySink: telemetrySink().sink,
    handle: fakeHandle(dispatched
      ? { events, readError: new DOMException('restarted', 'AbortError') }
      : { events, dispatchError: new Error('dispatch unavailable') }),
  }), 'resumable');
  assert.equal((await work.listRunExecutions(runId))[0]?.outcome, 'pending');
  assert.equal((await usage.getOperation(fixture.run.id))?.operation.status, 'admitted');

  const telemetry = telemetrySink();
  const handle = fakeHandle({ events });
  handle.abort = async () => { events.push('abort'); };
  return {
    env, path, routines, work, usage, fixture, runId, events, telemetry,
    refuse(overrides: Parameters<typeof executeRoutineOccurrence>[1] = {}) {
      configureInstallationAdmission(async () => 'refused');
      return executeRoutineOccurrence(input, {
        ...dependencies(), usageRecordingEnabled: true, usageStore: usage, workStore: work,
        persistenceTelemetrySink: telemetry.sink, handle, ...overrides,
      });
    },
  };
}

/** How an ended installation fails access: its Slack installation is revoked. */
async function endedInstallationAccess(): Promise<never> {
  throw new RoutineRuntimeError('credential_unavailable', 'The Slack connection is unavailable for this routine.');
}

/** A store whose `method` fails as an unavailable owner would; everything else passes through. */
function failingMethod<T extends object>(store: T, method: keyof T): T {
  return new Proxy(store, {
    get(target, property) {
      if (property === method) return async () => { throw new Error('state owner unavailable'); };
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

for (const dispatched of [true, false]) {
  for (const ended of [false, true]) {
    test(`a refused attempt ${dispatched ? 'dispatched' : 'never dispatched'} settles by one rule ${ended ? 'though an ended installation resolves no access' : 'when it is prepared again'}`, async (t) => {
      const h = await interruptedHostedAttempt(
        t,
        `refused_${dispatched ? 'sent' : 'unsent'}_${ended ? 'ended' : 'live'}`,
        dispatched,
      );
      assert.equal(await h.refuse(ended ? {
        resolveAccess: async () => {
          h.events.push('access');
          return endedInstallationAccess();
        },
      } : {}), 'completed');
      if (dispatched) {
        assert.equal(h.events.filter((event) => event === 'abort').length, 1);
        if (ended) assert.deepEqual(h.events.slice(-2), ['abort', 'access'], 'stopped before access is tried');
      } else {
        assert.ok(!h.events.includes('abort'), 'nothing was dispatched to stop');
      }
      assert.equal(h.events.filter((event) => event === 'read').length, dispatched ? 1 : 0);

      const skipped = await h.routines.getRun(h.fixture.run.id);
      assert.equal(skipped?.status, 'skipped');
      assert.equal(skipped?.skipReason, 'installation_not_admitted');
      assert.equal((await h.routines.getRoutine(h.fixture.run.routineId))?.state, 'active', 'nothing is paused');
      assert.equal(await h.routines.getRecoveryDelivery(h.fixture.run.id), undefined);

      // A dispatched attempt may have reached the model, and what it did is
      // never read; one never dispatched submitted nothing. Whether the
      // occurrence could be prepared again changes neither.
      const [execution] = await h.work.listRunExecutions(h.runId);
      assert.deepEqual(
        [execution?.outcome, execution?.modelInvocationStatus, execution?.safeFailureCode],
        dispatched ? ['ambiguous', 'settled', 'policy_denied'] : ['not_submitted', 'not_invoked', 'policy_denied'],
      );
      assert.equal((await h.work.getRun(h.runId))?.terminalDisposition, 'skipped');
      const operation = await h.usage.getOperation(h.fixture.run.id);
      assert.equal(operation?.operation.status, 'failed', 'the Usage operation has its terminal');
      assert.equal(operation?.measurements[0]?.inputTokens, null);
      assert.equal(operation?.measurements[0]?.usageUnknownReason, 'provider_request_unknown');
      assert.equal(operation?.measurements[0]?.runExecutionId, execution?.id);
      assert.match(h.telemetry.info.join('\n'), /"usage":"recorded","work":"recorded"/);
      assert.deepEqual(h.telemetry.errors, []);
    });
  }
}

test('an ended installation\'s settlement that cannot be written is reported, part by part', async (t) => {
  // The Work execution stays open: its settlement is reported unrepaired.
  const work = await interruptedHostedAttempt(t, 'ended_work_down', true);
  assert.equal(await work.refuse({
    resolveAccess: endedInstallationAccess,
    workStore: failingMethod<WorkStore>(work.work, 'settleRunExecution'),
  }), 'completed');
  assert.equal((await work.routines.getRun(work.fixture.run.id))?.status, 'skipped');
  assert.equal((await work.work.listRunExecutions(work.runId))[0]?.outcome, 'pending');
  assert.equal(work.telemetry.errors.length, 1);
  assert.match(work.telemetry.errors[0]!, /"outcome":"unrepaired","usage":"recorded","work":"unrepaired"/);
  assert.doesNotMatch(work.telemetry.errors[0]!, /state owner unavailable/);

  // The Usage operation stays admitted: its terminal is reported unrepaired.
  const usage = await interruptedHostedAttempt(t, 'ended_usage_down', true);
  assert.equal(await usage.refuse({
    resolveAccess: endedInstallationAccess,
    usageStore: failingMethod<UsageStore>(usage.usage, 'recordTerminal'),
  }), 'completed');
  assert.equal((await usage.routines.getRun(usage.fixture.run.id))?.status, 'skipped');
  assert.equal((await usage.usage.getOperation(usage.fixture.run.id))?.operation.status, 'admitted');
  assert.equal(usage.telemetry.errors.length, 1);
  assert.match(usage.telemetry.errors[0]!, /"outcome":"unrepaired","usage":"unrepaired","work":"recorded"/);
});

for (const dispatched of [true, false]) {
  test(`a host's cancellation settles a running occurrence ${dispatched ? 'dispatched' : 'never dispatched'} by the refusal's rule`, async (t) => {
    const h = await interruptedHostedAttempt(t, `cancelled_${dispatched ? 'sent' : 'unsent'}`, dispatched);
    const db = openStateDb(h.path);
    t.after(() => db.close());
    const cancelled = new RoutineStoreLogic(db, () => NOW + 2).cancelPendingWork(NOW + 2, REFUSED_SKIP);
    assert.equal(cancelled.runs, 1);
    assert.deepEqual(cancelled.prepared.map(({ run, admission }) => [run.id, admission.attempt]),
      [[h.fixture.run.id, h.fixture.attempt.attempt]]);
    await settleCancelledOccurrences(cancelled.prepared, h.env, {
      workStore: h.work, usageStore: h.usage, now: () => NOW + 2, persistenceTelemetrySink: h.telemetry.sink,
    });

    const skipped = await h.routines.getRun(h.fixture.run.id);
    assert.deepEqual([skipped?.status, skipped?.failureClass, skipped?.publicError, skipped?.skipReason],
      ['skipped', REFUSED_SKIP.failureClass, REFUSED_SKIP.publicError, REFUSED_SKIP.skipReason]);
    // As a refused attempt settles, whether or not it is prepared again.
    const [execution] = await h.work.listRunExecutions(h.runId);
    assert.deepEqual(
      [execution?.outcome, execution?.modelInvocationStatus, execution?.safeFailureCode],
      dispatched ? ['ambiguous', 'settled', 'policy_denied'] : ['not_submitted', 'not_invoked', 'policy_denied'],
    );
    const workRun = await h.work.getRun(h.runId);
    assert.deepEqual([workRun?.status, workRun?.terminalDisposition, workRun?.safeFailureCode],
      ['settled', 'skipped', REFUSED_SKIP.skipReason]);
    const operation = await h.usage.getOperation(h.fixture.run.id);
    assert.equal(operation?.operation.status, 'failed', 'the Usage operation has its terminal');
    assert.equal(operation?.measurements[0]?.usageUnknownReason, 'provider_request_unknown');
    assert.equal(operation?.measurements[0]?.runExecutionId, execution?.id);
    assert.match(h.telemetry.info.join('\n'), /"usage":"recorded","work":"recorded"/);
    assert.deepEqual(h.telemetry.errors, []);
  });
}

test('a cancelled occurrence\'s settlement that cannot be written is reported, never thrown', async (t) => {
  const h = await interruptedHostedAttempt(t, 'cancelled_work_down', true);
  const db = openStateDb(h.path);
  t.after(() => db.close());
  const cancelled = new RoutineStoreLogic(db, () => NOW + 2).cancelPendingWork(NOW + 2, REFUSED_SKIP);
  await settleCancelledOccurrences(cancelled.prepared, h.env, {
    workStore: failingMethod<WorkStore>(h.work, 'settleRunExecution'), usageStore: h.usage, now: () => NOW + 2,
    persistenceTelemetrySink: h.telemetry.sink,
  });
  assert.equal((await h.routines.getRun(h.fixture.run.id))?.status, 'skipped');
  assert.equal((await h.work.listRunExecutions(h.runId))[0]?.outcome, 'pending');
  assert.equal(h.telemetry.errors.length, 1);
  assert.match(h.telemetry.errors[0]!, /"outcome":"unrepaired","usage":"recorded","work":"unrepaired"/);
  assert.doesNotMatch(h.telemetry.errors[0]!, /state owner unavailable/);
});

test('permanent Work initialization failure is one gap and never redispatches', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-routine-work-gap-'));
  const path = join(directory, 'state.sqlite');
  const configuration = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [createDemoStarterAgent()] });
  const routines = new SqliteRoutineStore(path, () => NOW);
  const telemetry = telemetrySink();
  const events: string[] = [];
  try {
    const fixture = await admittedFixture(
      routines,
      'work_gap',
      (routine) => linkAgentSchedule(configuration, routine),
      'public',
    );
    const failedWork = {
      getRun: async () => { throw new Error('work state owner unavailable'); },
    } as unknown as WorkStore;
    const executionInput = {
      env: {}, store: routines, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    };
    assert.equal(await executeRoutineOccurrence(executionInput, {
      ...dependencies(), usageRecordingEnabled: false, workStore: failedWork,
      persistenceTelemetrySink: telemetry.sink, handle: fakeHandle({ events }),
    }), 'completed');
    assert.equal(await executeRoutineOccurrence(executionInput, {
      ...dependencies(), usageRecordingEnabled: false, workStore: failedWork,
      persistenceTelemetrySink: telemetry.sink, handle: fakeHandle({ events }),
    }), 'superseded');

    assert.equal(events.filter((event) => event === 'dispatch').length, 1);
    assert.equal(telemetry.info.length, 0);
    assert.equal(telemetry.errors.length, 1);
    assert.match(telemetry.errors[0]!, /"phase":"work","outcome":"unrepaired"/);
    assert.doesNotMatch(telemetry.errors[0]!, /work state owner|routine_work_gap|C_TEST/);
  } finally {
    configuration.close();
    routines.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('routine deadline bounds a stalled durable Work owner before dispatch', { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: NOW });
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-routine-work-deadline-'));
  const path = join(directory, 'state.sqlite');
  const configuration = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [createDemoStarterAgent()] });
  const routines = new SqliteRoutineStore(path, () => NOW);
  const telemetry = telemetrySink();
  const events: string[] = [];
  const deadlineAt = Date.now() + 50;
  try {
    const fixture = await admittedFixture(
      routines,
      'work_deadline',
      (routine) => linkAgentSchedule(configuration, routine),
      'public',
      deadlineAt,
    );
    let enteredWork!: () => void;
    const workEntered = new Promise<void>((resolve) => { enteredWork = resolve; });
    const stalledWork = {
      getRun: async () => {
        enteredWork();
        return new Promise<never>(() => undefined);
      },
    } as unknown as WorkStore;
    const startedAt = Date.now();
    const execution = executeRoutineOccurrence({
      env: {}, store: routines, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    }, {
      ...offlineDependencies(),
      now: Date.now,
      usageRecordingEnabled: false,
      workStore: stalledWork,
      persistenceTelemetrySink: telemetry.sink,
      handle: fakeHandle({ events }),
    });
    await workEntered;
    t.mock.timers.tick(50);
    assert.equal(await execution, 'completed');

    assert.equal(Date.now() - startedAt, 50);
    assert.equal(events.filter((event) => event === 'dispatch').length, 0);
    assert.equal(telemetry.errors.length, 1);
    assert.match(telemetry.errors[0]!, /"phase":"work","outcome":"unrepaired"/);
    assert.doesNotMatch(telemetry.errors[0]!, /work_deadline|C_TEST/);
  } finally {
    configuration.close();
    routines.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Work terminal failure after Slack delivery cannot post or replay twice', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-routine-terminal-gap-'));
  const path = join(directory, 'state.sqlite');
  const configuration = new SqliteConfigStore(path, agentRoutineDeletion, { agents: [createDemoStarterAgent()] });
  const routines = new SqliteRoutineStore(path, () => NOW);
  const durableWork = new SqliteWorkStore(path, { now: () => NOW });
  const telemetry = telemetrySink();
  const productEvents: unknown[] = [];
  let posts = 0;
  const client = {
    chat: {
      postMessage: async () => {
        posts += 1;
        return { ok: true, channel: 'C_TEST', ts: '1900000000.000001' };
      },
    },
  };
  const failingTerminalWork = new Proxy(durableWork, {
    get(target, property, receiver) {
      if (property === 'finalizeRunDelivery') {
        return async () => { throw new Error('terminal Work persistence unavailable'); };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as WorkStore;
  try {
    const fixture = await admittedFixture(
      routines,
      'terminal_gap',
      (routine) => linkAgentSchedule(configuration, routine),
      'public',
    );
    const access = dependencies().resolveAccess;
    const executionInput = {
      env: {}, store: routines, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    };
    const executionDependencies = {
      ...dependencies(),
      usageRecordingEnabled: false,
      workStore: failingTerminalWork,
      persistenceTelemetrySink: telemetry.sink,
      resolveAccess: async (run: RoutineRun, routine: RoutineDefinition) => ({
        ...(await access(run, routine)),
        client: client as never,
      }),
      handle: fakeHandle({ reply: successfulReply() }),
      productTelemetry: { capture: (event: ProductTelemetryEventInput) => productEvents.push(event) },
    };
    assert.equal(await executeRoutineOccurrence(executionInput, executionDependencies), 'completed');
    assert.equal(await executeRoutineOccurrence(executionInput, executionDependencies), 'superseded');

    assert.equal(posts, 1);
    assert.equal((await routines.getRun(fixture.run.id))?.status, 'succeeded');
    assert.equal((await routines.getRun(fixture.run.id))?.deliveryStatus, 'delivered');
    assert.deepEqual(productEvents, [{
      event: 'run_completed',
      workspaceId: 'T_TEST',
      agentId: 'agent_default',
      triggerKind: 'scheduled',
      outcome: 'succeeded',
    }]);
    assert.equal(telemetry.errors.length, 1);
    assert.match(telemetry.errors[0]!, /"work":"unrepaired"/);
  } finally {
    durableWork.close();
    configuration.close();
    routines.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('permanent Usage terminal failure after Slack delivery cannot post or replay twice', async () => {
  const routines = new SqliteRoutineStore(':memory:', () => NOW);
  const usage = new SqliteUsageStore(':memory:');
  const telemetry = telemetrySink();
  let posts = 0;
  const client = {
    chat: {
      postMessage: async () => {
        posts += 1;
        return { ok: true, channel: 'C_TEST', ts: '1900000000.000002' };
      },
    },
  };
  const failingTerminalUsage = new Proxy(usage, {
    get(target, property, receiver) {
      if (property === 'recordTerminal') {
        return async () => { throw new Error('terminal Usage persistence unavailable'); };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as UsageStore;
  try {
    const fixture = await admittedFixture(routines, 'usage_terminal_gap');
    const access = dependencies().resolveAccess;
    const executionInput = {
      env: {}, store: routines, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt,
    };
    const executionDependencies = {
      ...dependencies(),
      usageRecordingEnabled: true,
      usageStore: failingTerminalUsage,
      persistenceTelemetrySink: telemetry.sink,
      resolveAccess: async (run: RoutineRun, routine: RoutineDefinition) => ({
        ...(await access(run, routine)),
        client: client as never,
      }),
      handle: fakeHandle({ reply: successfulReply() }),
    };
    assert.equal(await executeRoutineOccurrence(executionInput, executionDependencies), 'completed');
    assert.equal(await executeRoutineOccurrence(executionInput, executionDependencies), 'superseded');

    assert.equal(posts, 1);
    assert.equal((await routines.getRun(fixture.run.id))?.status, 'succeeded');
    assert.equal((await routines.getRun(fixture.run.id))?.deliveryStatus, 'delivered');
    assert.equal(telemetry.errors.length, 1);
    assert.match(telemetry.errors[0]!, /"usage":"unrepaired"/);
    assert.doesNotMatch(
      telemetry.errors[0]!,
      /terminal Usage persistence|usage_terminal_gap|C_TEST/,
    );
  } finally {
    usage.close();
    routines.close();
  }
});

test('scheduled envelopes freeze file delivery to the saved destination, never the prompt turn', async () => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  try {
    // A channel schedule without a saved thread posts files at the top level,
    // even though its prompt turn carries a thread-shaped due-time stamp.
    const channel = await admittedFixture(store, 'artifact_channel');
    assert.equal(await executeRoutineOccurrence({
      env: {}, store, occurrenceId: channel.run.id, attempt: channel.attempt.attempt,
    }, { ...dependencies(), handle: fakeHandle({}) }), 'completed');
    const channelPlan = parseRoutineExecutionInitialData(
      (await store.getRun(channel.run.id))?.flueAgentEnvelope?.initialData,
    ).runtimePlan;
    assert.equal(channelPlan.conversation.threadTs, '1785100000.000100');
    assert.deepEqual(channelPlan.artifactDestination, {
      kind: 'slack_conversation',
      channelId: 'C_TEST',
    });

    // A channel schedule saved into a real thread attaches there.
    const threaded = await admittedFixture(store, 'artifact_thread', undefined, undefined, undefined, {
      kind: 'channel', channelId: 'C_TEST', threadTs: '1785000000.000900',
    });
    assert.equal(await executeRoutineOccurrence({
      env: {}, store, occurrenceId: threaded.run.id, attempt: threaded.attempt.attempt,
    }, { ...dependencies(), handle: fakeHandle({}) }), 'completed');
    const threadedEnvelope = (await store.getRun(threaded.run.id))?.flueAgentEnvelope;
    const threadedPlan = parseRoutineExecutionInitialData(threadedEnvelope?.initialData).runtimePlan;
    assert.equal(threadedPlan.artifactDestination.threadTs, '1785000000.000900');
    assert.equal(threadedPlan.artifactDestination.channelId, 'C_TEST');

    // An envelope queued before artifact threads were frozen never inherits
    // the conversation stamp, which for schedules can be synthetic.
    const legacy = JSON.parse(JSON.stringify(threadedEnvelope?.initialData)) as {
      runtimePlan: { conversation: { threadTs: string }; artifactDestination: { threadTs?: string } };
    };
    delete legacy.runtimePlan.artifactDestination.threadTs;
    const legacyPlan = parseRoutineExecutionInitialData(legacy).runtimePlan;
    assert.equal(legacyPlan.conversation.threadTs, '1785100000.000100');
    assert.equal(legacyPlan.artifactDestination.threadTs, undefined);
    assert.equal(threadedEnvelope?.schemaVersion, 2);
    if (threadedEnvelope?.schemaVersion !== 2) throw new Error('expected schedule signal');
    assert.equal(routineArtifactPlan(legacyPlan, threadedEnvelope.message)?.artifactDestination.threadTs,
      '1785000000.000900');
    assert.equal(routineArtifactPlan(legacyPlan, {
      ...threadedEnvelope.message,
      attributes: { ...threadedEnvelope.message.attributes, threadTs: '' },
    })?.artifactDestination.threadTs, undefined);
    assert.equal(routineArtifactPlan(legacyPlan, { kind: 'user', body: 'old V1 task' }), undefined);
    assert.throws(() => routineArtifactPlan(legacyPlan, {
      ...threadedEnvelope.message,
      attributes: { ...threadedEnvelope.message.attributes, conversationId: 'C_OTHER' },
    }), /does not match/);
    for (const invalid of [
      { destinationKind: 'direct_thread', threadTs: '' },
      { threadTs: 'not-a-timestamp' },
      { destinationKind: 'unknown' },
    ]) {
      assert.throws(() => routineArtifactPlan(legacyPlan, {
        ...threadedEnvelope.message,
        attributes: { ...threadedEnvelope.message.attributes, ...invalid },
      }), /does not match/);
    }
  } finally {
    store.close();
  }
});

test('a routine with a coding workspace freezes the coding model its role resolves', async () => {
  const roleReader = (modelId?: string) => ({
    async getWorkspaceModelRole(workspaceId: string, role: NonChatModelRole) {
      return role === 'coding' && modelId
        ? { workspaceId, role, modelId, revision: 1, createdAt: NOW, updatedAt: NOW }
        : undefined;
    },
    async getAgentModelRole() {
      return undefined;
    },
  });
  const freeze = async (suffix: string, options: { cloudflare: boolean; modelId?: string }) => {
    const store = new SqliteRoutineStore(':memory:', () => NOW);
    try {
      const fixture = await admittedFixture(store, suffix);
      await executeRoutineOccurrence(
        { env: {}, store, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt },
        {
          ...dependencies([]),
          handle: fakeHandle({}),
          modelRoleReader: roleReader(options.modelId),
          sandboxInstalled: () => true,
          codingWorkspaceConfigured: async () => options.cloudflare,
          resolveModel: async (_agentId: string, model: string) => ({ model: `route:${model}` }),
        },
      );
      const envelope = (await store.getRun(fixture.run.id))?.flueAgentEnvelope;
      return parseRoutineExecutionInitialData(envelope?.initialData).runtimePlan;
    } finally { store.close(); }
  };

  const bash = await freeze('coding_bash', { cloudflare: false, modelId: 'openai/gpt-5.6-sol' });
  assert.equal(bash.codingWorkspace, undefined);

  const unset = await freeze('coding_unset', { cloudflare: true });
  assert.deepEqual(unset.codingWorkspace, {
    available: true,
    codingModel: {
      model: config.model,
      runtimeModel: `route:${config.model}`,
      attribution: { role: 'coding', source: 'agent_model', providerId: 'anthropic', fallback: false },
    },
  });

  const set = await freeze('coding_set', { cloudflare: true, modelId: 'openai/gpt-5.6-sol' });
  assert.deepEqual(set.codingWorkspace?.codingModel, {
    model: 'openai/gpt-5.6-sol',
    runtimeModel: 'route:openai/gpt-5.6-sol',
    attribution: { role: 'coding', source: 'workspace_default', providerId: 'openai', fallback: false },
  });
  assert.notEqual(set.harnessRevision, unset.harnessRevision);
});

test('a subscription schedule reaches the ordinary heartbeat', async t => {
  const f = await scheduleKit();
  t.after(() => f.db.close());
  const routine = await f.legacyActive();
  await runRoutineHeartbeat({ store: f.routines, scheduledTime: routine.nextRunAt!, owner: 'test', env: {} });
  assert.equal((await f.routines.listRuns()).length, 1);
  assert.equal((await f.routines.getRoutine(routine.id))?.consecutiveFailures, 0);
  assert.deepEqual(await f.routines.listPendingRecoveryDeliveries(), []);
});

test('a queued routine with the earlier auth route stops before model resolution', async t => {
  const store = new SqliteRoutineStore(':memory:', () => NOW);
  t.after(() => store.close());
  const fixture = await admittedFixture(store, 'retired_route');
  const queued = new Proxy(store, {
    get(target, property) {
      if (property === 'getRun') return async (id: string) => {
        const run = await target.getRun(id);
        return run && { ...run, providerAuthRoute: 'openai_subscription' };
      };
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const events: string[] = [];
  await executeRoutineOccurrence({ env: {}, store: queued, occurrenceId: fixture.run.id, attempt: fixture.attempt.attempt },
    { ...offlineDependencies(events), handle: fakeHandle({ reply: successfulReply() }) });
  const failed = await store.getRun(fixture.run.id);
  assert.equal(failed?.failureClass, 'credential_unavailable');
  assert.equal(failed?.publicError, 'The model provider needs setup before this routine can run.');
  assert.ok(!events.includes('model'));
});
