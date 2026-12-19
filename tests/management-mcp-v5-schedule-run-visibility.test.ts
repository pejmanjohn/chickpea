import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { createMcpHandler } from '@modelcontextprotocol/server';
import { WebClient } from '@slack/web-api';

import type { McpAuthenticatedPrincipal } from '../src/auth/mcp-oauth-routes.ts';
import { createWorkspaceManagementMcpServer } from '../src/management/mcp.ts';
import { getAgentRunOutput } from '../src/management/mcp-v5/run-history-schemas.ts';
import { listScheduleRunsOutput } from '../src/management/mcp-v5/schedule-runs-schemas.ts';
import { liveRunHistorySources } from '../src/management/run-history-live.ts';
import type { WorkspaceManagementService, WorkspaceManagementServiceInput } from '../src/management/service.ts';
import { deliverRoutineResult, type RoutineThreadRecord } from '../src/routines/delivery.ts';
import { ROUTINE_LIMITS } from '../src/routines/limits.ts';
import type { RoutineRuntimeAccess } from '../src/routines/runtime.ts';
import type { RoutineAgentSettlementV1, RoutineDefinition, RoutineRun } from '../src/routines/types.ts';
import type { SlackChannel } from '../src/slack/transport/types.ts';
import { SqliteUsageStore } from '../src/usage/store.ts';
import { authorityFixture, createAgent, grant, NOW, type Person } from './helpers/management-authority-fixture.ts';

/**
 * Who may open a Channel schedule run that has no ledger row, as on Chickpea
 * Cloud (docs/design/schedule-run-visibility.md): get_agent_run's verdict on
 * it, and that list_schedule_runs hands out an agentRunId only for a run
 * get_agent_run opens for the same caller.
 */

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const BRIEFS = 'C_BRIEFS';
const ELSEWHERE = 'C_ELSEWHERE';
const AGENT = 'agent_research';
const PUBLIC: Omit<SlackChannel, 'id'> = { name: 'briefs', private: false, member: true, archived: false };

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, any> & { error?: Record<string, unknown> };
  isError?: boolean;
};
type Call = (name: string, args?: Record<string, unknown>) => Promise<ToolResult>;
type Receipt = Record<string, any> & { runId: string; agentRunId?: string | undefined };

const ACCESS: RoutineRuntimeAccess = {
  config: { agentId: AGENT, model: 'anthropic/claude-sonnet-4', agent: { id: AGENT, name: 'Research' } } as never,
  accessHash: 'a'.repeat(64),
  botToken: 'xoxb-test',
  botUserId: 'UCHICKPEA1',
};

const THREAD_RECORD = {
  getWorkspaceInstallation: async () => ({ appId: 'ACHICKPEA1', runtimeContract: 'legacy' }),
  putSlackPublicContext: async () => {},
  putAgentThreadRoute: async () => {},
} as unknown as RoutineThreadRecord;

/**
 * A workspace whose Owner can change the Agent and whose Member can only use
 * it. Slack's word on each Channel, the Channels the Member is in, and the
 * ledger's record of a run are the test's to change.
 */
const clocked = new WeakSet<TestContext>();

