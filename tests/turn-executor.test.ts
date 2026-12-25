import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import type { WebClient } from '@slack/web-api';

import { StateStoreDisconnectedError } from '../src/config/cf-state-proxies.ts';
import { configureHostedActivity, resetHostedActivityForTests } from '../src/config/hosted-activity.ts';
import { ModelSelectionReadError } from '../src/config/installation-model-access.ts';
import { scopeInstallationEnv } from '../src/config/installation-scope.ts';
import {
  configurePlatformFunding,
  resetPlatformFundingForTests,
  type CreditBackOutcome,
  type CreditBackReason,
  type RunRef,
} from '../src/config/platform-funding.ts';
import { TurnFailureLog } from '../src/slack/turn-failure.ts';
import { opaqueRunRef } from '../src/observability/runtime-latency.ts';
import { opaqueId } from '../src/work/opaque-id.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import { AgentObservationYield, AgentPromptFailure, AgentReplyReadInterrupted, StateStoreUnavailable, AgentRunAborted } from '../src/slack/flue-dispatch.ts';
import { SlackInstallationUnavailableError, type SlackRunSpeaker } from '../src/slack/installation-execution.ts';
import type { RuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import type { ClefCalls } from '../src/slack/interaction-intent.ts';
import type { RunTurnOptions } from '../src/slack/run-turn.ts';
import {
  executeTurnJob,
  type TurnExecutionOptions,
  type TurnExecutionPorts,
} from '../src/slack/turn-executor.ts';
import type { FlueSettlementCheckpointV1 } from '../src/slack/turn-job-types.ts';
import { MAX_POST_DISPATCH_ATTEMPTS, type PendingTurnJob } from '../src/slack/turn-jobs.ts';
import { slackClientMessageId } from '../src/slack/transport/message-id.ts';
import { SlackTransportError } from '../src/slack/transport/types.ts';
import { AGENT_FAILURE_TEXT, DURABLE_RECOVERY_FAILURE_TEXT } from '../src/slack/web-client-presenter.ts';
import type { SlackPresentationOwner } from '../src/slack/run-presentations.ts';
import type { UsageMicros } from '../src/usage/usage-display.ts';
import { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } from './helpers/platform-funding.ts';

type RunTurnScript = (options: RunTurnOptions) => Promise<void>;

function pendingJob(overrides: Partial<PendingTurnJob> = {}): PendingTurnJob {
  return {
    id: 'turn_1',
    evtKey: 'evt:1',
    msgKey: 'msg:1',
    turn: {
      workspaceId: 'T1',
      channelId: 'D1',
      channelType: 'im',
      threadTs: '1785900000.000100',
      ts: '1785900000.000100',
      userId: 'U1',
      text: 'hello',
      source: 'dm_message',
    },
    assignment: { agentId: 'analyst' },
    executionAuthority: 'legacy',
    attempts: 0,
    progress: {},
    enqueuedAt: 1_785_900_000_000,
    receivedAt: 1_785_899_999_000,
    ...overrides,
  } as PendingTurnJob;
}

/** Ports that record every write; `runTurn` follows the given script. */
function fakePorts(script: RunTurnScript, installation?: (workspaceId: string, run?: SlackRunSpeaker) => Promise<unknown>) {
  const calls: string[] = [];
  const runs: RunTurnOptions[] = [];
  const record = (name: string) => (...args: unknown[]) => {
    calls.push(`${name}(${args.map((arg) => JSON.stringify(arg)).join(',')})`);
  };
  const ports = {
    env: {},
    turnJobs: {
      recordAttempt: record('recordAttempt'),
      markRecoveryRequired: record('markRecoveryRequired'),
      markDelivered: (...args: unknown[]) => {
        record('markDelivered')(...args);
        return [];
      },
      markError: record('markError'),
      recordInteractionIntent: record('recordInteractionIntent'),
    },
    slack: {
      setActiveWork: record('setActiveWork'),
      release: record('release'),
    },
    config: {},
    presentationState: { getRunPresentation: async () => undefined },
    settingsStore: { getSetting: async () => undefined },
    usageStore: {},
    workStore: {},
    appStores: {},
    managementApproval: () => ({}),
    telemetry: { capture: (event: { event: string }) => calls.push(`telemetry(${event.event})`) },
    resolveInstallation: installation ?? (async () => ({ workspaceId: 'T1', client: {} as WebClient })),
    sandboxBinding: () => undefined,
    runTurn: async (_turn: unknown, _assignment: unknown, _env: unknown, options: RunTurnOptions) => {
      runs.push(options);
      await script(options);
    },
  } as unknown as TurnExecutionPorts;
  const retries: Array<number | undefined> = [];
  const options: TurnExecutionOptions = {
    latency: { lane: 'cloudflare', executor: 'alarm' },
    onRetry: (afterMs) => { retries.push(afterMs); },
  };
  return { ports, options, calls, runs, retries };
}

test('a delivered turn settles its row, clears active work, and lets the thread continue', async () => {
  const h = fakePorts(async (options) => {
    await options.onInteractionIntent?.({ disposition: 'work' } as never);
    await options.onDelivered?.('completed' as never);
  });
  assert.equal(await executeTurnJob(pendingJob(), h.ports, h.options), true);
  const threadKey = JSON.parse(h.calls.find((call) => call.startsWith('setActiveWork'))!
    .slice('setActiveWork('.length, -1).split(',')[0]!);
  assert.deepEqual(h.calls, [
    'recordAttempt("turn_1",1)',
    'recordInteractionIntent("turn_1",{"disposition":"work"})',
    `setActiveWork("${threadKey}","turn_1",true)`,
    'markDelivered("turn_1")',
    `setActiveWork("${threadKey}","turn_1",false)`,
    'telemetry(run_completed)',
  ]);
  assert.deepEqual(h.retries, []);
  const [run] = h.runs;
  assert.equal(run?.turnId, 'turn_1');
  assert.equal(run?.usageExecutionId, 'exec:turn_1:flue');
  assert.deepEqual(run?.turnLatency, {
    admittedAt: 1_785_900_000_000,
    receivedAt: 1_785_899_999_000,
    lane: 'cloudflare',
    executor: 'alarm',
  });
  assert.equal(run?.presentationState, h.ports.presentationState, 'the injected presentation state');
  assert.equal(run?.settingsStore, h.ports.settingsStore);
  assert.equal(run?.observationSignal, undefined, 'no control, no observation signal');
});

// Defect caught: the wake admission sent the turn's Agent object never reaches
// the turn, whose freeze then wakes that object a second time.
test("the wake admission sent the turn's Agent object reaches the turn", async () => {
  const agentWake = { instanceId: `agent_${'c'.repeat(40)}`, sentAt: 1_785_900_000_500 };
  const h = fakePorts(async (options) => { await options.onDelivered?.('completed' as never); });
  assert.equal(await executeTurnJob(pendingJob(), h.ports, { ...h.options, agentWake }), true);
  assert.deepEqual(h.runs[0]?.admissionAgentWake, agentWake);
  const none = fakePorts(async (options) => { await options.onDelivered?.('completed' as never); });
  await executeTurnJob(pendingJob(), none.ports, none.options);
  assert.equal(none.runs[0]?.admissionAgentWake, undefined);
});

function captureEndings(t: TestContext) {
  const logs: unknown[][] = [];
  for (const level of ['info', 'warn', 'error', 'log'] as const) {
    t.mock.method(console, level, (...args: unknown[]) => { logs.push(args); });
  }
  return () => {
    assert.doesNotMatch(JSON.stringify(logs), /canary/);
    return logs.flat().filter((line): line is Record<string, unknown> =>
      (line as { event?: string })?.event === 'run.failed');
  };
}

const surfaces: Array<[string, Partial<NormalizedSlackTurn>]> = [
  ['slack_thread', { channelType: 'channel', source: 'app_mention' }],
  ['direct_message', {}],
  ['web_chat', { channelId: 'Dweb_aaaaaaaaaaaaaaaa' }],
  ['handoff', { frontDesk: { fromAgentId: 'canary', via: 'handoff' } }],
  ['agent_ask', { agentAsk: { fromAgentId: 'canary', fromAgentName: 'canary', originMessageTs: '1.1' } }],
  ['resumed', { setupWake: { setupOperationId: 'canary', notice: 'canary' } }],
  ['resumed', { eventId: 'oauthresume:canary', frontDesk: { fromAgentId: 'canary', via: 'click' } }],
  ['resumed', { eventId: 'oauthresume:canary', channelId: 'Dweb_aaaaaaaaaaaaaaaa' }],
];
for (const [kind, fields] of surfaces) {
  for (const subscription of [true, false]) {
    const engine = subscription ? 'claude_subscription' : 'api_openai';
    const label = fields.setupWake ? 'setup wake' : fields.eventId ? fields.channelId ? 'web OAuth' : 'Slack OAuth' : kind;
    test(`a failed ${label} on ${engine} reports the original cause once after recovery`, async t => {
      const endings = captureEndings(t);
      const installation = async () => ({ workspaceId: 'T1', client: {}, botUserId: 'UBOT', authorizeWebTurn: async () => 'allowed' });
      const h = fakePorts(async options => {
        if (options.replayTerminalResult) return options.onDelivered?.();
        throw new AgentReplyReadInterrupted(new Error('Network connection lost.', { cause: new Error('canary') }));
      }, installation);
      const job = pendingJob({
        id: fields.eventId ?? 'job_canary', runId: 'run_canary',
        turn: { ...pendingJob().turn, text: 'canary', channelMembership: { botUserId: 'UBOT', verifiedAt: Date.now() }, ...fields },
        runtimePlan: { model: 'openai/canary', ...(subscription && {
          runtimeModelRoute: { source: 'native_engine', engine: 'claude-code' },
        }) } as RuntimePlanV2,
        attempts: MAX_POST_DISPATCH_ATTEMPTS - 1,
        dispatchEnvelope: { instanceId: 'canary' } as never,
        dispatchReceipt: { submissionId: 'submission_canary', uid: 'canary', acceptedAt: new Date().toISOString() },
      });
      assert.equal(await executeTurnJob(job, h.ports, h.options), true);
      const records = endings();
      assert.equal(records.length, 1);
      const [line] = records;
      assert.ok(Number.isFinite(line!.elapsedMs));
      assert.equal(line!.providerFailureKind, undefined);
      assert.deepEqual(line, {
        ...line, component: 'runtime', outcome: 'failed', kind, engine, stage: 'dispatch',
        cause: 'submission_interrupted', errorKind: 'AgentReplyReadInterrupted', platformReset: 'connection_lost',
        runRef: opaqueRunRef('run_canary'), notice: 'posted', attempt: MAX_POST_DISPATCH_ATTEMPTS,
        flueSubmissionRefs: [opaqueId('fluesubmission', 'submission_canary')],
      });
      const delivery = fakePorts(async options => {
        if (options.replayTerminalResult) return options.onDelivered?.();
        throw new SlackTransportError('chat.update', 'cant_update_message');
      }, installation);
      await executeTurnJob(job, delivery.ports, delivery.options);
      assert.deepEqual(endings().slice(1).map(r => [r.kind, r.engine, r.stage, r.cause, r.slackErrorCode]),
        [[kind, engine, 'delivery', 'delivery_failed', 'cant_update_message']]);
    });
  }
}

test('a single attempt can only report its first terminal failure', async t => {
  const endings = captureEndings(t);
  const log = new TurnFailureLog(pendingJob());
  await log.failed(new Error('canary'), 'posted');
  log.end({ stage: 'delivery', cause: 'delivery_failed' }, 'unknown');
  assert.deepEqual(endings().map(r => [r.stage, r.cause, r.swallowedAt]), [['prepare', 'unknown', 'turn_prepare']]);
});

test('stage inference follows the dispatch checkpoints and keeps live throws separate from replay', async t => {
  const endings = captureEndings(t);
  const receipt = { submissionId: 'canary', acceptedAt: '2020-01-01T00:00:00Z', uid: 'canary' };
  for (const [dispatch, error, stage, cause, boundary] of [
    [{}, new ModelSelectionReadError('openai'), 'prepare', 'model_connection_unread'],
    [{ dispatchEnvelope: {} as never }, new Error('canary'), 'dispatch', 'unknown', 'turn_execution'],
    [{ dispatchReceipt: receipt }, new Error('503 canary'), 'model', 'provider_http'],
    [{ dispatchReceipt: receipt }, new AgentReplyReadInterrupted(new Error('fetch failed')), 'dispatch', 'submission_interrupted'],
    [{ dispatchReceipt: receipt }, new AgentRunAborted(), 'model', 'cancelled'],
    [{ flueSettlement: { outcome: 'completed', settledAt: 1, result: {} as never } }, new Error('canary'), 'delivery', 'delivery_failed'],
  ] as const) {
    await new TurnFailureLog(pendingJob(), dispatch).failed(error, 'unknown');
    const last = endings().at(-1)!;
    assert.deepEqual([last.stage, last.cause, last.swallowedAt], [stage, cause, boundary]);
  }
});

test('a live throw after a completed settlement cannot be a replayed model error', async t => {
  const endings = captureEndings(t);
  const log = new TurnFailureLog(pendingJob(), {
    flueSettlement: { outcome: 'completed', settledAt: 1, result: {} as never },
  });
  await log.failed(new Error('fetch failed'), 'posted', 'model');
  assert.deepEqual(endings().map(r => [r.stage, r.cause, r.swallowedAt]), [['delivery', 'delivery_failed', undefined]]);
});

test('replaying a posted failure uses all available evidence in its saved settlement', async t => {
  const endings = captureEndings(t);
  for (const [failureKind, cause] of [
    ['invalid-output', 'result_invalid'], ['credits-exhausted', 'out_of_usage'],
    ['openai-subscription-reconnect', 'credential_unavailable'], ['openai-subscription-policy', 'access_denied'],
    ['openai-subscription-quota', 'engine_plan_limit'], ['agent', 'unknown'],
  ] as const) {
    const log = new TurnFailureLog(pendingJob(), { flueSettlement: { outcome: 'failed', settledAt: 1, failureKind } });
    await log.posted();
    const last = endings().at(-1)!;
    assert.deepEqual([last.cause, last.swallowedAt], [cause, cause === 'unknown' ? 'saved_settlement' : undefined]);
  }
});

test('the last attempt past durability distinguishes a yield from a lost store', async t => {
  const endings = captureEndings(t);
  for (const error of [new AgentObservationYield(), new StateStoreUnavailable(), new StateStoreDisconnectedError(new Error('fetch failed'))]) {
    const h = fakePorts(async options => {
      if (options.replayTerminalResult) return options.onDelivered?.();
      throw error;
    });
    await executeTurnJob(pendingJob({
      dispatchEnvelope: {} as never, attempts: MAX_POST_DISPATCH_ATTEMPTS - 1,
      dispatchReceipt: { submissionId: 'canary', acceptedAt: '2020-01-01T00:00:00Z', uid: 'canary' },
    }), h.ports, h.options);
  }
  assert.deepEqual(endings().map(r => [r.stage, r.cause, r.errorKind]), [
    ['dispatch', 'submission_timeout', 'AgentObservationYield'],
    ['storage', 'submission_interrupted', 'StateStoreUnavailable'],
    ['storage', 'submission_interrupted', 'StateStoreDisconnectedError'],
  ]);
});

test('a retry that succeeds, a superseded observation and a Stop have no failure ending', async t => {
  const endings = captureEndings(t);
  let attempt = 0;
  const h = fakePorts(async options => {
    if (++attempt === 1) throw new Error('canary');
    await options.onDelivered?.('succeeded');
  });
  assert.equal(await executeTurnJob(pendingJob(), h.ports, h.options), false);
  assert.equal(await executeTurnJob(pendingJob({ attempts: 1 }), h.ports, h.options), true);
  assert.deepEqual(h.retries, [undefined]);
  const yielded = fakePorts(async () => { throw new AgentObservationYield(); });
  await executeTurnJob(pendingJob({ enqueuedAt: Date.now(), dispatchReceipt: {
    submissionId: 'canary', uid: 'canary', acceptedAt: new Date().toISOString(),
  } }), yielded.ports, yielded.options);
  const stopped = fakePorts(async options => { await options.onDelivered?.('stopped'); });
  await executeTurnJob(pendingJob(), stopped.ports, stopped.options);
  assert.deepEqual(endings(), []);
});

test('a run that claims its follow-ups records its attempt beside the claim, and goes on only once both are in', async () => {
  const events: string[] = [];
  const committed = Promise.withResolvers<void>();
  const h = fakePorts(async (options) => {
    const claim = options.claimFold!({ phase: 'start', headId: 'turn_1' });
    events.push('claim started');
    await claim;
    events.push('claim answered');
  });
  Object.assign(h.ports.turnJobs, {
    recordAttempt: async () => {
      events.push('attempt sent');
      await committed.promise;
      events.push('attempt committed');
    },
    fold: async () => {
      events.push('fold');
      return { messages: [], requesterText: '' };
    },
  });
  const run = executeTurnJob(pendingJob(), h.ports, h.options);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['attempt sent', 'fold', 'claim started'],
    'the claim starts while the attempt is in flight, and the run waits for both');
  committed.resolve();
  assert.equal(await run, true);
  assert.deepEqual(events.slice(3), ['attempt committed', 'claim answered']);
});

