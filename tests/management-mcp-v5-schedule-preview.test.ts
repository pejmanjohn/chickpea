import { enroll } from './fixtures/engine-binding.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { createMcpHandler } from '@modelcontextprotocol/server';
import { WebClient } from '@slack/web-api';

import { parseTestTurnInitialData } from '../src/agents/test-turn.ts';
import type { McpAuthenticatedPrincipal } from '../src/auth/mcp-oauth-routes.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { createWorkspaceManagementMcpServer } from '../src/management/mcp.ts';
import {
  NO_RESULT_GAP,
  PREVIEW_NOTE,
  previewFraming,
  previewSchedule,
  type SchedulePreviewSeams,
} from '../src/management/mcp-v5/schedule-preview.ts';
import { releasedPlan } from './helpers/mixed-build.ts';
import { practicePlanDigest } from '../src/management/mcp-v5/test-runs.ts';
import { previewScheduleOutput } from '../src/management/mcp-v5/schedule-preview-schemas.ts';
import { FIVE_ZERO_TOOLS } from '../src/management/mcp-v5/tools.ts';
import { playbookSection } from '../src/management/playbook/index.ts';
import { liveRunHistorySources } from '../src/management/run-history-live.ts';
import type { WorkspaceManagementService } from '../src/management/service.ts';
import type { TestRunResult } from '../src/management/test-run-types.ts';
import { prepareMemoryTurn } from '../src/memory/runtime.ts';
import { SqliteMemoryStateStore } from '../src/memory/store.ts';
import { reassignRoutineAgentAuthority, resolveRoutineAgentAuthority } from '../src/routines/agent-authority.ts';
import { deliverRoutineResult, type RoutineThreadRecord } from '../src/routines/delivery.ts';
import { hashRoutineValue } from '../src/routines/ids.ts';
import { ROUTINE_LIMITS } from '../src/routines/limits.ts';
import type { RoutineRuntimeAccess } from '../src/routines/runtime.ts';
import type { RoutineAgentSettlementV1, RoutineDefinition, RoutineRun, RoutineStore } from '../src/routines/types.ts';
import { postSurfaceSlot, uiSurfaceId, type UiSurfaceRecord } from '../src/slack/ui/surface.ts';
import type { TestRunInstanceSettlement } from '../src/state/test-run-lifecycle.ts';
import { hostedInstallation } from './helpers/installation-objects.ts';
import { slackMember } from './helpers/slack-members.ts';
import { authorityFixture, createAgent, grant, MEMBER_SLACK_USER, NOW, slackFacts, type Person } from './helpers/management-authority-fixture.ts';
import { FakeTestRunInstances, TestClock, testRunLifecycle } from './helpers/test-runs.ts';

const PACIFIC = 'America/Los_Angeles';
/** The fixture's NOW is midnight on 2027-01-15 in Los Angeles (PST, UTC-8). */
const MIDNIGHT = NOW;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** 19:30 on 2027-01-15 in Los Angeles, already 2027-01-16 in UTC. */
const EVENING = MIDNIGHT + 19.5 * HOUR;
const CHANNEL = 'C_BRIEFS';
/** A private Channel the Owner's schedules may post in, which the member is not in. */
const PRIVATE_CHANNEL = 'C_LEADS';
const AGENT = 'agent_research';
const MODEL = 'local-stub/research';
const TASK = 'Summarize yesterday\'s spend for account 1234567890.';
const POST = 'Synthetic Search A spent 40% of its daily budget.';
const MEMORY = 'The daily target for Synthetic Search A is 500.';
const HISTORY_TEXT = 'Synthetic Search B is paused until Monday.';
/** What a preview may ask Slack: reads only. */
const SLACK_READS = new Set(['conversations.info', 'conversations.members', 'conversations.history', 'conversations.replies', 'users.info']);

type ToolResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, any> & { error?: Record<string, unknown> };
  isError?: boolean;
};
type Output = ReturnType<typeof previewScheduleOutput.parse>;