async function harness(t: TestContext, suffix: string) {
  // Runs start at the fixture's NOW, and run history's 90-day window reads the clock: hold the clock there.
  if (!clocked.has(t)) {
    clocked.add(t);
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
  }
  let fixture: Awaited<ReturnType<typeof authorityFixture>> | undefined;
  const usage = new SqliteUsageStore(':memory:');
  const channels: Record<string, Omit<SlackChannel, 'id'>> = { [BRIEFS]: { ...PUBLIC }, [ELSEWHERE]: { ...PUBLIC, name: 'elsewhere' } };
  const memberIn = new Set<string>([BRIEFS]);
  /** Ledger rows by canonical run id; none, as on Cloud, unless a test adds one. */
  const ledger = new Map<string, boolean>();
  const threads: NonNullable<WorkspaceManagementServiceInput['directScheduleThreads']> = {
    open: async ({ slackUserId }) => `D_${slackUserId}`,
    start: async () => '1800000000.000100',
    withdraw: async () => {},
  };
  const f = await authorityFixture(suffix, {
    directScheduleThreads: threads,
    slackFacts: async () => ({
      async lookupChannel(channelId) {
        const channel = channels[channelId];
        if (!channel) throw new Error('channel_not_found');
        return { id: channelId, ...channel };
      },
      async listMemberChannels() {
        return new Set(memberIn);
      },
    }),
    discoverSlackChannels: async () => ({
      truncated: false,
      channels: [...memberIn].map((id) => ({ id, name: id, isPrivate: channels[id]?.private === true, isMember: true })),
    }),
    runHistory: async () => ({
      ...liveRunHistorySources({
        env: undefined,
        identity: { getAuthControl: async () => undefined },
        config: { listSlackPublicContext: async () => [] },
        usage: () => usage,
        work: () => ({
          getRunVisibilities: async (runIds) => runIds.flatMap((runId) =>
            ledger.has(runId) ? [{ runId, public: ledger.get(runId)! }] : []),
        }),
        routines: () => fixture!.routines,
      }),
      handleSecret: async () => ({ secret: 'schedule-run-visibility-secret-0123456789abcdef', installationId: 'standalone' }),
    }),
  });
  fixture = f;
  t.after(() => f.close());
  await createAgent(f, f.owner, AGENT, { name: 'Research' });
  await grant(f, AGENT, BRIEFS);
  const posted: Array<{ channel: string; ts: string }> = [];
  const slack = new WebClient('xoxb-test', {
    slackApiUrl: 'https://slack.invalid/api/', retryConfig: { retries: 0 },
    fetch: async (_url, init) => {
      const args = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')));
      const message = { channel: args.channel!, ts: `1800${String(posted.length + 1).padStart(6, '0')}.000100` };
      posted.push(message);
      return new Response(JSON.stringify({ ok: true, ...message }), { headers: { 'content-type': 'application/json' } });
    },
  });
  let runs = 0;
  const store = f.routines;
  const h = {
    f,
    channels,
    memberIn,
    ledger,
    owner: mcpCaller(f.service, f.owner, 'owner', suffix),
    member: mcpCaller(f.service, f.member, 'member', suffix),
    /** A daily brief the Owner set to post in `channelId`. */
    async channelSchedule(channelId = BRIEFS): Promise<RoutineDefinition> {
      const routine = await store.save({
        actorId: f.owner.membership.id, actorClass: 'member', workspaceId: f.workspaceId, channelId,
        draft: {
          action: 'create', routineId: `routine_brief_${channelId.toLowerCase()}`,
          definition: {
            name: 'Daily brief', description: '', taskText: 'Summarize yesterday.',
            triggerKind: 'schedule', scheduleInput: 'Every day at 9am',
            scheduleJson: JSON.stringify({ version: 1, kind: 'cron', expression: '0 9 * * *' }),
            timezone: 'UTC', outputPolicy: 'post', authorityMode: 'live_channel_v1',
          },
          nextRunAt: NOW + 9 * HOUR, projectedDailyStarts: 1,
          reservations: [{ windowStart: NOW + 9 * HOUR, count: 1 }],
        },
        idempotencyKey: `create:brief:${channelId}`,
      }, 'system');
      await f.config.putAgentScheduleReference({
        scheduleId: routine.id, agentId: AGENT, workspaceId: f.workspaceId, channelId,
        createdByMembershipId: f.owner.membership.id, runsAsMembershipId: f.owner.membership.id,
        authorityReceiptId: 'receipt_brief', requiredConnectionAccountIds: [], state: 'active',
      }, undefined, 'system');
      return routine;
    },
    /**
     * A run of `routine` that ended as `ends` says, with the usage operation
     * execution records when a run starts (routines/execution.ts): its
     * Channel is the schedule's, unless `ranIn` names another.
     */
    async run(routine: RoutineDefinition, ends: 'posted' | 'posted_nothing' | 'failed' | 'running', options: {
      agentId?: string;
      runsAs?: Person;
      ranIn?: string;
      /** The Channel the run's own record names its post in, when not the schedule's. */
      postedIn?: string;
      /** The run's canonical id, for a run the ledger has a row for. */
      canonicalRunId?: string;
      recordUsage?: boolean;
    } = {}): Promise<RoutineRun> {
      runs += 1;
      const runId = `rrun_visibility_${runs}`;
      const at = NOW + runs * HOUR;
      const agentId = options.agentId ?? AGENT;
      const runsAs = (options.runsAs ?? f.owner).membership.id;
      await store.createOccurrence({
        runId, idempotencyKey: `run:${runId}`, routineId: routine.id, routineVersion: routine.version,
        scheduledFor: at, triggerSource: 'schedule', queuedAt: at, deadlineAt: at + ROUTINE_LIMITS.occurrenceDeadlineMs,
      });
      const admission = await store.startAdmissionAttempt({ occurrenceId: runId, owner: 'test', invokeStartedAt: at, leaseUntil: at + 30_000 });
      await store.prepareAgentDispatch({
        occurrenceId: runId, attempt: admission.attempt, startedAt: at,
        envelope: { schemaVersion: 1, attemptId: admission.attemptId, instanceId: `inst_${runId}`,
          idempotencyKey: admission.attemptId, message: 'Run the saved task.', initialData: null },
        resolvedAccessHash: 'a'.repeat(64), resolvedAgentId: agentId,
        resolvedAuthorityReceiptId: 'receipt_brief', resolvedRunsAsMembershipId: runsAs,
        model: 'openai/test', traceId: runId,
      });
      if (options.recordUsage !== false) {
        const direct = routine.destination.kind === 'direct_thread';
        await usage.admitOperation({
          operationId: runId, operationKind: 'routine_run', sourceId: runId, startedAt: at,
          ...(options.canonicalRunId ? { runId: options.canonicalRunId } : {}),
          installationId: 'standalone', workspaceId: f.workspaceId, agentId, agentLabel: 'Research',
          channelId: options.ranIn ?? routine.channelId, channelLabel: direct ? null : routine.channelId,
          conversationKind: direct ? 'direct_message' : 'named_channel',
          routineId: routine.id, routineRunId: runId, routineLabel: routine.name,
          requesterMembershipId: runsAs, executionPrincipalId: agentId,
          requestedProvider: 'openai', requestedModel: 'test', credentialRefId: null, credentialVersion: null,
        });
      }
      if (ends === 'running') return (await store.getRun(runId))!;
      if (ends === 'failed') {
        return store.transitionRun({
          occurrenceId: runId, from: ['running'], to: 'failed', at, failureClass: 'tool_failed', publicError: 'A tool failed.',
        });
      }
      await store.recordAgentSettlement({ occurrenceId: runId, settlement: settled(at, ends === 'posted' ? 'succeeded' : 'no_op') });
      if (ends === 'posted') {
        await deliverRoutineResult({
          store, run: (await store.getRun(runId))!, access: ACCESS, message: 'Daily brief',
          routine: options.postedIn
            ? { ...routine, channelId: options.postedIn, destination: { kind: 'channel', channelId: options.postedIn } }
            : routine,
          changeKeyHash: null, now: () => at, threadRecord: THREAD_RECORD,
        }, slack);
      }
      return store.transitionRun({
        occurrenceId: runId, from: ['running'], to: ends === 'posted' ? 'succeeded' : 'no_op', at,
        changeKeyHash: null, suppressedAsNoOp: ends === 'posted_nothing',
      });
    },
    /** The schedule's receipts as `call` reads them, by run. */
    async receipts(call: Call, routine: RoutineDefinition): Promise<Map<string, Receipt>> {
      const result = await call('list_schedule_runs', { scheduleId: routine.id });
      assert.notEqual(result.isError, true, JSON.stringify(result));
      const listed = listScheduleRunsOutput.parse(result.structuredContent);
      return new Map(listed.runs.map((receipt) => [receipt.runId, receipt]));
    },
  };
  return h;
}

