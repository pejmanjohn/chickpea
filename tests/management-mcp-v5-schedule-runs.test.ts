import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { createMcpHandler } from '@modelcontextprotocol/server';
import { WebClient } from '@slack/web-api';

import type { McpAuthenticatedPrincipal } from '../src/auth/mcp-oauth-routes.ts';
import { createWorkspaceManagementMcpServer } from '../src/management/mcp.ts';
import { listScheduleRunsOutput } from '../src/management/mcp-v5/schedule-runs-schemas.ts';
import { eventsOutput } from '../src/management/mcp-v5/workspace-reports.ts';
import { liveRunHistorySources } from '../src/management/run-history-live.ts';
import { SqliteUsageStore } from '../src/usage/store.ts';
import type { WorkspaceManagementService, WorkspaceManagementServiceInput } from '../src/management/service.ts';
import {
  deliverRoutineFailureNotice,
  deliverRoutineResult,
  type RoutineThreadRecord,
} from '../src/routines/delivery.ts';
import { hashRoutineValue } from '../src/routines/ids.ts';
import { ROUTINE_LIMITS } from '../src/routines/limits.ts';
import { RoutineRuntimeError, type RoutineRuntimeAccess } from '../src/routines/runtime.ts';
import type { RoutineAgentSettlementV1, RoutineDefinition, RoutineRun, RoutineStore } from '../src/routines/types.ts';
import { authorityFixture, createAgent, NOW, type Person } from './helpers/management-authority-fixture.ts';

const PACIFIC = 'America/Los_Angeles';
/** The fixture's NOW is midnight on 2027-01-15 in Los Angeles (PST, UTC-8). */
const MIDNIGHT = NOW;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const CHANNEL = 'C_BRIEFS';
const THREAD_TS = '1800000000.000100';
const AGENT = 'agent_research';

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, any> & { error?: Record<string, unknown> };
  isError?: boolean;
};
type Receipt = Record<string, any> & { runId: string };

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