const DELIVERY_ACCESS: RoutineRuntimeAccess = {
  config: { agentId: AGENT, model: MODEL, agent: { id: AGENT, name: 'Research' } } as never,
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
 * Slack as a schedule's run reads it: the Channel, who is in it, its recent
 * messages and their authors. Every call is recorded; a method it doesn't
 * serve is refused, as Slack refuses an unknown one, and a post lands.
 * `channel.shared` makes the Channel a Slack Connect one, and
 * `channel.membersError` refuses its member list with that error.
 */
function fakeSlack(members: () => readonly string[], channel: { shared?: boolean; membersError?: string }) {
  const calls: string[] = [];
  const posts: Array<{ channel: string; ts: string; thread_ts?: string }> = [];
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  const client = new WebClient('xoxb-test', {
    slackApiUrl: 'https://slack.invalid/api/', retryConfig: { retries: 0 },
    fetch: async (url, init) => {
      const method = new URL(String(url)).pathname.split('/').pop()!;
      calls.push(method);
      const args = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')));
      switch (method) {
        case 'conversations.info':
          return json({ ok: true, channel: {
            id: args.channel, name: 'briefs', is_private: false, is_archived: false, is_frozen: false, is_member: true,
            is_im: false, is_mpim: false, is_shared: channel.shared === true, is_ext_shared: channel.shared === true, is_org_shared: false,
          } });
        case 'conversations.members':
          if (channel.membersError) return json({ ok: false, error: channel.membersError });
          return json({ ok: true, members: members(), response_metadata: { next_cursor: '' } });
        case 'conversations.history':
          return json({ ok: true, has_more: false, messages: [{ type: 'message', ts: '1800060000.000100', user: 'U_TEAMMATE', text: HISTORY_TEXT }] });
        case 'users.info':
          return json({ ok: true, user: { id: args.user, name: 'teammate', real_name: 'Teammate', profile: { display_name: 'Teammate' } } });
        case 'chat.postMessage': {
          const ts = `1800${String(posts.length + 1).padStart(6, '0')}.000100`;
          posts.push({ channel: args.channel!, ts, ...(args.thread_ts ? { thread_ts: args.thread_ts } : {}) });
          return json({ ok: true, channel: args.channel, ts });
        }
        default:
          return json({ ok: false, error: 'unknown_method' });
      }
    },
  });
  return { client, calls, posts };
}

async function harness(t: TestContext, suffix: string, env?: import('../src/config/state-backend.ts').PlatformEnv) {
  const installation = hostedInstallation(`inst_preview_${suffix}`);
  const instances = new FakeTestRunInstances();
  const clock = new TestClock(EVENING);
  const settings = new SqliteSettingsStore(':memory:', () => NOW);
  const memory = new SqliteMemoryStateStore(':memory:', () => NOW);
  let routines: RoutineStore | undefined;
  const lifecycle = testRunLifecycle(installation, instances, clock, { platformEnv: undefined });
  const f = await authorityFixture(suffix, {
    ...(env ? { env } : {}),
    settings,
    memory,
    modelReadiness: async () => async () => undefined,
    slackMember: async (id: string): Promise<ReturnType<typeof slackMember>> => slackMember(id, f.workspaceId),
    // Its Agent answers in a public Channel both people are in, so either may also DM it.
    slackFacts: slackFacts({
      [CHANNEL]: { name: 'briefs', private: false, member: true, archived: false },
      [PRIVATE_CHANNEL]: { name: 'leads', private: true, member: true, archived: false },
    }, {
      [MEMBER_SLACK_USER]: [CHANNEL],
    }),
    // The fixture's service compiles plans for an unscoped instance, as a single installation's store would run them.
    testRuns: lifecycle,
    directScheduleThreads: { open: async ({ slackUserId }) => `D_${slackUserId}`, start: async () => '1800000000.000100', withdraw: async () => {} },
    runHistory: async () => liveRunHistorySources({
      env: undefined,
      identity: { getAuthControl: async () => undefined },
      config: { listSlackPublicContext: async () => [] },
      usage: () => { throw new Error('a preview reads no usage'); },
      work: () => { throw new Error('a preview reads no Work'); },
      routines: () => routines!,
    }),
  });
  routines = f.routines;
  t.after(() => {
    settings.close();
    memory.close();
    f.close();
  });
  await createAgent(f, f.member, AGENT, { name: 'Research', model: MODEL });
  await grant(f, AGENT, CHANNEL);
  await memory.putAgentMemory({ agentId: AGENT, body: MEMORY, expectedRevision: 0 });
  const members = new Set([f.owner.user.slackUserId, 'UCHICKPEA1']);
  const channel: { shared?: boolean; membersError?: string } = {};
  const slack = fakeSlack(() => [...members], channel);
  const seams: SchedulePreviewSeams = {
    access: {
      authority: (routine) => resolveRoutineAgentAuthority(routine, undefined, { config: f.config, identity: f.identity, settings }),
      installationExecution: async (workspaceId) => ({
        workspaceId, transportMode: 'direct', sharedAppReads: false, botUserId: 'UCHICKPEA1', client: slack.client,
      }),
    },
    prompt: {
      prepareMemory: (input) => prepareMemoryTurn({ ...input, dependencies: { state: memory, config: f.config, identity: f.identity } as never }),
      contextStore: { listSlackPublicContext: async () => [], listRecentSlackPublicContext: async () => [] },
    },
  };
  const timing = { now: () => clock.now(), sleep: async (ms: number) => clock.advance(ms) };
  const deps = (person: Person) => ({
    service: f.service,
    context: async () => ({
      userId: person.user.id, membershipId: person.membership.id, organizationId: person.membership.organizationId,
      origin: { kind: 'mcp' as const, clientId: `client_${suffix}` },
    }),
    baseUrl: 'https://chickpea.example.test',
  });
  let runs = 0;
  return {
    f,
    seams,
    slack,
    members,
    channel,
    memory,
    instances,
    lifecycle,
    clock,
    /** The Owner previewing, as the MCP tool calls it, with this test's Slack and stores. */
    preview: async (scheduleId: string, idempotencyKey?: string): Promise<Output> =>
      previewScheduleOutput.parse(await previewSchedule(deps(f.owner), { scheduleId, ...(idempotencyKey ? { idempotencyKey } : {}) }, timing, seams)),
    owner: mcpCaller(f.service, f.owner, 'owner', suffix),
    member: mcpCaller(f.service, f.member, 'member', suffix),
    /** A daily 9 AM brief in `channelId`, saved by `person` and running as them: the Owner, unless named. */
    async schedule(
      outputPolicy: 'post' | 'post_on_change' = 'post',
      requiredConnectionAccountIds: string[] = [],
      channelId = CHANNEL,
      person: Person = f.owner,
    ): Promise<RoutineDefinition> {
      const routine = await f.routines.save({
        actorId: person.user.id, actorClass: 'member', workspaceId: f.workspaceId, channelId,
        draft: {
          action: 'create',
          routineId: `routine_brief_${outputPolicy}${channelId === CHANNEL ? '' : `_${channelId}`}${person === f.owner ? '' : '_theirs'}`,
          definition: {
            name: 'Daily brief', description: '', taskText: TASK,
            triggerKind: 'schedule', scheduleInput: 'Every day at 9am',
            scheduleJson: JSON.stringify({ version: 1, kind: 'cron', expression: '0 9 * * *' }),
            timezone: PACIFIC, outputPolicy, authorityMode: 'live_channel_v1',
          },
          nextRunAt: MIDNIGHT + 33 * HOUR, projectedDailyStarts: 1,
          reservations: [{ windowStart: MIDNIGHT + 33 * HOUR, count: 1 }],
        },
        idempotencyKey: `create:brief:${outputPolicy}:${channelId}:${person.membership.id}`,
      });
      await f.config.putAgentScheduleReference({
        scheduleId: routine.id, agentId: AGENT, workspaceId: f.workspaceId, channelId,
        createdByMembershipId: person.membership.id, runsAsMembershipId: person.membership.id,
        authorityReceiptId: `receipt_${routine.id}`, requiredConnectionAccountIds, state: 'active',
        boundRoutineVersion: routine.version,
      });
      return routine;
    },
    /** A real run of `routine` due at `at`, which posts through the routines' own delivery with `changeKey`. */
    async posted(routine: RoutineDefinition, at: number, changeKey: string): Promise<RoutineRun> {
      runs += 1;
      const runId = `rrun_preview_${runs}`;
      await f.routines.createOccurrence({
        runId, idempotencyKey: `run:${runId}`, routineId: routine.id, routineVersion: routine.version,
        scheduledFor: at, triggerSource: 'schedule', queuedAt: at, deadlineAt: at + ROUTINE_LIMITS.occurrenceDeadlineMs,
      });
      const admission = await f.routines.startAdmissionAttempt({ occurrenceId: runId, owner: 'test', invokeStartedAt: at, leaseUntil: at + 30_000 });
      await f.routines.prepareAgentDispatch({
        occurrenceId: runId, attempt: admission.attempt, startedAt: at,
        envelope: { schemaVersion: 1, attemptId: admission.attemptId, instanceId: `inst_${runId}`,
          idempotencyKey: admission.attemptId, message: 'Run the saved task.', initialData: null },
        resolvedAccessHash: 'a'.repeat(64), resolvedAgentId: AGENT, resolvedAuthorityReceiptId: `receipt_${routine.id}`,
        resolvedRunsAsMembershipId: f.owner.membership.id, model: MODEL, traceId: runId,
      });
      const changeKeyHash = hashRoutineValue(changeKey);
      await f.routines.recordAgentSettlement({ occurrenceId: runId, settlement: settledWith(at, changeKeyHash) });
      await deliverRoutineResult({
        store: f.routines, run: (await f.routines.getRun(runId))!, routine, access: DELIVERY_ACCESS, message: 'Daily brief',
        changeKeyHash, now: () => at, threadRecord: THREAD_RECORD,
      }, slack.client);
      return f.routines.transitionRun({ occurrenceId: runId, from: ['running'], to: 'succeeded', at, changeKeyHash, suppressedAsNoOp: false });
    },
    /** The Agent's run ends with `result`, after a read and a refused read. */
    settles(result: TestRunResult['routineResult'] | undefined): void {
      instances.settleEvery = answered(result);
    },
  };
}

function answered(result: TestRunResult['routineResult'] | undefined): TestRunInstanceSettlement {
  return {
    kind: 'answered', reply: '', read: ['Metrics'],
    steps: [
      { kind: 'tool', service: 'Metrics', tool: 'metrics_report', input: '{"account":"1234567890"}', outcome: 'ok',
        result: { data: '{"spend":200}', size: 13, truncated: false } },
      { kind: 'tool', service: 'Metrics', tool: 'metrics_budget', outcome: 'refused', why: 'Chickpea refused this call, so nothing was sent.' },
      ...(result ? [{ kind: 'tool' as const, tool: 'submit_routine_result', outcome: 'ok' as const }] : []),
    ],
    ...(result ? { routineResult: result } : {}),
  };
}

function settledWith(at: number, changeKeyHash: string): RoutineAgentSettlementV1 {
  return {
    schemaVersion: 1, outcome: 'completed', settledAt: at,
    result: {
      status: 'succeeded', message: 'Daily brief', changeKeyHash, suppressedAsNoOp: false, toolCallCount: 0,
      usage: {
        requestedModel: MODEL, returnedModel: null, inputTokens: 1, outputTokens: 1, totalTokens: 2,
        cacheReadTokens: 0, cacheWriteTokens: 0, completeness: 'complete',
      },
    },
  } as RoutineAgentSettlementV1;
}

/** The person, signed in over MCP to next, calling one tool. */
function mcpCaller(service: WorkspaceManagementService, person: Person, role: 'owner' | 'member', suffix: string) {
  const principal: McpAuthenticatedPrincipal = {
    betterAuthUserId: person.binding.betterAuthUserId ?? `ba_${role}`, userId: person.user.id, membershipId: person.membership.id,
    organizationId: person.membership.organizationId, role, clientId: `client_${suffix}`,
  };
  const handler = createMcpHandler(
    () => createWorkspaceManagementMcpServer({ principal, service, baseUrl: 'https://chickpea.example.test' }),
    { legacy: 'stateless' },
  );
  return async (name: string, args: Record<string, unknown> = {}): Promise<ToolResult> => {
    const response = await handler.fetch(new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }));
    const body = await response.text();
    const json = body.trimStart().startsWith('{') ? body : body.split('\n').find((line) => line.startsWith('data: '))!.slice(6);
    return (JSON.parse(json) as { result: ToolResult }).result;
  };
}