// Defect caught: the judgment's calls wait for the installation and the fold
// they can run beside, never reach the turn that adopts them, or start for a
// turn stopped before its dispatch, which judges nothing.
test("the judgment's calls start before the installation and the fold, and reach the turn", async () => {
  const events: string[] = [];
  const calls = { startedAt: 1 } as unknown as ClefCalls;
  let envSeen: unknown;
  const h = fakePorts(async (options) => {
    await options.claimFold!({ phase: 'start', headId: 'turn_1' });
    events.push('runTurn');
    await options.onDelivered?.('completed' as never);
  }, async () => {
    events.push('installation');
    return { workspaceId: 'T1', client: {} as WebClient };
  });
  Object.assign(h.ports, {
    startJudgment: (_turn: unknown, _assignment: unknown, env: unknown) => {
      events.push('judgment');
      envSeen = env;
      return calls;
    },
  });
  Object.assign(h.ports.turnJobs, {
    fold: async () => {
      events.push('fold');
      return { messages: [], requesterText: '' };
    },
  });
  assert.equal(await executeTurnJob(pendingJob(), h.ports, h.options), true);
  assert.deepEqual(events, ['judgment', 'installation', 'fold', 'runTurn']);
  assert.equal(h.runs[0]?.earlyJudgment, calls);
  assert.equal(envSeen, h.ports.env, "Clef is asked through the executor's own env");

  let started = 0;
  const stopped = fakePorts(async () => undefined);
  Object.assign(stopped.ports, {
    startJudgment: () => {
      started += 1;
      return calls;
    },
  });
  await executeTurnJob(pendingJob({
    stop: { schemaVersion: 1, role: 'stopped', source: 'typed', stopperUserId: 'U2', cutoffTs: '1785900000.000200', stoppedAt: 1 },
  } as Partial<PendingTurnJob>), stopped.ports, stopped.options);
  assert.equal(started, 0, 'a turn stopped before its dispatch starts no calls');
  assert.equal(stopped.runs[0]?.earlyJudgment, undefined);
});