/** A workspace whose schedules post to a Slack fake through the routines' own delivery. */
async function harness(t: TestContext, suffix: string) {
  let fixture: Awaited<ReturnType<typeof authorityFixture>> | undefined;
  /** The usage ledger get_agent_run opens a schedule run's handle in; a run this harness records there reads back. */
  const usage = new SqliteUsageStore(':memory:');
  const threads: NonNullable<WorkspaceManagementServiceInput['directScheduleThreads']> = {
    open: async ({ slackUserId }) => `D_${slackUserId}`,
    start: async () => THREAD_TS,
    withdraw: async () => {},
  };
  const f = await authorityFixture(suffix, {
    discoverSlackChannels: async () => ({ channels: [{ id: CHANNEL, name: 'briefs', isPrivate: false }] }),
    directScheduleThreads: threads,
    runHistory: async () => ({
      ...liveRunHistorySources({
        env: undefined,
        identity: { getAuthControl: async () => undefined },
        config: { listSlackPublicContext: async () => [] },
        usage: () => usage,
        work: () => { throw new Error('schedule runs read no Work'); },
        routines: () => fixture!.routines,
      }),
      // The deployment's secret, which seals the run handles list_schedule_runs hands to get_agent_run.
      handleSecret: async () => ({ secret: 'schedule-runs-test-secret-0123456789abcdef', installationId: 'standalone' }),
    }),
  });
  fixture = f;
  t.after(() => f.close());
  await createAgent(f, f.member, AGENT, { name: 'Research' });
  const slack = fakeSlack();
  let runs = 0;
  const store: RoutineStore = f.routines;
  const h = {
    f,
    slack,
    usage,
    owner: mcpCaller(f.service, f.owner, 'owner', suffix),
    member: mcpCaller(f.service, f.member, 'member', suffix),
    /** A daily 9 AM brief in a Channel, as the Owner set it up. */
    async channelSchedule(timezone = PACIFIC, agentId = AGENT): Promise<RoutineDefinition> {
      const zone = timezone.replace(/\W/g, '_').toLowerCase();
      const routine = await store.save({
        actorId: f.owner.membership.id, actorClass: 'member', workspaceId: f.workspaceId, channelId: CHANNEL,
        draft: {
          action: 'create', routineId: `routine_daily_brief_${zone}`,
          definition: {
            name: 'Daily brief', description: '', taskText: 'Summarize yesterday.',
            triggerKind: 'schedule', scheduleInput: 'Every day at 9am',
            scheduleJson: JSON.stringify({ version: 1, kind: 'cron', expression: '0 9 * * *' }),
            timezone, outputPolicy: 'post', authorityMode: 'live_channel_v1',
          },
          nextRunAt: MIDNIGHT + 9 * HOUR, projectedDailyStarts: 1,
          reservations: [{ windowStart: MIDNIGHT + 9 * HOUR, count: 1 }],
        },
        idempotencyKey: `create:daily-brief:${zone}`,
      });
      await f.config.putAgentScheduleReference({
        scheduleId: routine.id, agentId, workspaceId: f.workspaceId, channelId: CHANNEL,
        createdByMembershipId: f.owner.membership.id, runsAsMembershipId: f.owner.membership.id,
        authorityReceiptId: 'receipt_daily_brief', requiredConnectionAccountIds: [], state: 'active',
      });
      return routine;
    },
    /** A run of `routine` due at `at`, dispatched to its Agent. */
    async run(routine: RoutineDefinition, at: number, triggerSource: 'schedule' | 'run_now' = 'schedule'): Promise<RoutineRun> {
      runs += 1;
      const runId = `rrun_receipt_${runs}`;
      await store.createOccurrence({
        runId, idempotencyKey: `run:${runId}`, routineId: routine.id, routineVersion: routine.version,
        scheduledFor: at, triggerSource, queuedAt: at, deadlineAt: at + ROUTINE_LIMITS.occurrenceDeadlineMs,
        ...(triggerSource === 'run_now' ? { requestedBy: f.owner.membership.id } : {}),
      });
      const admission = await store.startAdmissionAttempt({
        occurrenceId: runId, owner: 'test', invokeStartedAt: at, leaseUntil: at + 30_000,
      });
      await store.prepareAgentDispatch({
        occurrenceId: runId, attempt: admission.attempt, startedAt: at,
        envelope: { schemaVersion: 1, attemptId: admission.attemptId, instanceId: `inst_${runId}`,
          idempotencyKey: admission.attemptId, message: 'Run the saved task.', initialData: null },
        resolvedAccessHash: 'a'.repeat(64), resolvedAgentId: AGENT,
        resolvedAuthorityReceiptId: 'receipt_daily_brief', resolvedRunsAsMembershipId: f.owner.membership.id,
        model: 'openai/test', traceId: runId,
      });
      return (await store.getRun(runId))!;
    },
    /**
     * A run whose Agent settled as `result` says, finished as execution
     * finishes it (routines/execution.ts finalizeSettlement): a result that
     * posts goes through delivery, which may post nothing when it says what
     * the day's post already said.
     */
    async finish(routine: RoutineDefinition, run: RoutineRun, at: number, result: {
      status: 'succeeded' | 'no_op';
      changeKey?: string;
      landsUnconfirmed?: true;
    }): Promise<RoutineRun> {
      const changeKeyHash = result.changeKey ? hashRoutineValue(result.changeKey) : null;
      await store.recordAgentSettlement({ occurrenceId: run.id, settlement: completed(at, result.status, changeKeyHash) });
      let to: RoutineRun['status'] = result.status;
      let failure: RoutineRuntimeError | undefined;
      if (result.status === 'succeeded') {
        if (result.landsUnconfirmed) slack.landNextPostUnconfirmed();
        try {
          const posted = await deliverRoutineResult({
            store, run: (await store.getRun(run.id))!, routine, access: ACCESS, message: 'Daily brief',
            changeKeyHash, now: () => at, threadRecord: THREAD_RECORD,
          }, slack.client);
          if (posted === undefined) to = 'no_op';
        } catch (error) {
          if (!(error instanceof RoutineRuntimeError)) throw error;
          failure = error;
          to = 'failed';
        }
      }
      return store.transitionRun({
        occurrenceId: run.id, from: ['running'], to, at,
        ...(failure ? { failureClass: failure.failureClass, publicError: failure.publicError } : {}),
        changeKeyHash, suppressedAsNoOp: to === 'no_op',
      });
    },
    /** A run whose tool failed after its result settled: it posts only its failure notice. */
    async fail(routine: RoutineDefinition, run: RoutineRun, at: number): Promise<RoutineRun> {
      await store.recordAgentSettlement({ occurrenceId: run.id, settlement: completed(at, 'succeeded', null) });
      const failed = await store.transitionRun({
        occurrenceId: run.id, from: ['running'], to: 'failed', at, failureClass: 'tool_failed', publicError: 'A tool failed.',
      });
      await deliverRoutineFailureNotice({
        store, run: failed, routine, access: ACCESS, publicError: 'A tool failed.', threadRecord: THREAD_RECORD, now: () => at,
      }, slack.client);
      return (await store.getRun(run.id))!;
    },
  };
  return h;
}