function errorOf(result: ToolResult, code: string): Record<string, unknown> {
  assert.equal(result.isError, true, JSON.stringify(result));
  const error = result.structuredContent?.error;
  assert.ok(error, JSON.stringify(result));
  assert.equal(error.code, code, JSON.stringify(error));
  return error;
}

// Defect caught: a preview that posts, writes a run, a delivery, a change key or memory, or runs anything but the schedule's own task.
test('a schedule preview sends the released owner one readable plan and its digest', async t => {
  const h = await harness(t, 'released_preview');
  const routine = await h.schedule();

  const start = t.mock.method(h.lifecycle, 'start');
  h.settles({ outcome: 'succeeded', message: POST });
  assert.equal((await h.preview(routine.id)).status, 'done');
  assert.equal(start.mock.callCount(), 1);
  const [{ initialData, run }] = start.mock.calls[0]!.arguments;
  releasedPlan(initialData.runtimePlan);
  assert.equal(run.planDigest, practicePlanDigest(parseTestTurnInitialData(initialData).runtimePlan));
  assert.equal(h.instances.dispatched.length, 1);
});

test('a Channel schedule\'s preview returns the post its run would make, and posts and writes nothing', async (t) => {
  const h = await harness(t, 'preview-post');
  const routine = await h.schedule();
  const before = { routine: await h.f.routines.getRoutine(routine.id), memory: await h.memory.getAgentMemory(AGENT) };
  h.settles({ outcome: 'succeeded', message: ` ${POST} `, changeKey: 'spend-200' });
  const preview = await h.preview(routine.id, 'key_post');

  assert.match(String(preview.practiceId), /^pv_/, 'a preview names its conversation, which takes a press');
  assert.deepEqual({ ...preview, ran: { ...preview.ran, agentVersion: undefined }, practiceId: undefined }, {
    status: 'done', scheduleId: routine.id, idempotencyKey: 'key_post', runToken: preview.runToken, practiceId: undefined,
    reportDate: '2027-01-15', verdict: 'would_post', post: { text: POST }, changeKey: 'spend-200',
    toolsUsed: [
      { step: 1, tool: 'metrics_report', service: 'Metrics', outcome: 'ok' },
      { step: 2, tool: 'metrics_budget', service: 'Metrics', outcome: 'refused' },
    ],
    gaps: [
      'Metrics: metrics_budget was refused. Chickpea refused this call, so nothing was sent.',
      'Not in a preview: Files and images with its post, and other changes in Slack.',
      'Not in a preview: Saving to memory.',
    ],
    ran: { agentVersion: undefined, model: MODEL, memory: true, skills: [], place: 'channel' },
    usage: { seconds: 1, charged: true },
    nextStep: preview.nextStep,
    note: PREVIEW_NOTE,
  });
  assert.equal(new Date(EVENING).toISOString().slice(0, 10), '2027-01-16', 'UTC has already turned the date');

  // It ran the schedule's own task as a scheduled run's prompt, as the Owner, read-only, with its preview framing.
  assert.equal(h.instances.dispatched.length, 1);
  const [dispatch] = h.instances.dispatched;
  assert.match(dispatch!.message, /^This is one unattended occurrence of an Agent-owned Chickpea routine\./);
  for (const part of [TASK, HISTORY_TEXT, MEMORY]) assert.ok(dispatch!.message.includes(part), part);
  const data = parseTestTurnInitialData(dispatch!.initialData);
  assert.equal(data.routine, previewFraming('Owner'));
  assert.deepEqual([data.runtimePlan.conversation.surface, data.runtimePlan.actorMembershipId, data.requester.timezone, data.slack?.userId],
    ['test', h.f.owner.membership.id, PACIFIC, h.f.owner.user.slackUserId]);
  assert.match(data.runtimePlan.instructions, /Chickpea itself delivers your returned message as a new message in the owning Slack channel/);

  // Nothing written or posted: Slack was only read, and no run, delivery, change key or memory changed.
  assert.deepEqual(h.slack.calls.filter((method) => !SLACK_READS.has(method)), [], 'Slack is only read');
  assert.ok(h.slack.calls.includes('conversations.members'), 'its Channel check is the real run\'s');
  assert.deepEqual(await h.f.routines.listRuns({ routineId: routine.id, limit: 10 }), [], 'no run row');
  assert.deepEqual(await h.f.routines.getRoutine(routine.id), before.routine, 'no change key, version or next run moved');
  assert.deepEqual(await h.memory.getAgentMemory(AGENT), before.memory, 'memory unchanged');
  assert.equal(before.memory.revision, 1);
});