test('a rate-limited attempt asks for a retry no sooner than the gateway allows, bounded to one window', async () => {
  const h = fakePorts(async () => {
    throw new SlackTransportError('conversations.info', 'gateway_rate_limited', {
      retryable: true, effectOutcome: 'failed', retryAfterMs: 12_000,
    });
  });
  assert.equal(await executeTurnJob(pendingJob(), h.ports, h.options), false);
  assert.deepEqual(h.retries, [12_000]);
  const long = fakePorts(async () => {
    throw new SlackTransportError('conversations.info', 'ratelimited', {
      retryable: true, retryAfterMs: 600_000,
    });
  });
  assert.equal(await executeTurnJob(pendingJob(), long.ports, long.options), false);
  assert.deepEqual(long.retries, [60_000]);
});

test('an installation that is briefly unavailable asks for a retry no sooner than it allows', async () => {
  const h = fakePorts(async () => assert.fail('the turn never starts'), async () => {
    throw new SlackInstallationUnavailableError('T1', 'ratelimited', {
      retryable: true,
      retryAfterMs: 30_000,
    });
  });
  assert.equal(await executeTurnJob(pendingJob(), h.ports, h.options), false);
  assert.deepEqual(h.retries, [30_000]);
  assert.deepEqual(h.calls, []);
});

test('an installation retry hint is bounded to one gateway window', async () => {
  const h = fakePorts(async () => assert.fail('the turn never starts'), async () => {
    throw new SlackInstallationUnavailableError('T1', 'ratelimited', {
      retryable: true,
      retryAfterMs: 3_600_000,
    });
  });
  assert.equal(await executeTurnJob(pendingJob(), h.ports, h.options), false);
  assert.deepEqual(h.retries, [60_000]);
});

test('an installation that cannot recover holds the row for operator recovery', async t => {
  const endings = captureEndings(t);
  const h = fakePorts(async () => assert.fail('the turn never starts'), async () => {
    throw new SlackInstallationUnavailableError('T1', 'installation_unknown', { retryable: false });
  });
  assert.equal(await executeTurnJob(pendingJob(), h.ports, h.options), false);
  assert.deepEqual(h.calls, ['markRecoveryRequired("turn_1","slack_installation_unavailable")']);
  await executeTurnJob(pendingJob({ stop: { role: 'stopped' } as never }), h.ports, h.options);
  assert.deepEqual(endings().map(r => [r.stage, r.cause, r.notice]), [['authorization', 'credential_unavailable', 'not_posted']]);
  assert.deepEqual(h.retries, []);
});