function mcpCaller(service: WorkspaceManagementService, person: Person, role: 'owner' | 'member', suffix: string): Call {
  const principal: McpAuthenticatedPrincipal = {
    betterAuthUserId: person.binding.betterAuthUserId ?? `ba_${role}`,
    userId: person.user.id,
    membershipId: person.membership.id,
    organizationId: person.membership.organizationId,
    role,
    clientId: `client_${suffix}`,
  };
  const handler = createMcpHandler(
    () => createWorkspaceManagementMcpServer({ principal, service, baseUrl: 'https://chickpea.example.test' }),
    { legacy: 'stateless' },
  );
  return async (name, args = {}) => {
    const response = await handler.fetch(new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-protocol-version': '2025-11-25',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }));
    const body = await response.text();
    assert.equal(response.status, 200, body);
    const json = body.trimStart().startsWith('{') ? body : body.split('\n').find((line) => line.startsWith('data: '))!.slice(6);
    return (JSON.parse(json) as { result: ToolResult }).result;
  };
}

function settled(at: number, status: 'succeeded' | 'no_op'): RoutineAgentSettlementV1 {
  return {
    schemaVersion: 1, outcome: 'completed', settledAt: at,
    result: {
      status, message: status === 'succeeded' ? 'Daily brief' : '', changeKeyHash: null, suppressedAsNoOp: status === 'no_op',
      toolCallCount: 0,
      usage: {
        requestedModel: 'openai/test', returnedModel: null, inputTokens: 1, outputTokens: 1, totalTokens: 2,
        cacheReadTokens: 0, cacheWriteTokens: 0, completeness: 'complete',
      },
    },
  } as RoutineAgentSettlementV1;
}

/** The run as get_agent_run shows it to `call`. */
async function opened(call: Call, agentRunId: string | undefined) {
  assert.ok(agentRunId, 'the receipt carries an agentRunId');
  const result = await call('get_agent_run', { runId: agentRunId });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return getAgentRunOutput.parse(result.structuredContent);
}

/** get_agent_run refuses `call` as it refuses an unknown run. */
async function refused(call: Call, agentRunId: string, why: string): Promise<void> {
  const result = await call('get_agent_run', { runId: agentRunId });
  assert.equal(result.isError, true, why);
  assert.equal(result.structuredContent?.error?.code, 'not_found', why);
  assert.equal(result.structuredContent?.error?.message, 'That run is gone, or you can\'t see it.', why);
}

/**
 * A handle for `run` whatever list_schedule_runs decides: get_agent_run
 * seals the same handle for one operation every time, so the handle of a run
 * it opened stays good for asking again after the world changes.
 */
async function handleWhileOpen(h: Awaited<ReturnType<typeof harness>>, routine: RoutineDefinition, run: RoutineRun): Promise<string> {
  const agentRunId = (await h.receipts(h.owner, routine)).get(run.id)?.agentRunId;
  assert.ok(agentRunId, 'the Owner is handed the run while its Channel is public');
  return agentRunId;
}

const SCHEDULE_IN_BRIEFS = { kind: 'schedule', schedule: 'Daily brief', postsTo: 'channel', channelId: BRIEFS, channelName: 'briefs' };

// Defect caught: a Channel schedule run that posted nothing, failed before posting or is still running refused to
// the Owner, its agentRunId a dead handle; or such a run shown with words quoted.
test('someone who can change the Agent opens a Channel schedule run with no post, in a Channel that is public now', async (t) => {
  const h = await harness(t, 'visibility-owner');
  const routine = await h.channelSchedule();
  const runs = {
    posted: await h.run(routine, 'posted'),
    posted_nothing: await h.run(routine, 'posted_nothing'),
    failed: await h.run(routine, 'failed'),
    running: await h.run(routine, 'running'),
  };
  const receipts = await h.receipts(h.owner, routine);
  assert.deepEqual(Object.values(runs).map(({ id }) => receipts.get(id)!.outcome), ['posted', 'posted_nothing', 'failed', 'running']);
  for (const [ends, run] of Object.entries(runs)) {
    const shown = await opened(h.owner, receipts.get(run.id)!.agentRunId);
    assert.deepEqual(shown.where, SCHEDULE_IN_BRIEFS, ends);
    assert.deepEqual(shown.startedBy, { kind: 'schedule' }, ends);
    assert.deepEqual([shown.ask, shown.reply], [undefined, { state: 'not_kept' }], `${ends}: a schedule run's words stay unquoted`);
  }
});

// Defect caught: a member outside the Channel shown its schedule runs, or a member in it still refused.
test('a member who cannot change the Agent opens the run only while Slack shows them in its Channel', async (t) => {
  const h = await harness(t, 'visibility-member');
  const routine = await h.channelSchedule();
  const runs = [await h.run(routine, 'posted'), await h.run(routine, 'posted_nothing'), await h.run(routine, 'failed')];
  const receipts = await h.receipts(h.owner, routine);
  for (const run of runs) {
    const agentRunId = receipts.get(run.id)!.agentRunId!;
    assert.deepEqual((await opened(h.member, agentRunId)).where, SCHEDULE_IN_BRIEFS, run.status);
  }
  h.memberIn.delete(BRIEFS);
  h.memberIn.add(ELSEWHERE);
  for (const run of runs) {
    await refused(h.member, receipts.get(run.id)!.agentRunId!, `${run.status}: the member is not in the run's Channel`);
    await opened(h.owner, receipts.get(run.id)!.agentRunId);
  }
});

// Defect caught: the new rule showing a run in a Channel Slack no longer calls public, or list_schedule_runs
// handing out a handle get_agent_run refuses.
test('a private, shared, left or unknown Channel hides the run from everyone, and its receipt carries no agentRunId', async (t) => {
  const now: Record<string, Omit<SlackChannel, 'id'> | undefined> = {
    private: { ...PUBLIC, private: true },
    shared: { ...PUBLIC, shared: true },
    'the app left it': { ...PUBLIC, member: false },
    'a group DM': { ...PUBLIC, mpim: true },
    'Slack cannot describe it': undefined,
  };
  for (const [state, channel] of Object.entries(now)) {
    const h = await harness(t, `visibility-${Object.keys(now).indexOf(state)}`);
    const routine = await h.channelSchedule();
    const runs = [await h.run(routine, 'posted_nothing'), await h.run(routine, 'failed'), await h.run(routine, 'posted')];
    const handles = await Promise.all(runs.map((run) => handleWhileOpen(h, routine, run)));
    if (channel) h.channels[BRIEFS] = channel;
    else delete h.channels[BRIEFS];
    const receipts = await h.receipts(h.owner, routine);
    for (const [index, run] of runs.entries()) {
      await refused(h.owner, handles[index]!, `${state}: ${run.status}, to the Owner`);
      await refused(h.member, handles[index]!, `${state}: ${run.status}, to a member in the Channel`);
      const { agentRunId, ...receipt } = receipts.get(run.id)!;
      assert.equal(agentRunId, undefined, `${state}: ${run.status} is listed with no handle`);
      assert.equal(receipt.runId, run.id, 'the receipt itself is still listed');
    }
  }
});

// Defect caught: a run shown because of a Channel it did not run in, or because its schedule is gone.
test('a run with no post is hidden when its schedule posts elsewhere than the run\'s Channel, or is deleted', async (t) => {
  const h = await harness(t, 'visibility-moved');
  const routine = await h.channelSchedule();
  // The schedule posts in BRIEFS now; this run's own record says it ran in ELSEWHERE, a public Channel the app is in.
  const moved = await h.run(routine, 'posted_nothing', { ranIn: ELSEWHERE });
  const stays = await h.run(routine, 'posted_nothing');
  const receipts = await h.receipts(h.owner, routine);
  assert.equal(receipts.get(moved.id)!.outcome, 'posted_nothing');
  assert.equal(receipts.get(moved.id)!.agentRunId, undefined, 'no handle for a run its schedule\'s Channel does not vouch for');
  const stayed = receipts.get(stays.id)!.agentRunId!;
  assert.deepEqual((await opened(h.owner, stayed)).where, SCHEDULE_IN_BRIEFS);

  // The same run under a schedule whose own Channel is ELSEWHERE is shown there, so the refusal above is the mismatch.
  const other = await h.channelSchedule(ELSEWHERE);
  const there = await h.run(other, 'posted_nothing');
  assert.equal((await opened(h.owner, (await h.receipts(h.owner, other)).get(there.id)!.agentRunId)).where.channelId, ELSEWHERE);

  const [listed] = (await h.owner('list_schedules', { agentId: AGENT })).structuredContent!.schedules
    .filter((schedule: { scheduleId: string }) => schedule.scheduleId === routine.id);
  const proposed = await h.owner('delete_schedule', { scheduleId: routine.id, version: listed.version, idempotencyKey: 'visibility-delete' });
  const confirmed = await h.owner('confirm_change', { confirmToken: proposed.structuredContent!.confirmation.confirmToken });
  assert.notEqual(confirmed.isError, true, JSON.stringify(confirmed));
  assert.notEqual((await h.f.routines.getRoutine(routine.id))?.deletedAt, null);
  await refused(h.owner, stayed, 'a deleted schedule is set to post nowhere');
});

// Defect caught: a run whose own record names a post in another Channel shown because its schedule's Channel
// matches, the schedule standing in for a record that disagrees.
test('a run whose record names a post in another Channel stays hidden, though its schedule posts in the run\'s Channel', async (t) => {
  const h = await harness(t, 'visibility-posted-elsewhere');
  const routine = await h.channelSchedule();
  const elsewhere = await h.run(routine, 'posted', { postedIn: ELSEWHERE });
  const here = await h.run(routine, 'posted');
  assert.equal((await h.f.routines.getRun(elsewhere.id))?.deliveryChannelId, ELSEWHERE);
  const receipts = await h.receipts(h.owner, routine);
  assert.equal(receipts.get(elsewhere.id)!.agentRunId, undefined);
  assert.match(receipts.get(here.id)!.agentRunId!, /^run1_/);
});

// Defect caught: the Channel rule reaching a DM schedule, so its person loses it or an Owner gains it.
test('a DM schedule run that posted nothing stays its person\'s own', async (t) => {
  const h = await harness(t, 'visibility-dm');
  await createAgent(h.f, h.f.member, 'agent_notes', { name: 'Notes' });
  const saved = await h.member('save_schedule', {
    agentId: 'agent_notes', dm: 'me', name: 'Morning check', task: 'Summarize what changed overnight.',
    when: { cron: '0 9 * * 1-5' }, timezone: 'UTC', post: 'always', requiredConnections: [],
    idempotencyKey: 'visibility-dm',
  });
  assert.notEqual(saved.isError, true, JSON.stringify(saved));
  const [routine] = await h.f.routines.listRoutines(h.f.workspaceId, `D_${h.f.member.user.slackUserId}`);
  assert.ok(routine);
  const run = await h.run(routine, 'posted_nothing', { agentId: 'agent_notes', runsAs: h.f.member });
  const agentRunId = (await h.receipts(h.member, routine)).get(run.id)!.agentRunId;
  assert.deepEqual((await opened(h.member, agentRunId)).where, { kind: 'schedule', schedule: 'Morning check', postsTo: 'your_dm' });
  await refused(h.owner, agentRunId!, 'an Owner never reads another person\'s DM schedule run');
});

// Defect caught: the schedule's Channel overriding the ledger's own record that a run was not public.
test('a ledger row still decides: a run the ledger recorded as not public stays hidden, with no agentRunId', async (t) => {
  const h = await harness(t, 'visibility-ledger');
  const routine = await h.channelSchedule();
  h.ledger.set('run_recorded_private', false);
  h.ledger.set('run_recorded_public', true);
  const hidden = await h.run(routine, 'posted_nothing', { canonicalRunId: 'run_recorded_private' });
  const shown = await h.run(routine, 'posted_nothing', { canonicalRunId: 'run_recorded_public' });
  const receipts = await h.receipts(h.owner, routine);
  assert.equal(receipts.get(hidden.id)!.agentRunId, undefined);
  assert.deepEqual((await opened(h.owner, receipts.get(shown.id)!.agentRunId)).where, SCHEDULE_IN_BRIEFS);
});

// Defect caught: a handle for a run the usage ledger has no record of, which get_agent_run can never open.
test('a run with no usage record is listed with no agentRunId', async (t) => {
  const h = await harness(t, 'visibility-unrecorded');
  const routine = await h.channelSchedule();
  const unrecorded = await h.run(routine, 'posted_nothing', { recordUsage: false });
  const recorded = await h.run(routine, 'posted_nothing');
  const receipts = await h.receipts(h.owner, routine);
  const { agentRunId, ...receipt } = receipts.get(unrecorded.id)!;
  assert.equal(agentRunId, undefined);
  assert.deepEqual([receipt.outcome, receipt.why], ['posted_nothing', 'no_op']);
  assert.match(receipts.get(recorded.id)!.agentRunId!, /^run1_/);
});

// Defect caught: a schedule run older than run history's 90 days handed out or opened, now that
// list_schedule_runs and get_agent_run share one verdict.
test('a schedule run past the 90-day history window is neither handed out nor opened', async (t) => {
  const h = await harness(t, 'visibility-window');
  const routine = await h.channelSchedule();
  const run = await h.run(routine, 'posted_nothing');
  const agentRunId = await handleWhileOpen(h, routine, run);
  t.mock.timers.setTime(NOW + 92 * DAY);
  assert.equal((await h.receipts(h.owner, routine)).get(run.id)?.agentRunId, undefined);
  await refused(h.owner, agentRunId, 'a run past the window stays closed');
});