// Defect caught: a verdict that ignores the Agent's no_op, the schedule's output policy, or the report date's post.
test('the verdict is the real run\'s: no_op, unchanged, a reply under that day\'s post, or nothing when it matches it', async (t) => {
  const h = await harness(t, 'preview-verdicts');
  const daily = await h.schedule();
  const again = async (routine: RoutineDefinition, result: TestRunResult['routineResult'] | undefined, key: string) => {
    h.clock.advance(3 * MINUTE);
    h.settles(result);
    return h.preview(routine.id, key);
  };
  const nothing = await again(daily, { outcome: 'no_op', message: '' }, 'key_no_op');
  assert.deepEqual([nothing.verdict, nothing.why, nothing.post], ['would_post_nothing', 'no_op', undefined]);

  // Today's 9 AM brief posted; a preview now replies under it, or posts nothing when it says the same.
  const morning = await h.posted(daily, MIDNIGHT + 9 * HOUR, 'spend-100');
  const [dayPost] = h.slack.posts;
  assert.equal(morning.deliveryMessageTs, dayPost!.ts);
  const reply = await again(daily, { outcome: 'succeeded', message: POST, changeKey: 'spend-200' }, 'key_reply');
  assert.deepEqual([reply.verdict, reply.post, reply.replyTo], ['would_reply_in_thread', { text: POST }, {
    messageTs: dayPost!.ts, link: `https://slack.com/archives/${CHANNEL}/p${dayPost!.ts.replace('.', '')}`,
  }]);
  const same = await again(daily, { outcome: 'succeeded', message: POST, changeKey: 'spend-100' }, 'key_same');
  assert.deepEqual([same.verdict, same.why, same.post, same.replyTo], ['would_post_nothing', 'same_as_todays_post', undefined, undefined]);

  // A schedule that posts only on change, whose last post (yesterday's) had the same key.
  const onChange = await h.schedule('post_on_change');
  await h.posted(onChange, MIDNIGHT - 15 * HOUR, 'spend-100');
  assert.equal((await h.f.routines.getRoutine(onChange.id))?.lastChangeKeyHash, hashRoutineValue('spend-100'));
  const unchanged = await again(onChange, { outcome: 'succeeded', message: POST, changeKey: 'spend-100' }, 'key_unchanged');
  assert.deepEqual([unchanged.verdict, unchanged.why, unchanged.changeKey], ['would_post_nothing', 'unchanged', 'spend-100']);
  // A real run that posts nothing posts no buttons either: its captured components are not what its post would carry.
  h.clock.advance(3 * MINUTE);
  const captured = answered({ outcome: 'succeeded', message: POST, changeKey: 'spend-100' }) as Extract<TestRunInstanceSettlement, { kind: 'answered' }>;
  h.instances.settleEvery = { ...captured, components: [{ kind: 'next_steps', shows: 'thread', buttons: [{ label: 'Raise it', opens: 'press' }], state: 'open' }] };
  const silent = await h.preview(onChange.id, 'key_unchanged_components');
  assert.deepEqual([silent.verdict, silent.components], ['would_post_nothing', undefined], 'no components for a post that would not happen');
  const changed = await again(onChange, { outcome: 'succeeded', message: POST, changeKey: 'spend-300' }, 'key_changed');
  assert.deepEqual([changed.verdict, changed.post], ['would_post', { text: POST }], 'yesterday\'s post is not today\'s');

  // One without a result, as a scheduled run's would fail.
  const unfinished = await again(daily, undefined, 'key_unfinished');
  assert.deepEqual([unfinished.status, unfinished.verdict, unfinished.gaps[0]], ['done', undefined, NO_RESULT_GAP]);
  assert.equal(h.slack.posts.length, 2, 'only the two real runs posted');
});

// Defect caught: a preview that shows one of a run's several posts, or lists posts for a run that makes one.
test('a preview of a run with several posts shows each, in order; its first is the post', async (t) => {
  const h = await harness(t, 'preview-posts');
  const routine = await h.schedule();
  h.settles({ outcome: 'succeeded', message: POST, moreMessages: [' Second finding. ', 'Third finding.'] });
  const preview = await h.preview(routine.id, 'key_posts');
  assert.deepEqual([preview.verdict, preview.post, preview.posts], ['would_post', { text: POST },
    [{ text: POST }, { text: 'Second finding.' }, { text: 'Third finding.' }]]);
  h.clock.advance(3 * MINUTE);
  h.settles({ outcome: 'succeeded', message: POST });
  const single = await h.preview(routine.id, 'key_single');
  assert.deepEqual([single.verdict, single.posts], ['would_post', undefined]);
});

// Defect caught: a client that polls starts a second run, or a running preview can't be read without its key.
test('a preview still going returns its key, and the same key reads it once done without running it again', async (t) => {
  const h = await harness(t, 'preview-running');
  const routine = await h.schedule();
  const first = await h.preview(routine.id);
  assert.deepEqual([first.status, first.verdict], ['running', undefined]);
  assert.match(first.nextStep, /Call preview_schedule again with the same scheduleId and idempotencyKey/);
  h.settles({ outcome: 'succeeded', message: POST, changeKey: 'spend-200' });
  const read = h.slack.calls.length;
  const done = await h.preview(routine.id, first.idempotencyKey);
  assert.deepEqual([done.status, done.runToken, done.verdict], ['done', first.runToken, 'would_post']);
  assert.equal(h.instances.dispatched.length, 1, 'one run');
  assert.equal(h.slack.calls.length, read, 'a poll reads its preview, not Slack again');
});