test('a Channel turn reads its Channel again unless admission found the same bot a member within the last minute', async (t) => {
  const channel = { ok: true, channel: { id: 'C1', is_member: true, context_team_id: 'T1' } };
  let reads = 0;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    if (String(input).endsWith('/conversations.info')) reads += 1;
    return Response.json(channel);
  });
  const contexts = {
    direct: { workspaceId: 'T1', transportMode: 'direct', botToken: 'xoxb-test', botUserId: 'UBOT', client: {} },
    gateway: {
      workspaceId: 'T1', transportMode: 'gateway', botUserId: 'UBOT',
      client: { conversations: { info: async () => { reads += 1; return channel; } } },
    },
  };
  const now = Date.now();
  const cases = [
    ['fresh', { botUserId: 'UBOT', verifiedAt: now - 5_000 }, 0],
    ['older than a minute', { botUserId: 'UBOT', verifiedAt: now - 61_000 }, 1],
    ['read by another bot', { botUserId: 'UCHICKPEA', verifiedAt: now - 5_000 }, 1],
    ['absent, as on a row admitted before the fact existed', undefined, 1],
  ] as const;
  for (const [mode, context] of Object.entries(contexts)) {
    for (const [label, channelMembership, expected] of cases) {
      reads = 0;
      const h = fakePorts(async (options) => { await options.onDelivered?.(); }, async () => context);
      const job = pendingJob({
        turn: {
          workspaceId: 'T1', channelId: 'C1', channelType: 'channel', threadTs: '1785900000.000100',
          messageTs: '1785900000.000100', userId: 'U1', text: 'question', source: 'app_mention',
          eventId: 'Ev1', contextMode: 'thread', ...(channelMembership ? { channelMembership } : {}),
        },
      });
      assert.equal(await executeTurnJob(job, h.ports, h.options), true, `${mode}, ${label}`);
      assert.equal(reads, expected, `${mode}, ${label}: conversations.info reads`);
    }
  }
});

test('a dispatch that needs reconciliation posts the recovery notice once and settles as an error', async t => {
  const endings = captureEndings(t);
  const h = fakePorts(async (options) => {
    if (options.replayTerminalResult === 'failure') {
      await options.onDelivered?.();
      return;
    }
    throw new AgentPromptFailure('agent', 409, true);
  });
  const job = pendingJob({ dispatchEnvelope: { instanceId: 'agent' } as never });
  assert.equal(await executeTurnJob(job, h.ports, h.options), true);
  assert.equal(h.runs.length, 2);
  assert.equal(h.runs[1]?.replayTerminalResult, 'failure');
  assert.equal(h.runs[1]?.presentationState, h.ports.presentationState);
  assert.deepEqual(endings().map(r => [r.stage, r.cause]), [['dispatch', 'uncertain_write']]);
  assert.deepEqual(h.calls, ['recordAttempt("turn_1",1)', 'markError("turn_1")']);
});

test('pre-dispatch exhaustion keeps the original cause and the rejected failure notice separate', async t => {
  const endings = captureEndings(t);
  const h = fakePorts(async () => { throw new Error('canary'); },
    async () => ({ workspaceId: 'T1', client: { chat: { postMessage: async () => {
      throw new SlackTransportError('chat.postMessage', 'cannot_reply_to_message');
    } } } }));
  await executeTurnJob(pendingJob({ attempts: 1, assignment: { ...pendingJob().assignment,
    agent: { name: 'Agent', id: 'agent' } as never } }), h.ports, h.options);
  assert.deepEqual(endings().map(r => [r.stage, r.swallowedAt, r.notice, r.noticeSlackErrorCode]),
    [['prepare', 'turn_prepare', 'unknown', 'cannot_reply_to_message']]);
});

test('a Slack OAuth resume without a Sessions Run uses its new job ID even when neither recovery post is confirmed', async t => {
  const endings = captureEndings(t);
  const h = fakePorts(async () => { throw new SlackTransportError('chat.postMessage', 'canary_code'); },
    async () => ({ workspaceId: 'T1', client: { chat: { postMessage: async () => { throw new Error('canary'); } } } }));
  const job = pendingJob({
    id: 'oauthresume:canary', attempts: MAX_POST_DISPATCH_ATTEMPTS - 1,
    dispatchEnvelope: { instanceId: 'canary' } as never,
  });
  assert.equal(await executeTurnJob(job, h.ports, h.options), false);
  assert.deepEqual(endings().map(r => [r.runRef, r.kind, r.stage, r.cause, r.notice]),
    [[opaqueRunRef(job.id), 'resumed', 'delivery', 'delivery_failed', 'unknown']]);
});

test('exhausted reattachment posts the recovery notice fresh when the presentation is stuck', async (t) => {
  const endings = captureEndings(t);
  const posted: Array<Record<string, unknown>> = [];
  const client = {
    chat: {
      async postMessage(input: Record<string, unknown>) {
        posted.push(input);
        return { ok: true, ts: '1785900000.000900' };
      },
    },
  } as unknown as WebClient;
  // Every attempt, and the recovery notice replayed through the same
  // presentation, fails the way a stuck terminal does.
  const h = fakePorts(async () => { throw new Error('Slack Agent View presentation requires reconciliation.'); },
    async () => ({ workspaceId: 'T1', client }));
  const job = pendingJob({
    runId: 'run_stuck',
    attempts: MAX_POST_DISPATCH_ATTEMPTS - 1,
    dispatchEnvelope: { instanceId: 'agent' } as never,
  });
  assert.equal(await executeTurnJob(job, h.ports, h.options), false);
  assert.equal(h.runs.length, 2);
  assert.equal(h.runs[1]?.replayTerminalResult, 'failure');
  assert.deepEqual(endings().map(line => [line.stage, line.cause, line.notice]), [['delivery', 'delivery_failed', 'posted']]);
  assert.equal(posted.length, 1, 'the notice reaches the thread once');
  assert.equal(posted[0]!.text, DURABLE_RECOVERY_FAILURE_TEXT);
  assert.equal(posted[0]!.channel, 'D1');
  assert.equal(posted[0]!.thread_ts, '1785900000.000100');
  assert.equal(posted[0]!.client_msg_id, slackClientMessageId('recovery_notice:run_stuck'));
  assert.ok(h.calls.some((call) => call.startsWith('markRecoveryRequired("turn_1","post_dispatch_attempts_exhausted")')));
});