/** The person, signed in over MCP to next, calling one tool. */
function mcpCaller(service: WorkspaceManagementService, person: Person, role: 'owner' | 'member', suffix: string) {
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
  return async (name: string, args: Record<string, unknown> = {}): Promise<ToolResult> => {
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

function structured(result: ToolResult): Record<string, any> {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.ok(result.structuredContent, JSON.stringify(result));
  listScheduleRunsOutput.parse(result.structuredContent);
  return result.structuredContent;
}

function errorOf(result: ToolResult, code: string): Record<string, unknown> {
  assert.equal(result.isError, true, JSON.stringify(result));
  const error = result.structuredContent?.error;
  assert.ok(error, JSON.stringify(result));
  assert.equal(error.code, code, JSON.stringify(error));
  return error;
}

function completed(at: number, status: 'succeeded' | 'no_op', changeKeyHash: string | null): RoutineAgentSettlementV1 {
  return {
    schemaVersion: 1, outcome: 'completed', settledAt: at,
    result: {
      status, message: status === 'succeeded' ? 'Daily brief' : '', changeKeyHash, suppressedAsNoOp: status === 'no_op',
      toolCallCount: 0,
      usage: {
        requestedModel: 'openai/test', returnedModel: null, inputTokens: 1, outputTokens: 1, totalTokens: 2,
        cacheReadTokens: 0, cacheWriteTokens: 0, completeness: 'complete',
      },
    },
  } as RoutineAgentSettlementV1;
}

interface FakeMessage {
  channel: string;
  ts: string;
  thread_ts?: string;
}

/**
 * Slack as a scheduled post meets it: a reply needs a top-level message
 * that exists, and a post can land without its answer coming back.
 */
function fakeSlack() {
  const messages: FakeMessage[] = [];
  let sequence = 0;
  let unconfirmed = false;
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  const client = new WebClient('xoxb-test', {
    slackApiUrl: 'https://slack.invalid/api/', retryConfig: { retries: 0 },
    fetch: async (url, init) => {
      const method = new URL(String(url)).pathname.split('/').pop();
      const args = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')));
      if (method !== 'chat.postMessage') return json({ ok: false, error: 'unknown_method' });
      if (args.thread_ts && !messages.some((message) =>
        message.channel === args.channel && message.ts === args.thread_ts && !message.thread_ts)) {
        return json({ ok: false, error: 'thread_not_found' });
      }
      sequence += 1;
      const message: FakeMessage = {
        channel: args.channel!, ts: `1800${String(sequence).padStart(6, '0')}.000100`,
        ...(args.thread_ts ? { thread_ts: args.thread_ts } : {}),
      };
      messages.push(message);
      if (unconfirmed) {
        unconfirmed = false;
        throw new Error('socket closed after send');
      }
      return json({ ok: true, channel: message.channel, ts: message.ts });
    },
  });
  return {
    client,
    messages: () => messages,
    /** A message already there, such as the thread a direct-message schedule starts. */
    seed(message: FakeMessage) { messages.push(message); },
    landNextPostUnconfirmed() { unconfirmed = true; },
  };
}

test('the workspace event feed includes schedule and occurrence events only while Slack confirms the Channel', async (t) => {
  const h = await harness(t, 'workspace-activity');
  const schedule = await h.channelSchedule();
  await h.run(schedule, MIDNIGHT);
  errorOf(await h.member('list_scheduled_activity', {}), 'not_allowed');
  const feed = eventsOutput.parse((await h.owner('list_scheduled_activity', { scheduleId: schedule.id })).structuredContent);
  const kinds = feed.events.map((row: { event: string }) => row.event);
  assert.ok(kinds.includes('routine.created'));
  assert.ok(kinds.includes('routine.occurrence_created'));
  assert.doesNotMatch(JSON.stringify(feed), /metadata|actorId|receipt|Summarize/);
  t.mock.method(h.f.service, 'discoverSlackChannels', async () => ({ channels: [] }));
  const audit = t.mock.method(h.f.routines, 'listAuditEvents');
  const hidden = await h.owner('list_scheduled_activity', { channelId: schedule.channelId });
  assert.deepEqual(eventsOutput.parse(hidden.structuredContent), { events: [], limited: false });
  assert.deepEqual(eventsOutput.parse((await h.owner('list_scheduled_activity', {})).structuredContent).events, []);
  assert.equal(audit.mock.callCount(), 0);
});

function byRun(runs: readonly Receipt[]): Map<string, Receipt> {
  return new Map(runs.map((run) => [run.runId, run]));
}

// Defect caught: a run near midnight given the UTC date, runs out of order, or reportDate missing a day's runs behind newer ones.
test('runs come back newest first, each with its report date in the schedule\'s time zone, and reportDate keeps one date', async (t) => {
  const h = await harness(t, 'schedule-runs-dates');
  const routine = await h.channelSchedule();
  const lateEvening = await h.run(routine, MIDNIGHT - 30 * MINUTE);
  await h.finish(routine, lateEvening, MIDNIGHT - 29 * MINUTE, { status: 'succeeded', changeKey: 'k1' });
  const afterMidnight = await h.run(routine, MIDNIGHT + 30 * MINUTE);
  await h.finish(routine, afterMidnight, MIDNIGHT + 31 * MINUTE, { status: 'succeeded', changeKey: 'k1' });
  assert.equal(new Date(lateEvening.scheduledFor).toISOString().slice(0, 10), '2027-01-15', 'UTC has already turned the date');

  const listed = structured(await h.owner('list_schedule_runs', { scheduleId: routine.id }));
  assert.deepEqual(listed.schedule, {
    scheduleId: routine.id, timezone: PACIFIC, where: { kind: 'channel', channelId: CHANNEL, label: CHANNEL },
  });
  assert.deepEqual(listed.runs.map((run: Receipt) => [run.runId, run.reportDate, run.scheduledFor, run.trigger, run.outcome]), [
    [afterMidnight.id, '2027-01-15', '2027-01-15T08:30:00.000Z', 'schedule', 'posted'],
    [lateEvening.id, '2027-01-14', '2027-01-15T07:30:00.000Z', 'schedule', 'posted'],
  ], 'each local day has its own top-level post');
  const [first, second] = h.slack.messages();
  assert.deepEqual(listed.runs[1].post, {
    channelId: CHANNEL, messageTs: first!.ts, link: `https://slack.com/archives/${CHANNEL}/p${first!.ts.replace('.', '')}`,
  });
  assert.equal(listed.runs[0].post.messageTs, second!.ts);

  const day = async (reportDate: string, limit?: number) => structured(await h.owner('list_schedule_runs', {
    scheduleId: routine.id, reportDate, ...(limit ? { limit } : {}),
  })).runs.map((run: Receipt) => run.runId);
  assert.deepEqual(await day('2027-01-15'), [afterMidnight.id]);
  assert.deepEqual(await day('2027-01-14'), [lateEvening.id]);
  assert.deepEqual(await day('2027-01-14', 1), [lateEvening.id], 'a newer day\'s runs never crowd out the one asked for');
  assert.deepEqual(await day('2027-01-13'), []);
  assert.deepEqual(structured(await h.owner('list_schedule_runs', { scheduleId: routine.id, limit: 1 })).runs
    .map((run: Receipt) => run.runId), [afterMidnight.id]);
  errorOf(await h.owner('list_schedule_runs', { scheduleId: routine.id, reportDate: '2027-02-30' }), 'invalid_input');

  // Noon UTC on 2027-01-15 is already 2027-01-16 in Auckland (NZDT, UTC+13).
  const auckland = await h.channelSchedule('Pacific/Auckland');
  const morning = await h.run(auckland, Date.UTC(2027, 0, 14, 20));
  await h.finish(auckland, morning, Date.UTC(2027, 0, 14, 20), { status: 'succeeded', changeKey: 'k1' });
  const listed15th = structured(await h.owner('list_schedule_runs', { scheduleId: auckland.id, reportDate: '2027-01-15' }));
  assert.deepEqual(listed15th.runs.map((run: Receipt) => [run.runId, run.reportDate]), [[morning.id, '2027-01-15']]);
});

// Defect caught: a reply shown as a top-level post or under the wrong post, a suppressed run shown as posted,
// an uncertain post shown as failed or posted, or a failure notice shown as the run's post.
test('each run says whether it posted, replied in the day\'s thread, posted nothing and why, is uncertain or failed', async (t) => {
  const h = await harness(t, 'schedule-runs-outcomes');
  const routine = await h.channelSchedule();
  const day = (hours: number) => MIDNIGHT + hours * HOUR;

  const brief = await h.finish(routine, await h.run(routine, day(9)), day(9), { status: 'succeeded', changeKey: 'k1' });
  const correction = await h.finish(routine, await h.run(routine, day(10), 'run_now'), day(10),
    { status: 'succeeded', changeKey: 'k2' });
  const repeat = await h.finish(routine, await h.run(routine, day(11), 'run_now'), day(11),
    { status: 'succeeded', changeKey: 'k2' });
  const nothing = await h.finish(routine, await h.run(routine, day(12)), day(12), { status: 'no_op' });
  const held = await h.finish(routine, await h.run(routine, day(13)), day(13), { status: 'no_op', changeKey: 'k2' });
  const failed = await h.fail(routine, await h.run(routine, day(14)), day(14));
  const unconfirmed = await h.finish(routine, await h.run(routine, day(33)), day(33),
    { status: 'succeeded', changeKey: 'k3', landsUnconfirmed: true });
  const running = await h.run(routine, day(34), 'run_now');

  const [top, reply, notice, lost] = h.slack.messages();
  assert.equal(reply?.thread_ts, top?.ts, 'delivery replied under the day\'s post');
  assert.equal(h.slack.messages().length, 4, 'the repeat posted nothing');
  assert.deepEqual([failed.noticeDeliveryStatus, failed.noticeDeliveryMessageTs], ['delivered', notice?.ts], 'the failure posted its notice');
  assert.equal(failed.deliveryStatus, 'none', 'under its own receipt, never the result\'s');
  assert.equal(unconfirmed.deliveryStatus, 'unknown');

  const listed = structured(await h.owner('list_schedule_runs', { scheduleId: routine.id, limit: 50 }));
  assert.deepEqual(listed.runs.map((run: Receipt) => run.runId),
    [running, unconfirmed, failed, held, nothing, repeat, correction, brief].map(({ id }) => id), 'newest first');
  const runs = byRun(listed.runs);
  assert.deepEqual(runs.get(brief.id)!.post, {
    channelId: CHANNEL, messageTs: top!.ts, link: `https://slack.com/archives/${CHANNEL}/p${top!.ts.replace('.', '')}`,
  });
  assert.equal(runs.get(brief.id)!.outcome, 'posted');
  // This harness records no usage for a Channel run, so no receipt carries an agentRunId: get_agent_run could not open it.
  assert.deepEqual(runs.get(correction.id), {
    runId: correction.id, trigger: 'run_now', scheduledFor: new Date(day(10)).toISOString(), reportDate: '2027-01-15',
    outcome: 'replied_in_thread',
    post: {
      channelId: CHANNEL, messageTs: reply!.ts, threadTs: top!.ts,
      link: `https://slack.com/archives/${CHANNEL}/p${reply!.ts.replace('.', '')}?thread_ts=${top!.ts}&cid=${CHANNEL}`,
    },
  });
  assert.deepEqual([runs.get(repeat.id)!.outcome, runs.get(repeat.id)!.why, runs.get(repeat.id)!.post],
    ['posted_nothing', 'same_as_todays_post', undefined]);
  assert.deepEqual([runs.get(nothing.id)!.outcome, runs.get(nothing.id)!.why], ['posted_nothing', 'no_op']);
  assert.deepEqual([runs.get(held.id)!.outcome, runs.get(held.id)!.why], ['posted_nothing', 'unchanged']);
  assert.deepEqual([runs.get(failed.id)!.outcome, runs.get(failed.id)!.problem, runs.get(failed.id)!.post],
    ['failed', 'A tool failed.', undefined], 'a failure notice is never the run\'s post');
  assert.deepEqual([runs.get(unconfirmed.id)!.outcome, runs.get(unconfirmed.id)!.reportDate, runs.get(unconfirmed.id)!.post],
    ['uncertain', '2027-01-16', undefined]);
  assert.ok(runs.get(unconfirmed.id)!.problem);
  assert.equal(lost?.thread_ts, undefined);
  assert.deepEqual(runs.get(running.id), {
    runId: running.id, trigger: 'run_now', scheduledFor: new Date(day(34)).toISOString(), reportDate: '2027-01-16',
    outcome: 'running',
  });
});

// Defect caught: a post shown as a reply under a post made after it, or under another slot's post.
test('a run now before the day\'s scheduled run and another slot post at the top level; a later run now replies', async (t) => {
  const h = await harness(t, 'schedule-runs-slots');
  const routine = await h.channelSchedule();
  const day = (hours: number) => MIDNIGHT + hours * HOUR;
  const trial = await h.finish(routine, await h.run(routine, day(8), 'run_now'), day(8), { status: 'succeeded', changeKey: 'k0' });
  const morning = await h.finish(routine, await h.run(routine, day(9)), day(9), { status: 'succeeded', changeKey: 'k1' });
  const afternoon = await h.finish(routine, await h.run(routine, day(15)), day(15), { status: 'succeeded', changeKey: 'k1' });
  const correction = await h.finish(routine, await h.run(routine, day(16), 'run_now'), day(16),
    { status: 'succeeded', changeKey: 'k2' });
  const [first, brief, other, reply] = h.slack.messages();
  assert.deepEqual([first?.thread_ts, brief?.thread_ts, other?.thread_ts, reply?.thread_ts],
    [undefined, undefined, undefined, first?.ts], 'delivery threads a run now under the day\'s first post');

  const runs = byRun(structured(await h.owner('list_schedule_runs', { scheduleId: routine.id })).runs);
  assert.deepEqual([trial, morning, afternoon].map(({ id }) => [runs.get(id)!.outcome, runs.get(id)!.post.threadTs]),
    [['posted', undefined], ['posted', undefined], ['posted', undefined]]);
  assert.deepEqual([runs.get(correction.id)!.outcome, runs.get(correction.id)!.post.threadTs], ['replied_in_thread', first?.ts]);
});

// Defect caught: another person's DM schedule readable by its ID, or told apart from one that doesn't exist.
test('a person reads their own direct-message schedule, and anyone else gets not_found, as for an unknown ID', async (t) => {
  const h = await harness(t, 'schedule-runs-dm');
  const saved = await h.member('save_schedule', {
    agentId: AGENT, dm: 'me', name: 'Morning check', task: 'Summarize what changed overnight.',
    when: { cron: '0 9 * * 1-5' }, timezone: PACIFIC, post: 'always', requiredConnections: [],
    idempotencyKey: 'schedule-runs-dm',
  });
  assert.notEqual(saved.isError, true, JSON.stringify(saved));
  const dm = `D_${h.f.member.user.slackUserId}`;
  const [routine] = await h.f.routines.listRoutines(h.f.workspaceId, dm);
  assert.ok(routine);
  h.slack.seed({ channel: dm, ts: THREAD_TS });
  const run = await h.finish(routine, await h.run(routine, MIDNIGHT + 9 * HOUR), MIDNIGHT + 9 * HOUR,
    { status: 'succeeded', changeKey: 'k1' });
  const posted = h.slack.messages().at(-1)!;
  assert.equal(posted.thread_ts, THREAD_TS);

  const mine = structured(await h.member('list_schedule_runs', { scheduleId: routine.id }));
  assert.deepEqual(mine.schedule.where, { kind: 'dm', label: 'your DM with Research' });
  assert.deepEqual(mine.runs.map((receipt: Receipt) => [receipt.runId, receipt.outcome, receipt.post]), [[run.id, 'posted', {
    channelId: dm, messageTs: posted.ts, threadTs: THREAD_TS,
    link: `https://slack.com/archives/${dm}/p${posted.ts.replace('.', '')}?thread_ts=${THREAD_TS}&cid=${dm}`,
  }]], 'every post of a direct-message schedule is in its own thread, never a day\'s reply');

  const theirs = errorOf(await h.owner('list_schedule_runs', { scheduleId: routine.id }), 'not_found');
  const unknown = errorOf(await h.owner('list_schedule_runs', { scheduleId: 'routine_missing' }), 'not_found');
  assert.deepEqual(theirs, unknown, 'an Owner learns nothing of another person\'s DM schedule');
  assert.ok(!JSON.stringify(theirs).includes(run.id));

  // The receipt carries an agentRunId once the usage ledger has the run's record, and it opens the run in get_agent_run.
  assert.equal(mine.runs[0].agentRunId, undefined, 'no handle for a run get_agent_run has no record of');
  await h.usage.admitOperation({
    operationId: run.id, operationKind: 'routine_run', sourceId: run.id, startedAt: MIDNIGHT + 9 * HOUR,
    installationId: 'standalone', workspaceId: h.f.workspaceId, agentId: AGENT, agentLabel: 'Research',
    channelId: dm, channelLabel: null, conversationKind: 'direct_message',
    routineId: routine.id, routineRunId: run.id, routineLabel: 'Morning check',
    requesterMembershipId: h.f.member.membership.id, executionPrincipalId: AGENT,
    requestedProvider: 'openai', requestedModel: 'test', credentialRefId: null, credentialVersion: null,
  });
  const [receipt] = structured(await h.member('list_schedule_runs', { scheduleId: routine.id })).runs as Receipt[];
  assert.match(receipt!.agentRunId, /^run1_[A-Za-z0-9_-]+$/, 'a sealed run handle, never the routine run id');
  const read = await h.member('get_agent_run', { runId: receipt!.agentRunId });
  assert.notEqual(read.isError, true, JSON.stringify(read));
  const opened = read.structuredContent!;
  assert.deepEqual(opened.where, { kind: 'schedule', schedule: 'Morning check', postsTo: 'your_dm' });
  assert.deepEqual(opened.startedBy, { kind: 'schedule' });
  assert.equal(opened.runId, receipt!.agentRunId);
  assert.equal(errorOf(await h.owner('get_agent_run', { runId: receipt!.agentRunId }), 'not_found').code, 'not_found',
    'the handle grants nothing: the Owner still cannot read the member\'s DM schedule run');
});

// Defect caught: a Channel schedule of an Agent the caller can't change readable by its ID, or told apart from one that doesn't exist.
test('a member gets not_found for a schedule of an Agent they can\'t change, as for an unknown ID', async (t) => {
  const h = await harness(t, 'schedule-runs-agent');
  await createAgent(h.f, h.f.owner, 'agent_ops', { name: 'Ops' });
  const routine = await h.channelSchedule(PACIFIC, 'agent_ops');
  const run = await h.finish(routine, await h.run(routine, MIDNIGHT + 9 * HOUR), MIDNIGHT + 9 * HOUR,
    { status: 'succeeded', changeKey: 'k1' });
  assert.deepEqual(structured(await h.owner('list_schedule_runs', { scheduleId: routine.id })).runs
    .map((receipt: Receipt) => receipt.runId), [run.id], 'the Owner reads it');

  assert.deepEqual((await h.member('list_schedules')).structuredContent?.schedules, [], 'list_schedules shows the member none');
  const hidden = errorOf(await h.member('list_schedule_runs', { scheduleId: routine.id }), 'not_found');
  const unknown = errorOf(await h.member('list_schedule_runs', { scheduleId: 'routine_missing' }), 'not_found');
  assert.deepEqual(hidden, unknown, 'a member learns nothing of a schedule list_schedules hides from them');
  assert.ok(!JSON.stringify(hidden).includes(run.id));
});