// Defect caught: a connection's write tool mounted in a preview, or a connection the schedule doesn't use let in.
test('a preview mounts only the schedule\'s own connections, narrowed to their reads', async (t) => {
  const h = await harness(t, 'preview-connections');
  for (const [id, providerId] of [['connection_docs', 'docs'], ['connection_wiki', 'wiki']] as const) {
    await h.f.config.putConnectionAccount({
      id, providerId, label: providerId === 'docs' ? 'Docs MCP' : 'Wiki MCP', ownerKind: 'team', workspaceId: h.f.workspaceId,
      createdByMembershipId: h.f.owner.membership.id, secretRefId: `secret_${id}`, lifecycle: 'ready',
      policy: {
        kind: 'mcp', url: `https://mcp.${providerId}.example/mcp`, transport: 'streamable-http', authMode: 'bearer', headerNames: [],
        allowedTools: ['search', 'delete_page'],
        discoveredTools: [{ name: 'search', readOnlyHint: true }, { name: 'delete_page' }],
      },
    } as never, 0);
    await h.f.config.putAgentConnectionBinding({ agentId: AGENT, connectionAccountId: id, providerId, allowedCapabilities: [], enabled: true });
  }
  const routine = await h.schedule('post', ['connection_docs']);
  h.settles({ outcome: 'succeeded', message: POST });
  const preview = await h.preview(routine.id, 'key_connections');
  const plan = parseTestTurnInitialData(h.instances.dispatched[0]!.initialData).runtimePlan;
  assert.deepEqual(plan.mcpConnections.map(({ displayName, allowedTools }) => [displayName, allowedTools]), [['Docs MCP', ['search']]]);
  assert.ok(preview.gaps.includes('Not in a preview: Docs MCP: delete_page (not marked as a read).'), JSON.stringify(preview.gaps));
});

// Defect caught: a preview run as someone the schedule doesn't run as, another person's schedule told apart from an unknown one,
// or the person it runs as named to a caller list_schedules names no one to.
test('only the person a schedule runs as previews it; another person\'s DM schedule is not_found', async (t) => {
  const h = await harness(t, 'preview-who');
  await grant(h.f, AGENT, PRIVATE_CHANNEL);
  const routine = await h.schedule('post', [], PRIVATE_CHANNEL);
  // The member may change its Agent, so sees this schedule, but not in its Channel, so not its content or whom it runs as.
  const listed = (await h.member('list_schedules', {})).structuredContent?.schedules
    .find((row: { scheduleId: string }) => row.scheduleId === routine.id);
  assert.deepEqual([listed?.name, listed?.task, listed?.runsAs], [undefined, undefined, { you: false }]);
  const refused = errorOf(await h.member('preview_schedule', { scheduleId: routine.id }), 'not_allowed');
  assert.deepEqual([refused.message, refused.nextStep],
    ['Only the person this schedule runs as can preview it.', 'Tell the person. They can ask the person it runs as to preview it.']);

  // The Owner isn't in that Channel either, but sees the team: list_schedules names whom the member's schedule runs as, and so does the refusal.
  const unread = await h.schedule('post', [], PRIVATE_CHANNEL, h.f.member);
  const unreadRow = (await h.owner('list_schedules', {})).structuredContent?.schedules
    .find((row: { scheduleId: string }) => row.scheduleId === unread.id);
  assert.deepEqual([unreadRow?.name, unreadRow?.task, unreadRow?.runsAs], [undefined, undefined, { you: false, name: 'Maya Member' }]);
  assert.equal(errorOf(await h.owner('preview_schedule', { scheduleId: unread.id }), 'not_allowed').message,
    'This schedule runs as Maya Member, so only Maya Member can preview it.');

  const saved = await h.member('save_schedule', {
    agentId: AGENT, dm: 'me', name: 'Morning check', task: 'Summarize what changed overnight.',
    when: { cron: '0 9 * * 1-5' }, timezone: PACIFIC, post: 'always', requiredConnections: [], idempotencyKey: 'preview-dm',
  });
  assert.notEqual(saved.isError, true, JSON.stringify(saved));
  const [dm] = await h.f.routines.listRoutines(h.f.workspaceId, `D_${h.f.member.user.slackUserId}`);
  assert.ok(dm);
  const theirs = errorOf(await h.owner('preview_schedule', { scheduleId: dm.id }), 'not_found');
  assert.deepEqual(theirs, errorOf(await h.owner('preview_schedule', { scheduleId: 'routine_missing' }), 'not_found'));
  assert.equal(h.instances.dispatched.length, 0, 'nothing ran');
});

// Defect caught: a preview admitted for a person its real run would refuse, here one who left the schedule's Channel.
test('a preview makes the real run\'s Channel check: a runs-as member who left it is refused, and nothing runs', async (t) => {
  const h = await harness(t, 'preview-left');
  const routine = await h.schedule();
  h.members.delete(h.f.owner.user.slackUserId);
  await assert.rejects(h.preview(routine.id, 'key_left'), (error: { error?: { code: string; message: string } }) => {
    assert.equal(error.error?.code, 'schedule_unavailable');
    assert.match(error.error!.message, /no longer in its Channel/);
    return true;
  });
  assert.equal(h.instances.dispatched.length, 0);
});