test('the last attempt\'s failure final posts under the sender of the turn\'s replies', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const persona = {
    name: 'Analyst',
    avatarUrl: 'https://chickpea.example/assets/agents/analyst/avatar/1',
    avatarRevision: 1,
  };
  const cases: Array<[string, SlackPresentationOwner | undefined, Record<string, unknown>]> = [
    // Replies of a run owned by Chickpea come from the installation's bot.
    ['chickpea', { kind: 'chickpea' }, {}],
    ['selected Agent', { kind: 'selected_agent', persona }, { username: 'Analyst', icon_url: persona.avatarUrl }],
    // A run with no frozen presentation keeps the Agent's own name, as its replies do.
    ['no presentation', undefined, { username: 'Analyst' }],
  ];
  for (const [label, owner, expected] of cases) {
    const posted: Array<Record<string, unknown>> = [];
    const client = {
      chat: {
        async postMessage(input: Record<string, unknown>) {
          posted.push(input);
          return { ok: true, channel: 'D1', ts: '1785900000.000900' };
        },
      },
    } as unknown as WebClient;
    const h = fakePorts(async () => { throw new Error('Provider openai needs setup before this model can run.'); },
      async () => ({ workspaceId: 'T1', client }));
    const reads: string[] = [];
    (h.ports as { presentationState: unknown }).presentationState = {
      getRunPresentation: async (runId: string) => {
        reads.push(runId);
        return owner ? { schemaVersion: 3, runId, owner } : undefined;
      },
    };
    const job = pendingJob({
      runId: 'run_failed',
      attempts: 1,
      assignment: {
        workspaceId: 'T1',
        channelId: 'D1',
        agentId: 'agent_analyst',
        agent: { id: 'agent_analyst', kind: 'user', revision: 1, name: 'Analyst', instructions: '', enabled: true },
      } as never,
    });
    assert.equal(await executeTurnJob(job, h.ports, h.options), true, label);
    assert.deepEqual(reads, ['run_failed'], `${label}: the run's frozen owner is read`);
    assert.equal(posted.length, 1, `${label}: one failure final`);
    const final = posted[0]!;
    assert.equal(final.text, AGENT_FAILURE_TEXT, label);
    assert.deepEqual(
      { username: final.username, icon_url: final.icon_url },
      { username: expected.username, icon_url: expected.icon_url },
      `${label}: the sender`,
    );
    assert.ok(h.calls.includes('markError("turn_1")'), label);
  }
});

test('the failure final still posts as the Agent when its run presentation cannot be read', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  t.mock.method(console, 'warn', () => undefined);
  const unreadable: Array<[string, () => Promise<never>]> = [
    ['rejects', async () => { throw new Error('presentation store unavailable'); }],
    // A port that throws before it returns a promise.
    ['throws', () => { throw new Error('presentation store unavailable'); }],
  ];
  for (const [label, getRunPresentation] of unreadable) {
    const posted: Array<Record<string, unknown>> = [];
    const client = {
      chat: {
        async postMessage(input: Record<string, unknown>) {
          posted.push(input);
          return { ok: true, channel: 'D1', ts: '1785900000.000900' };
        },
      },
    } as unknown as WebClient;
    const h = fakePorts(async () => { throw new Error('Provider openai needs setup before this model can run.'); },
      async () => ({ workspaceId: 'T1', client }));
    const settingReads: string[] = [];
    const ports = h.ports as { presentationState: unknown; settingsStore: unknown };
    ports.presentationState = { getRunPresentation };
    // The pinned public URL the replies' footer links to.
    ports.settingsStore = {
      getSetting: async (key: string) => {
        settingReads.push(key);
        return 'https://chickpea.example/';
      },
    };
    const job = pendingJob({
      runId: 'run_failed',
      attempts: 1,
      assignment: {
        workspaceId: 'T1',
        channelId: 'D1',
        agentId: 'agent_analyst',
        agent: { id: 'agent_analyst', kind: 'user', revision: 1, name: 'Analyst', instructions: '', enabled: true },
      } as never,
    });
    assert.equal(await executeTurnJob(job, h.ports, h.options), true, label);
    assert.equal(posted.length, 1, `${label}: one failure final`);
    assert.equal(posted[0]!.text, AGENT_FAILURE_TEXT, label);
    assert.equal(posted[0]!.username, 'Analyst', label);
    assert.equal(settingReads.length, 1, `${label}: the injected settings store resolves the public URL`);
    assert.ok(h.calls.includes('markError("turn_1")'), label);
  }
});

test('a yielded observation restores its attempt count and stays pending without a retry', async () => {
  const controller = new AbortController();
  let observing = false;
  const h = fakePorts(async (options) => {
    assert.equal(options.observationSignal, controller.signal);
    options.onObservationStarted?.();
    throw new AgentObservationYield();
  });
  const job = pendingJob({
    attempts: 3,
    dispatchEnvelope: { instanceId: 'agent' } as never,
    dispatchReceipt: { submissionId: 'submission_1', acceptedAt: new Date().toISOString() } as never,
  });
  const settled = await executeTurnJob(job, h.ports, {
    ...h.options,
    control: { signal: controller.signal, observing: () => { observing = true; } },
  });
  assert.equal(settled, false);
  assert.equal(observing, true);
  assert.deepEqual(h.calls, ['recordAttempt("turn_1",4)', 'recordAttempt("turn_1",3)']);
  assert.deepEqual(h.retries, [], 'a yield is not a failed attempt');
});

/**
 * The same contract against a thread runner's port set: every write answers
 * asynchronously (an RPC to the state store), the local stores are omitted,
 * and the runner's registry and dispatch route are passed through.
 */
function runnerPorts(script: RunTurnScript) {
  const h = fakePorts(script);
  const asyncOf = <T extends Record<string, unknown>>(port: T) => Object.fromEntries(
    Object.entries(port).map(([name, method]) => [name, async (...args: unknown[]) => {
      await Promise.resolve();
      return (method as (...values: unknown[]) => unknown)(...args);
    }]),
  );
  const ports = h.ports as unknown as Record<string, unknown>;
  const prepared: unknown[] = [];
  const envelopes: unknown[] = [];
  const archives: unknown[] = [];
  ports.turnJobs = {
    ...asyncOf(ports.turnJobs as Record<string, unknown>),
    prepareFlueDispatch: async (
      _id: string, _message: string, observation: unknown,
      _images: unknown, _lists: unknown, turnEnvelope: unknown, threadFileIds: unknown,
    ) => {
      prepared.push(observation);
      envelopes.push(turnEnvelope);
      archives.push(threadFileIds);
      return { instanceId: 'agent' };
    },
  };
  ports.slack = asyncOf(ports.slack as Record<string, unknown>);
  for (const local of ['settingsStore', 'usageStore', 'workStore', 'appStores', 'managementApproval']) {
    delete ports[local];
  }
  const statusRegistry = { runner: true };
  ports.statusRegistry = statusRegistry;
  const options: TurnExecutionOptions = {
    ...h.options,
    latency: { lane: 'cloudflare', executor: 'runner' },
    observationRoute: { executor: 'runner', runnerKey: 'T1:D1:1785900000.000100' },
  };
  return { ...h, options, prepared, envelopes, archives, statusRegistry };
}