// Defect caught: runs-as judged by who created the schedule, so its creator still previews it after a take-over and the person it now runs as cannot.
test('after a take-over, the person it now runs as previews it and its creator is refused by that person\'s name', async (t) => {
  const h = await harness(t, 'preview-takeover');
  h.members.add(h.f.member.user.slackUserId);
  const saved = await h.member('save_schedule', {
    agentId: AGENT, channelId: CHANNEL, name: 'Daily brief', task: TASK,
    when: { cron: '0 9 * * *' }, timezone: PACIFIC, post: 'always', requiredConnections: [], idempotencyKey: 'takeover-save',
  });
  assert.notEqual(saved.isError, true, JSON.stringify(saved));
  const [routine] = await h.f.routines.listRoutines(h.f.workspaceId, CHANNEL);
  assert.ok(routine);
  assert.equal((await h.f.config.getAgentScheduleReference(routine.id))?.runsAsMembershipId, h.f.member.membership.id);
  // Before the take-over it runs as the member, so the Owner is refused by the member's name.
  const before = errorOf(await h.owner('preview_schedule', { scheduleId: routine.id }), 'not_allowed');
  assert.equal(before.message, 'This schedule runs as Maya Member, so only Maya Member can preview it.');

  const listed = await h.owner('list_schedules', {});
  const version = listed.structuredContent?.schedules.find((row: { scheduleId: string }) => row.scheduleId === routine.id)?.version;
  const taken = await h.owner('take_over_schedule', { scheduleId: routine.id, version, requiredConnections: [], idempotencyKey: 'takeover' });
  assert.notEqual(taken.isError, true, JSON.stringify(taken));
  assert.equal((await h.f.config.getAgentScheduleReference(routine.id))?.runsAsMembershipId, h.f.owner.membership.id);

  const refused = errorOf(await h.member('preview_schedule', { scheduleId: routine.id }), 'not_allowed');
  assert.equal(refused.message, 'This schedule runs as Owner, so only Owner can preview it.');
  h.settles({ outcome: 'succeeded', message: POST });
  const preview = await h.preview(routine.id, 'key_takeover');
  assert.deepEqual([preview.status, preview.verdict], ['done', 'would_post']);
  const data = parseTestTurnInitialData(h.instances.dispatched[0]!.initialData);
  assert.deepEqual([data.runtimePlan.actorMembershipId, data.slack?.userId], [h.f.owner.membership.id, h.f.owner.user.slackUserId]);
});

// Defect caught: a refusal to a caller who can't read the schedule naming the person it runs as only while that is its creator,
// so after a take-over it named no one though list_schedules names them.
test('after a take-over, a refusal to a caller who can\'t read the schedule names whom it runs as now, as list_schedules does', async (t) => {
  const h = await harness(t, 'preview-takeover-unread');
  await grant(h.f, AGENT, PRIVATE_CHANNEL);
  // The Owner saves it in a Channel they aren't in, so they can't read it; then the member takes it over.
  const routine = await h.schedule('post', [], PRIVATE_CHANNEL);
  await reassignRoutineAgentAuthority({
    scheduleId: routine.id, runsAsMembershipId: h.f.member.membership.id, config: h.f.config, identity: h.f.identity,
  });
  const row = (await h.owner('list_schedules', {})).structuredContent?.schedules
    .find((listed: { scheduleId: string }) => listed.scheduleId === routine.id);
  assert.deepEqual([row?.name, row?.runsAs], [undefined, { you: false, name: 'Maya Member' }]);
  assert.equal(errorOf(await h.owner('preview_schedule', { scheduleId: routine.id }), 'not_allowed').message,
    'This schedule runs as Maya Member, so only Maya Member can preview it.');
  assert.equal(h.instances.dispatched.length, 0, 'nothing ran');
});

// Defect caught: a shared Channel's preview reads other Channels its real run is refused, and says nothing of it.
test('a shared Channel\'s preview says its real run reads only that Channel in Slack, and a poll by its key says it too', async (t) => {
  const h = await harness(t, 'preview-shared');
  const routine = await h.schedule();
  h.channel.shared = true;
  h.settles({ outcome: 'succeeded', message: POST });
  const preview = await h.preview(routine.id, 'key_shared');
  assert.deepEqual([preview.status, preview.verdict], ['done', 'would_post']);
  assert.ok(preview.gaps.includes('Its Channel is shared with another organization, so in Slack its real run reads only that ' +
    'Channel and its canvas. Reads here of other Channels, their canvases or people\'s profiles may be refused when it runs.'),
  JSON.stringify(preview.gaps));
  h.channel.shared = false;
  assert.deepEqual((await h.preview(routine.id, 'key_shared')).gaps, preview.gaps);
});

// Defect caught: a verdict read as what the next scheduled run would do, which never replies under an earlier post.
test('the tool, its verdict and the guide say the verdict is what a run now would do', async (t) => {
  const LATER = /A scheduled run on a later day, or at a later time today, posts at the top level/;
  const verdict = previewScheduleOutput.shape.verdict.description ?? '';
  assert.match(verdict, /^Once done with a result: what a run started now would do with it\. /);
  assert.match(verdict, LATER);
  assert.match(previewScheduleOutput.shape.status.description ?? '', /done: verdict says what a run started now would do/);
  const { description } = FIVE_ZERO_TOOLS.preview_schedule;
  assert.match(description, /as a run started now would/);
  assert.doesNotMatch(description, /real run/);
  const { guide } = playbookSection('schedule');
  assert.match(guide, /`preview_schedule` with its `scheduleId` runs it once now and shows the person privately what a run now would post/);
  assert.match(guide, LATER);

  const h = await harness(t, 'preview-run-now');
  const daily = await h.schedule();
  await h.posted(daily, MIDNIGHT + 9 * HOUR, 'spend-100');
  h.settles({ outcome: 'succeeded', message: POST, changeKey: 'spend-200' });
  const reply = await h.preview(daily.id, 'key_run_now');
  assert.equal(reply.verdict, 'would_reply_in_thread');
  assert.match(reply.nextStep, /The verdict is what a run now would do\. A scheduled run on a later day, or at a later time today, posts at the top level, and its result can differ\./);
});

// Defect caught: a deleted schedule refused as one that can't run, or an off or paused one previewed as if it would run.
test('a deleted schedule is not_found; an off or paused one previews, with a gap saying it won\'t run', async (t) => {
  const h = await harness(t, 'preview-state');
  const routine = await h.schedule();
  const version = async () => (await h.owner('list_schedules', {})).structuredContent?.schedules
    .find((row: { scheduleId: string }) => row.scheduleId === routine.id)?.version;
  h.settles({ outcome: 'succeeded', message: POST });
  const paused = await h.owner('pause_schedule', { scheduleId: routine.id, version: await version(), idempotencyKey: 'pause' });
  assert.notEqual(paused.isError, true, JSON.stringify(paused));
  const whilePaused = await h.preview(routine.id, 'key_paused');
  assert.deepEqual([whilePaused.verdict, whilePaused.gaps[0]], ['would_post', 'This schedule is paused, so it won\'t run until it\'s turned back on.']);

  const resumed = await h.owner('resume_schedule', { scheduleId: routine.id, version: await version(), idempotencyKey: 'resume' });
  assert.notEqual(resumed.isError, true, JSON.stringify(resumed));
  const off = await h.owner('pause_schedule', { scheduleId: routine.id, version: await version(), turnOff: true, idempotencyKey: 'off' });
  assert.notEqual(off.isError, true, JSON.stringify(off));
  const whileOff = await h.preview(routine.id, 'key_off');
  assert.deepEqual([whileOff.verdict, whileOff.gaps[0]], ['would_post', 'This schedule is off, so it won\'t run until it\'s turned back on.']);

  const proposed = await h.owner('delete_schedule', { scheduleId: routine.id, version: await version(), idempotencyKey: 'delete' });
  assert.equal(proposed.structuredContent?.status, 'needs_confirmation', JSON.stringify(proposed));
  const deleted = await h.owner('confirm_change', { confirmToken: proposed.structuredContent?.confirmation.confirmToken });
  assert.notEqual(deleted.isError, true, JSON.stringify(deleted));
  assert.notEqual((await h.f.routines.getRoutine(routine.id))?.deletedAt, null);
  const dispatched = h.instances.dispatched.length;
  assert.deepEqual(errorOf(await h.owner('preview_schedule', { scheduleId: routine.id }), 'not_found'),
    errorOf(await h.owner('preview_schedule', { scheduleId: 'routine_missing' }), 'not_found'));
  assert.equal(h.instances.dispatched.length, dispatched, 'nothing ran');
});

// Defect caught: a preview's practice conversation offered a follow-up, which quotes a preview with no answer.
test('a preview\'s practice conversation takes no follow-up question: its practiceId is for a press alone', async (t) => {
  const h = await harness(t, 'preview-one-turn');
  const routine = await h.schedule();
  h.settles({ outcome: 'succeeded', message: POST });
  const preview = await h.preview(routine.id, 'key_one_turn');
  assert.equal(preview.status, 'done');

  const run = await h.owner('get_practice_run', { runToken: preview.runToken });
  assert.notEqual(run.isError, true, JSON.stringify(run));
  const answer = run.structuredContent!;
  assert.deepEqual([answer.status, answer.practiceId, answer.turn], ['answered', preview.practiceId, undefined]);
  assert.doesNotMatch(answer.nextStep, /follow-up in this conversation/);
  assert.match(answer.nextStep, /a schedule's preview, so it takes no follow-up question/);
  const step = (await h.owner('get_practice_run', { runToken: preview.runToken, step: 1 })).structuredContent!;
  assert.deepEqual([step.stepResult?.step, step.practiceId, step.turn], [1, preview.practiceId, undefined]);
  assert.deepEqual((await h.owner('list_practice_runs', { agentId: AGENT })).structuredContent?.runs, [], 'not listed as a conversation');

  // Its conversation, by the id the store keeps, takes no follow-up.
  const store = (await h.f.service.testRunStore({
    userId: h.f.owner.user.id, membershipId: h.f.owner.membership.id, organizationId: h.f.owner.membership.organizationId,
    origin: { kind: 'mcp', clientId: 'client_preview-one-turn' },
  }))!;
  const kept = await store.observe({
    organizationId: h.f.owner.membership.organizationId, actorMembershipId: h.f.owner.membership.id, runToken: preview.runToken,
  });
  assert.ok(kept?.practiceId);
  const followUp = errorOf(await h.owner('practice_agent', { agentId: AGENT, question: 'Anything else?', practiceId: kept.practiceId }), 'not_found');
  assert.deepEqual([followUp.message, followUp.nextStep], [
    'That practiceId is a schedule\'s preview, which takes no follow-up question, only a press.',
    'To preview the schedule again, call preview_schedule with its scheduleId. To ask the Agent something, leave out practiceId. To press a button on its post, send press.',
  ]);
  assert.equal(h.instances.dispatched.length, 1, 'only the preview ran');
});

// Defect caught: a membership check Slack didn't answer read as the person having lost the Agent.
test('a Channel membership check that can\'t be verified is refused in a neutral sentence', async (t) => {
  const h = await harness(t, 'preview-unverified');
  const routine = await h.schedule();
  h.channel.membersError = 'missing_scope';
  await assert.rejects(h.preview(routine.id, 'key_unverified'), (error: { error?: { code: string; message: string } }) => {
    assert.deepEqual([error.error?.code, error.error?.message], ['schedule_unavailable',
      'This schedule can\'t run right now: Chickpea couldn\'t confirm that you can still use its Agent there. Its real run would fail the same way.']);
    return true;
  });
  assert.equal(h.instances.dispatched.length, 0);
});

// Defect caught: a preview whose run asked a question drops it, or still says buttons and forms are not in a preview.
test('a preview with ask_user returns the question as a component under the post, and no gap says buttons are off', async (t) => {
  const h = await harness(t, 'preview-components');
  const routine = await h.schedule();
  const question = {
    kind: 'question' as const, shows: 'thread' as const, title: 'Raise the daily budget to $120?',
    buttons: [{ label: 'Raise to $120', opens: 'press' as const }, { label: 'Keep $100', opens: 'press' as const }], state: 'open' as const,
  };
  const settled = answered({ outcome: 'succeeded', message: POST, changeKey: 'spend-200' });
  assert.equal(settled.kind, 'answered');
  h.instances.settleEvery = { ...(settled as Extract<TestRunInstanceSettlement, { kind: 'answered' }>), components: [question] };
  const preview = await h.preview(routine.id, 'key_components');
  assert.equal(preview.status, 'done');
  assert.deepEqual(preview.components, [question]);
  assert.ok(!preview.gaps.some((gap) => /buttons|forms/.test(gap)), JSON.stringify(preview.gaps));
  assert.equal(h.slack.posts.length, 0, 'nothing posted');

  // A run of several posts: each component says which post it goes with, past the first.
  h.clock.advance(3 * MINUTE);
  const several = answered({ outcome: 'succeeded', message: POST, moreMessages: ['Second finding.'] });
  h.instances.settleEvery = { ...(several as Extract<TestRunInstanceSettlement, { kind: 'answered' }>), components: [question, { ...question, post: 2 }] };
  const posted = await h.preview(routine.id, 'key_components_posts');
  assert.deepEqual(posted.components, [question, { ...question, post: 2 }]);
  assert.deepEqual(posted.posts?.map(({ text }) => text), [POST, 'Second finding.']);
});

for (const [engine, model] of [['claude-code', 'anthropic/claude-sonnet-4-6'], ['codex', 'openai/gpt-6.1-terra']] as const) {
  test(engine + ' preview preserves Runs as and replay, but refuses a new subscription run', async t => {
    const h = await harness(t, 'preview-block');
    const routine = await h.schedule();
    h.settles({ outcome: 'succeeded', message: POST });
    const previous = await h.preview(routine.id, 'same_key');
    const request = { scheduleId: routine.id, idempotencyKey: 'same_key' };
    const before = errorOf(await h.member('preview_schedule', request), 'not_allowed');
    const { routeForEnrollment } = await import('./fixtures/engine-binding.ts');
    t.after(routeForEnrollment(AGENT, h.f.member.membership.id, engine));
    await enroll(h.f.config, AGENT, model, engine);
    const reads = h.slack.calls.length;
    assert.deepEqual(await h.preview(routine.id, 'same_key'), previous);
    assert.deepEqual(errorOf(await h.member('preview_schedule', request), 'not_allowed'), before);
    assert.equal(h.slack.calls.length, reads);
    await assert.rejects(h.preview(routine.id, 'new_key'), (e: any) => e.error?.code === 'model_unavailable');
    assert.equal(h.instances.dispatched.length, 1);
  });
}

test('an enrolled hosted preview cannot dispatch even with a prefilled Claude route', async t => {
  const { hostedClaude, transportEnv } = await import('./fixtures/hosted-claude.ts');
  const { unusedEngineBinding, frozenSubscription } = await import('./fixtures/engine-binding.ts');
  const { configureWorkspaceSubscriptionEnrollment, resetInstallationAdmissionForTests } =
    await import('../src/config/installation-admission.ts');
  const { configurePlatformFunding, resetPlatformFundingForTests } = await import('../src/config/platform-funding.ts');
  const { EVERY_PROVIDER_FUNDED, NO_RUN_FEES } = await import('./helpers/platform-funding.ts');
  const { warmHostedClaude } = await import('../src/config/hosted-engine.ts');
  const env = { ...transportEnv('fixture_preview'), ENGINE: unusedEngineBinding };
  const h = await harness(t, 'prefilled', env);
  const routine = await h.schedule();
  const f = await hostedClaude(t, env, h.f.workspaceId);
  configureWorkspaceSubscriptionEnrollment(async () => true);
  configurePlatformFunding({ ...EVERY_PROVIDER_FUNDED, ...NO_RUN_FEES, funding: async () => 'customer',
    admit: async () => assert.fail(), charge: async () => assert.fail() });
  t.after(() => { resetInstallationAdmissionForTests(); resetPlatformFundingForTests(); });
  assert.ok(await warmHostedClaude(f.env));
  const resolve = h.seams.access!.authority!;
  let prepared = false;
  h.seams.access!.authority = async (row, current) => {
    const access = await resolve(row, current);
    access.assignment.model = 'anthropic/claude-sonnet-4-6';
    access.assignment.modelRoute = { ...frozenSubscription(h.f.workspaceId, 'claude-code'), connection: f.binding };
    prepared = true;
    return access;
  };
  await assert.rejects(h.preview(routine.id), (e: any) => e.error?.code === 'model_unavailable' &&
    e.error.message === "Research can't run right now. This deployment cannot resolve its model.");
  assert.ok(prepared);
  assert.equal(h.instances.dispatched.length, 0);
});

test('show_schedule_preview only reopens a preview for its runner, with no new dispatch even on a miss', async (t) => {
  const h = await harness(t, 'preview-display');
  const routine = await h.schedule();
  const scheduleId = routine.id;
  const show = (idempotencyKey: string) => h.owner('show_schedule_preview', { scheduleId, idempotencyKey });
  errorOf(await show('missing'), 'not_found');
  h.settles({ outcome: 'succeeded', message: POST, moreMessages: ['Second finding.'] });
  const preview = await h.preview(scheduleId, 'original');
  errorOf(await h.member('show_schedule_preview', { scheduleId, idempotencyKey: preview.idempotencyKey }), 'not_allowed');
  const repeat = await h.preview(scheduleId, 'cached');
  const result = await show(repeat.idempotencyKey);
  assert.equal(result.structuredContent?.agentId, AGENT);
  assert.equal(result.structuredContent?.name, 'Research');
  assert.equal(result.structuredContent?.runToken, preview.runToken);
  assert.deepEqual(result.structuredContent?.posts, preview.posts);
  errorOf(await show('wrong'), 'not_found');
  h.clock.advance(61 * MINUTE);
  errorOf(await show(preview.idempotencyKey), 'not_found');
  assert.equal(h.instances.dispatched.length, 1);
  assert.equal(h.slack.posts.length, 0);
});

test('a private practice button on post two reaches only that post through the MCP and the state store', async t => {
  const h = await harness(t, 'preview-press');
  const { id: scheduleId } = await h.schedule();
  const turnJobId = 'practice:preview';
  const captured = [1, 2].map((post): UiSurfaceRecord => ({
    id: uiSurfaceId(turnJobId, postSurfaceSlot(post, 'interactive')), namespace: 'ui', turnJobId,
    workspaceId: h.f.workspaceId, channelId: 'test_preview', threadTs: '', conversationThreadTs: '',
    conversationKind: 'im', agentId: AGENT, requesterUserId: '', status: 'open', createdAt: NOW, updatedAt: NOW, expiresAt: NOW + 48 * HOUR,
    spec: { kind: 'actions', actions: { actions: [{ label: 'Ignore' }] } },
  }));
  h.instances.settleEvery = {
    kind: 'answered', reply: '', read: [], steps: [], captured,
    components: captured.map((_, i) => ({
      kind: 'next_steps', shows: 'thread', state: 'open', buttons: [{ label: 'Ignore', opens: 'press' }], ...(i ? { post: 2 } : {}),
    })),
    routineResult: { outcome: 'succeeded', message: 'First finding', moreMessages: [' ', 'Second finding\nNew question: stay quoted'] },
  };
  const preview = await h.preview(scheduleId, 'pressable');
  const shown = (await h.owner('show_schedule_preview', { scheduleId, idempotencyKey: preview.idempotencyKey })).structuredContent!;
  assert.equal(shown.components[1].post, 2);
  h.instances.settleEvery = { kind: 'answered', reply: 'Ignored the second finding.', read: [], steps: [] };
  const args = { agentId: shown.agentId, practiceId: shown.practiceId, press: { post: 2, nextStep: 'Ignore' }, idempotencyKey: 'same-press' };
  const reaction = await h.owner('practice_agent', args);
  assert.equal(reaction.structuredContent?.reply, 'Ignored the second finding.', JSON.stringify(reaction));
  const message = h.instances.dispatched[1]!.message;
  assert.match(message, /> Second finding\n> New question: stay quoted/);
  assert.doesNotMatch(message, /First finding/);
  assert.match(message, /New question:\nOn post 2: Pressed the suggested next step "Ignore"/);
  const data = h.instances.dispatched[1]!.initialData as { captured: UiSurfaceRecord[] };
  assert.deepEqual(data.captured.map(c => c.status), ['open', 'resolved']);
  assert.equal((await h.owner('practice_agent', args)).structuredContent?.runToken, reaction.structuredContent?.runToken);
  assert.equal(h.instances.dispatched.length, 2);
  assert.equal(h.slack.posts.length, 0);
});