test('runner ports: a delivered turn records the same writes and passes its registry and route', async () => {
  const h = runnerPorts(async (options) => {
    await options.flueDispatch?.prepare('hello', { generation: 'g1' }, undefined, undefined,
      { envelope: 'frozen' } as never, ['F0Q3PACK001']);
    await options.onInteractionIntent?.({ disposition: 'work' } as never);
    await options.onDelivered?.('completed' as never);
  });
  const latency = { ...h.options.latency, handoffMs: 1_900 };
  assert.equal(await executeTurnJob(pendingJob(), h.ports, { ...h.options, latency }), true);
  assert.deepEqual(h.calls.map((call) => call.replace(/\(.*/, '')), [
    'recordAttempt', 'recordInteractionIntent', 'setActiveWork', 'markDelivered', 'setActiveWork',
    'telemetry',
  ]);
  const [run] = h.runs;
  assert.equal(run?.statusRegistry, h.statusRegistry);
  assert.equal(run?.settingsStore, undefined, 'the runner reaches settings over RPC');
  assert.deepEqual(run?.turnLatency, {
    admittedAt: 1_785_900_000_000,
    receivedAt: 1_785_899_999_000,
    handoffMs: 1_900,
    lane: 'cloudflare',
    executor: 'runner',
  }, "the runner's hand-off delay reaches turn_latency with the row's times");
  assert.deepEqual(h.prepared, [{
    generation: 'g1', executor: 'runner', runnerKey: 'T1:D1:1785900000.000100',
  }], 'the dispatch records where observed activity must go');
  assert.deepEqual(h.envelopes, [{ envelope: 'frozen' }], 'the turn envelope is forwarded too');
  assert.deepEqual(h.archives, [['F0Q3PACK001']], 'and the conversation\'s archive file IDs');
});

test('runner ports: a failure after the final is posted never re-runs the turn', async () => {
  const h = runnerPorts(async (options) => {
    await options.onDelivered?.('completed' as never);
    throw new Error('post-delivery cleanup failed');
  });
  assert.equal(await executeTurnJob(pendingJob(), h.ports, h.options), true);
  assert.deepEqual(h.retries, []);
  assert.deepEqual(h.calls.filter((call) => !call.startsWith('telemetry')),
    ['recordAttempt("turn_1",1)', 'markDelivered("turn_1")']);
});

test('runner ports: a yield restores the attempt count exactly as the alarm does', async () => {
  const controller = new AbortController();
  const h = runnerPorts(async () => { throw new AgentObservationYield(); });
  const job = pendingJob({
    attempts: 2,
    dispatchEnvelope: { instanceId: 'agent' } as never,
    dispatchReceipt: { submissionId: 'submission_1', acceptedAt: new Date().toISOString() } as never,
  });
  const settled = await executeTurnJob(job, h.ports, {
    ...h.options,
    control: { signal: controller.signal, observing: () => {} },
  });
  assert.equal(settled, false);
  assert.deepEqual(h.calls, ['recordAttempt("turn_1",3)', 'recordAttempt("turn_1",2)']);
  assert.deepEqual(h.retries, []);
});

test('runner ports: an approval turn gets the state-store approval RPC, not a local runtime', async () => {
  const h = runnerPorts(async (options) => {
    await options.onDelivered?.('completed' as never);
  });
  const requests: unknown[] = [];
  const invoke: NonNullable<TurnExecutionPorts['invokeManagementApproval']> = async (request) => {
    requests.push(request);
    return { kind: 'message', text: 'Applied the approved changes.' };
  };
  (h.ports as unknown as Record<string, unknown>).invokeManagementApproval = invoke;
  assert.equal(await executeTurnJob(pendingJob(), h.ports, h.options), true);
  const [run] = h.runs;
  assert.equal(run?.invokeManagementApproval, invoke, 'the executor forwards the runner approval port');
  assert.equal(run?.managementApproval, undefined, 'a runner has no local management runtime');
  assert.deepEqual(requests, [], 'forwarding alone never applies anything');
});

test('a platform reset surfacing after a code-update yield began is the same free yield, with its cause named', async (t) => {
  const infos: unknown[][] = [];
  t.mock.method(console, 'info', (...args: unknown[]) => { infos.push(args); });
  const errors: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { errors.push(args); });
  for (const thrown of [
    // A write the turn made directly (the old runner's own storage went away).
    new Error('Durable Object reset because its code was updated.'),
    // The read of the reset agent object, wrapped as a transport interruption.
    new AgentPromptFailure('agent', 503, false, true,
      new Error('Internal error in Durable Object storage caused object to be reset; reference = x')),
  ]) {
    const controller = new AbortController();
    const h = fakePorts(async () => {
      controller.abort(new Error('code update'));
      throw thrown;
    });
    const job = pendingJob({
      attempts: 1,
      dispatchEnvelope: { instanceId: 'agent' } as never,
      dispatchReceipt: { submissionId: 'submission_1', acceptedAt: new Date().toISOString() } as never,
    });
    const settled = await executeTurnJob(job, h.ports, {
      ...h.options,
      control: { signal: controller.signal, observing: () => undefined },
    });
    assert.equal(settled, false);
    assert.deepEqual(h.calls, ['recordAttempt("turn_1",2)', 'recordAttempt("turn_1",1)'],
      'the attempt is restored: no reattachment budget spent');
    assert.deepEqual(h.retries, []);
  }
  assert.equal(errors.length, 0, 'no "durable reattachment failed"');
  assert.deepEqual(infos.map((args) => (args[1] as { interruptedBy: unknown }).interruptedBy), [
    [{ kind: 'Error', platformReset: 'code_updated' }],
    [{ kind: 'AgentPromptFailure' }, { kind: 'Error', platformReset: 'storage_reset' }],
  ]);
});

test('a settled failure after the yield began keeps its meaning', async () => {
  const controller = new AbortController();
  const h = fakePorts(async () => {
    controller.abort(new Error('code update'));
    throw new AgentPromptFailure('provider');
  });
  const job = pendingJob({
    attempts: 1,
    dispatchEnvelope: { instanceId: 'agent' } as never,
    dispatchReceipt: { submissionId: 'submission_1', acceptedAt: new Date().toISOString() } as never,
  });
  await executeTurnJob(job, h.ports, {
    ...h.options,
    control: { signal: controller.signal, observing: () => undefined },
  });
  assert.ok(!h.calls.includes('recordAttempt("turn_1",1)'), 'a decided failure is not a yield');
});

test('a bug in this code after the yield began is not a free yield', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  t.mock.method(console, 'warn', () => undefined);
  const controller = new AbortController();
  const h = fakePorts(async () => {
    controller.abort(new Error('code update'));
    throw new TypeError('Cannot read properties of undefined');
  });
  const job = pendingJob({
    attempts: 1,
    dispatchEnvelope: { instanceId: 'agent' } as never,
    dispatchReceipt: { submissionId: 'submission_1', acceptedAt: new Date().toISOString() } as never,
  });
  await executeTurnJob(job, h.ports, {
    ...h.options,
    control: { signal: controller.signal, observing: () => undefined },
  });
  assert.deepEqual(h.calls, ['recordAttempt("turn_1",2)'], 'the attempt is spent, not restored');
  assert.equal(h.retries.length, 1, 'retained for durable reattachment as before');
});

test('a delivered Channel reply hands its teammate asks over after the row is settled, and a stopped one asks nobody', async () => {
  const channelJob = pendingJob({
    turn: {
      workspaceId: 'T1', channelId: 'C1', channelType: 'channel', threadTs: '1785900000.000100',
      messageTs: '1785900000.000100', userId: 'U1', text: 'question', source: 'agent_mention',
      eventId: 'Ev1', contextMode: 'thread',
    },
    assignment: {
      agentId: 'agent_support', runtimeContract: 'chickpea-v1', agent: { kind: 'user' },
      teammates: [{ name: 'Finance', handle: 'finance', userGroupId: 'SFINANCE' }],
    } as never,
  });
  // A stop that reached the run after it finished (raced) asks nobody either.
  const cases = [
    ['completed', 1, false],
    ['stopped', 0, false],
    ['completed', 0, true],
  ] as const;
  for (const [outcome, expected, raced] of cases) {
    const h = fakePorts(async (options) => {
      await options.onPublicMessageDelivered?.({ messageTs: '1785900000.000200', text: '@finance Q3?' });
      await options.onDelivered?.(outcome as never);
    }, async () => ({
      workspaceId: 'T1',
      transportMode: 'gateway',
      client: { conversations: { info: async () => ({ ok: true, channel: { id: 'C1', is_member: true } }) } },
    }));
    const dispatched: string[] = [];
    (h.ports as { config: unknown }).config = { putSlackPublicContext: async () => undefined };
    h.ports.dispatchAgentAsks = async (request) => {
      dispatched.push(`${request.fromAgentId}:${request.deliveries.map(({ text }) => text).join('|')}`);
      h.calls.push('dispatchAgentAsks');
    };
    const options = raced ? { ...h.options, stopRecorded: async () => true } : h.options;
    assert.equal(await executeTurnJob(channelJob, h.ports, options), true);
    assert.equal(dispatched.length, expected, `${outcome}${raced ? ' (raced stop)' : ''}`);
    if (expected) {
      assert.deepEqual(dispatched, ['agent_support:@finance Q3?']);
      assert.ok(h.calls.indexOf('markDelivered("turn_1")') < h.calls.indexOf('dispatchAgentAsks'));
    }
  }
});

test('a delivered front-desk hand-off is admitted once its line is settled; a stopped, raced, or failed run hands nothing over', async () => {
  const cases = [
    ['succeeded', 1, false],
    ['stopped', 0, false],
    ['failed', 0, false],
    ['succeeded', 0, true],
  ] as const;
  for (const [outcome, expected, raced] of cases) {
    const h = fakePorts(async (options) => {
      options.onFrontDeskHandoff?.({
        turn: pendingJob().turn, fromAgentId: 'chickpea', agentId: 'agent_support', agentName: 'Support Desk',
      });
      await options.onDelivered?.(outcome);
    });
    const dispatched: string[] = [];
    h.ports.dispatchFrontDeskHandoff = async (request) => {
      dispatched.push(`${request.fromAgentId}->${request.agentId}`);
      h.calls.push('dispatchFrontDeskHandoff');
    };
    const options = raced ? { ...h.options, stopRecorded: async () => true } : h.options;
    assert.equal(await executeTurnJob(pendingJob(), h.ports, options), true);
    assert.equal(dispatched.length, expected, `${outcome}${raced ? ' (raced stop)' : ''}`);
    if (expected) {
      assert.deepEqual(dispatched, ['chickpea->agent_support']);
      assert.ok(h.calls.indexOf('markDelivered("turn_1")') < h.calls.indexOf('dispatchFrontDeskHandoff'));
    }
  }
});

test('a succeeded delivery on an installation tells its host once, after the row is settled; other outcomes and standalone tell nobody', async (t) => {
  t.after(() => resetHostedActivityForTests());
  const scoped = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: 'inst_executor' });
  const cases = [
    ['succeeded', scoped, ['inst_executor']],
    ['no_op', scoped, []],
    ['failed', scoped, []],
    ['stopped', scoped, []],
    ['succeeded', {}, []],
  ] as const;
  for (const [outcome, env, expected] of cases) {
    const label = `${outcome} on ${env === scoped ? 'an installation' : 'standalone'}`;
    const h = fakePorts(async (options) => { await options.onDelivered?.(outcome); });
    h.ports.env = env;
    const reported: string[] = [];
    configureHostedActivity({
      interactiveDelivered: (installationId) => {
        reported.push(installationId);
        h.calls.push('reported');
      },
    });
    assert.equal(await executeTurnJob(pendingJob(), h.ports, h.options), true, label);
    assert.deepEqual(reported, expected, label);
    if (expected.length) {
      assert.deepEqual(h.calls.slice(-3), ['markDelivered("turn_1")', 'telemetry(run_completed)', 'reported'], label);
    }
  }
});

const CREDITED_BACK = 'Usage for this reply was credited back to your plan.';

/**
 * A hosted turn whose every reattachment fails, on its last attempt: the
 * executor gives up and posts the recovery text, through the run's
 * presentation when it `replays`, fresh in the thread when it is `stuck`.
 * A `settlement` is the run's own ending, which each attempt replays.
 * Returns the text each way and the host's credit-backs.
 */
async function givenUpHostedTurn(
  t: TestContext,
  answer: CreditBackOutcome,
  receipt: boolean,
  presentation: 'replays' | 'stuck' = 'replays',
  settlement?: FlueSettlementCheckpointV1,
  runtimePlan?: RuntimePlanV2,
) {
  const creditBacks = hostedCreditBacks(t, answer);
  const replayed: Array<string | undefined> = [];
  const posted: Array<Record<string, unknown>> = [];
  const client = {
    chat: {
      async postMessage(input: Record<string, unknown>) {
        posted.push(input);
        return { ok: true, ts: '1785900000.000900' };
      },
    },
  } as unknown as WebClient;
  const h = fakePorts(async (options) => {
    if (presentation === 'stuck') throw new Error('Slack Agent View presentation requires reconciliation.');
    if (options.replayTerminalResult !== 'failure') throw new Error('Flue read failed');
    replayed.push(options.replayText);
    await options.onDelivered?.();
  }, async () => ({ workspaceId: 'T1', client }));
  h.ports.env = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: 'inst_executor' });
  const job = pendingJob({
    attempts: MAX_POST_DISPATCH_ATTEMPTS - 1,
    dispatchEnvelope: { instanceId: 'agent' } as never,
    ...(receipt
      ? { dispatchReceipt: { submissionId: 'sub_given_up', acceptedAt: '2026-10-08T00:00:00.000Z', uid: 'uid_given_up' } }
      : {}),
    ...(settlement ? { flueSettlement: settlement } : {}),
    ...(runtimePlan ? { runtimePlan } : {}),
  });
  assert.equal(await executeTurnJob(job, h.ports, h.options), presentation === 'replays');
  return { replayed, posted, creditBacks };
}

/** A hosted installation whose host gives `answer` to every credit-back, recorded in order. */
function hostedCreditBacks(t: TestContext, answer: CreditBackOutcome) {
  const creditBacks: Array<{ run: RunRef; reason: CreditBackReason }> = [];
  configurePlatformFunding({
    ...EVERY_PROVIDER_FUNDED,
    funding: async () => 'customer',
    admit: async () => 'admitted',
    charge: async () => undefined,
    ...NO_RUN_FEES,
    creditBack: async (run, reason) => { creditBacks.push({ run, reason }); return answer; },
  });
  t.after(() => resetPlatformFundingForTests());
  return creditBacks;
}

/** Only the funding of the plan a turn froze decides a give-up. */
const PLATFORM_PLAN = {
  modelCredential: { credentialRefId: 'platform:anthropic', version: 1, providerId: 'anthropic', fundingSource: 'platform' },
} as RuntimePlanV2;

test('a hosted turn the executor gives up on is credited back as evicted, and its recovery text says so', async (t) => {
  const { replayed, creditBacks } = await givenUpHostedTurn(
    t, { kind: 'credited', usageMicros: 80_000 as UsageMicros }, true,
  );
  assert.deepEqual(replayed, [`${DURABLE_RECOVERY_FAILURE_TEXT} ${CREDITED_BACK}`]);
  assert.deepEqual(creditBacks, [{ run: { installationId: 'inst_executor', runId: 'sub_given_up' }, reason: 'evicted' }]);
});

test('a given-up hosted turn whose presentation is stuck posts the credited-back notice fresh', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const { replayed, posted, creditBacks } = await givenUpHostedTurn(
    t, { kind: 'credited', usageMicros: 80_000 as UsageMicros }, true, 'stuck',
  );
  assert.deepEqual(replayed, []);
  assert.deepEqual(posted.map((post) => post.text), [`${DURABLE_RECOVERY_FAILURE_TEXT} ${CREDITED_BACK}`]);
  assert.deepEqual(creditBacks, [{ run: { installationId: 'inst_executor', runId: 'sub_given_up' }, reason: 'evicted' }]);
});

test('a given-up turn whose replayed ending is out of usage is not credited back', async (t) => {
  const { replayed, creditBacks } = await givenUpHostedTurn(
    t, { kind: 'credited', usageMicros: 80_000 as UsageMicros }, true, 'replays',
    { outcome: 'failed', settledAt: 1_785_900_000_000, failureKind: 'credits-exhausted' },
  );
  assert.deepEqual(replayed, [DURABLE_RECOVERY_FAILURE_TEXT]);
  assert.deepEqual(creditBacks, []);
});

test('a given-up turn whose replayed ending is a sandbox crash is credited back as one', async (t) => {
  const { replayed, creditBacks } = await givenUpHostedTurn(
    t, { kind: 'credited', usageMicros: 80_000 as UsageMicros }, true, 'replays',
    { outcome: 'failed', settledAt: 1_785_900_000_000, failureKind: 'sandbox' },
  );
  assert.deepEqual(replayed, [`${DURABLE_RECOVERY_FAILURE_TEXT} ${CREDITED_BACK}`]);
  assert.deepEqual(creditBacks, [{ run: { installationId: 'inst_executor', runId: 'sub_given_up' }, reason: 'sandbox' }]);
});

test('a given-up turn whose replayed ending is invalid output after a tool call is not credited back', async (t) => {
  const { replayed, creditBacks } = await givenUpHostedTurn(
    t, { kind: 'credited', usageMicros: 80_000 as UsageMicros }, true, 'replays',
    { outcome: 'failed', settledAt: 1_785_900_000_000, failureKind: 'invalid-output', toolCallCount: 1 }, PLATFORM_PLAN,
  );
  assert.deepEqual(replayed, [DURABLE_RECOVERY_FAILURE_TEXT]);
  assert.deepEqual(creditBacks, []);
});

test('a given-up platform-funded turn whose replayed ending is invalid output before any tool call is credited back as the provider\'s', async (t) => {
  const { replayed, creditBacks } = await givenUpHostedTurn(
    t, { kind: 'credited', usageMicros: 80_000 as UsageMicros }, true, 'replays',
    { outcome: 'failed', settledAt: 1_785_900_000_000, failureKind: 'invalid-output' }, PLATFORM_PLAN,
  );
  assert.deepEqual(replayed, [`${DURABLE_RECOVERY_FAILURE_TEXT} ${CREDITED_BACK}`]);
  assert.deepEqual(creditBacks, [{ run: { installationId: 'inst_executor', runId: 'sub_given_up' }, reason: 'provider' }]);
});

test('a turn given up in the attempt that froze its plan is credited back by that plan\'s funding', async (t) => {
  const creditBacks = hostedCreditBacks(t, { kind: 'credited', usageMicros: 80_000 as UsageMicros });
  const replayed: Array<string | undefined> = [];
  const h = fakePorts(async (options) => {
    if (options.replayTerminalResult === 'failure') {
      replayed.push(options.replayText);
      await options.onDelivered?.();
      return;
    }
    await options.onRuntimePlan?.(PLATFORM_PLAN);
    const dispatch = options.flueDispatch!;
    dispatch.dispatchReceipt = { submissionId: 'sub_frozen', acceptedAt: '2026-10-08T00:00:00.000Z', uid: 'uid_frozen' };
    dispatch.flueSettlement = { outcome: 'failed', settledAt: 1_785_900_000_000, failureKind: 'provider' };
    throw new AgentPromptFailure('agent', 409, true);
  });
  h.ports.env = scopeInstallationEnv({ CHICKPEA_TENANCY: 'installation' }, { installationId: 'inst_executor' });
  Object.assign(h.ports.turnJobs, {
    freezeRuntimePlan: async (_id: string, runtimePlan: RuntimePlanV2) => ({ runtimePlan, instanceId: 'agent' }),
  });

  assert.equal(await executeTurnJob(pendingJob({ dispatchEnvelope: { instanceId: 'agent' } as never }), h.ports, h.options), true);
  assert.deepEqual(replayed, [`${DURABLE_RECOVERY_FAILURE_TEXT} ${CREDITED_BACK}`]);
  assert.deepEqual(creditBacks, [{ run: { installationId: 'inst_executor', runId: 'sub_frozen' }, reason: 'provider' }]);
});

test('a given-up run with nothing to credit back posts the plain recovery text', async (t) => {
  const { replayed, creditBacks } = await givenUpHostedTurn(t, { kind: 'nothing' }, true);
  assert.deepEqual(replayed, [DURABLE_RECOVERY_FAILURE_TEXT]);
  assert.equal(creditBacks.length, 1);
});

test('a given-up turn with no receipt asks the host nothing', async (t) => {
  const { replayed, creditBacks } = await givenUpHostedTurn(
    t, { kind: 'credited', usageMicros: 80_000 as UsageMicros }, false,
  );
  assert.deepEqual(replayed, [DURABLE_RECOVERY_FAILURE_TEXT]);
  assert.deepEqual(creditBacks, []);
});

test("the installation is resolved for the turn's Agent and the speaker its admission stored", async () => {
  const seen: Array<[string, SlackRunSpeaker | undefined]> = [];
  const h = fakePorts(async (options) => { await options.onDelivered?.('completed' as never); }, async (workspaceId: string, run?: SlackRunSpeaker) => {
    seen.push([workspaceId, run]);
    return { workspaceId, client: {} as WebClient } as never;
  });
  const job = pendingJob();
  job.turn.speaker = { kind: 'own_bot', botUserId: 'UANALYSTBOT' };
  assert.equal(await executeTurnJob(job, h.ports, h.options), true);
  assert.equal(await executeTurnJob(pendingJob({ id: 'turn_2' }), h.ports, h.options), true);
  assert.deepEqual(seen, [
    ['T1', { agentId: 'analyst', speaker: { kind: 'own_bot', botUserId: 'UANALYSTBOT' } }],
    ['T1', { agentId: 'analyst' }],
  ], 'a row stored before its speaker resolves by its Agent alone');
});

test('a queued teammate reaches the ordinary turn executor', async () => {
  const actors: unknown[] = [];
  const h = fakePorts(async options => {
    actors.push('run');
    await options.onDelivered?.('completed' as never);
  });
  const job = pendingJob({ attempts: 1 });
  job.turn.actorMembershipId = 'other';
  job.assignment.model = 'anthropic/claude-sonnet-4-6';
  assert.equal(await executeTurnJob(job, h.ports, h.options), true);
  assert.deepEqual(actors, ['run']);
  assert.deepEqual(h.retries, []);
});
