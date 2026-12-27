/**
 * A scheduled post carries cards, a chart, details, a table and next steps.
 * Questions and forms post under it. Its surfaces are recorded once Slack has the post,
 * and a click on them is admitted exactly as a click under a live reply is.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { AgentInstanceHandle, DispatchReceipt } from '@flue/runtime';
import { WebClient } from '@slack/web-api';

import { ROUTINE_RESULT_DATA_NAME } from '../src/agents/routine-execution.ts';
import { processGatewaySlackEnvelope, processGatewayUiAction } from '../src/channels/slack.ts';
import type { EffectiveSlackConfig } from '../src/config/effective-config.ts';
import { closeNodeStateStores, resolveStores, type AppStores } from '../src/config/state-backend.ts';
import { SqliteConfigStore } from '../src/config/store.ts';
import type { CustomAgentConfig } from '../src/config/types.ts';
import { executeRoutineOccurrence } from '../src/routines/execution.ts';
import { ROUTINE_LIMITS } from '../src/routines/limits.ts';
import { placeRoutineResultComponents, routineResultComponents } from '../src/routines/post-components.ts';
import { routineDestinationBindingDigest } from '../src/routines/ids.ts';
import { prepareRoutinePrompt } from '../src/routines/prompt.ts';
import type { RoutineRuntimeAccess } from '../src/routines/runtime.ts';
import { agentRoutineDeletion, SqliteRoutineStore } from '../src/routines/store.ts';
import type { RoutineDefinition, RoutineRun } from '../src/routines/types.ts';
import type { GatewayDeploymentClient } from '../src/slack/gateway/client.ts';
import type { GatewayUiActionDelivery } from '../src/slack/gateway/protocol.ts';
import { SLACK_TABLE_PRESENTATION_DATA_NAME } from '../src/slack/table-presentation.ts';
import type { TurnJob } from '../src/slack/turn-job-types.ts';
import { SLACK_DISPLAY_COMPONENTS_DATA_NAME } from '../src/slack/ui/display-tools.ts';
import type { SlackUiMessage, SlackUiStateValue } from '../src/slack/ui/interaction-payload.ts';
import { INTERACTIVE_SURFACE_SLOT, SLACK_SCHEDULED_SURFACE_DATA_NAME } from '../src/slack/ui/interactive-tools.ts';
import { formFieldActionId, formFieldBlockId } from '../src/slack/ui/render-form.ts';
import {
  displaySurfaceId,
  POST_STEP_KIND,
  postSurfaceSlot,
  uiActionId,
  uiBlockId,
  uiPostStepValue,
  uiSurfaceId,
  uiValue,
  type UiSurfaceRecord,
} from '../src/slack/ui/surface.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

const TEAM = 'T1';
const CHANNEL = 'C1';
const RUNS_AS = 'U1';
const OTHER = 'U2';
// Today at 08:00 UTC: a click is judged by the real clock, so a fixed day expires the post's card sets a week later.
const DUE_AT = (() => {
  const today = new Date();
  return Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), 8, 0);
})();
const SAVED_THREAD = '1796000000.000100';
/** The runs-as member's DM with the Agent, and the thread a DM schedule posts in. */
const DM = 'D1';
const DM_THREAD = '1796000000.000200';
const MESSAGE = 'Spend reached 92% of the daily budget by 8 a.m.';

const AGENT: CustomAgentConfig = {
  id: 'agent_support', kind: 'user', revision: 1, name: 'support', instructions: 'Watch the ad budget.', enabled: true,
  lifecycle: 'active', editPolicy: 'creator_and_admins', model: 'local-stub/scheduled-post',
  skills: [], mcpServers: [], apiConnections: [], repositories: [],
  slackPresence: {
    requestedHandle: 'support', normalizedHandle: 'support', desiredState: 'active', health: 'healthy', userGroupId: 'SSUPPORT',
    avatar: { kind: 'generated', revision: 1, seed: 'support' },
  },
};

const QUESTION = {
  kind: 'question',
  question: { question: 'Raise the daily budget to $120?', options: [{ label: 'Raise to $120', recommended: true }, { label: 'Keep $100' }] },
};
const NEXT_STEPS = { kind: 'actions', actions: { actions: [{ label: 'Draft the change note' }] } };
const CARDS = { caption: 'Campaigns over pace', cards: [{ title: 'Spring sale', body: '118% of pace', actions: [{ label: 'Pause it' }] }] };
const CHART = { title: 'Spend by hour', type: 'line', categories: ['6am', '7am', '8am'], series: [{ name: 'Spend', values: [40, 71, 92] }] };
const DETAILS = { title: 'How pace is computed', markdown: 'Spend so far divided by the share of the day gone.' };
const TABLE = {
  caption: 'Campaign spend so far today', presentation: 'static',
  columns: [{ header: 'Campaign' }, { header: 'Spend', type: 'number' }],
  rows: [['Spring sale', 61], ['Brand', 22], ['Retargeting', 9], ['Search', 8], ['Video', 6], ['Display', 4], ['Social', 3]],
};

/** What Slack holds: every message posted, keyed by ts, and the replies under each. */
interface SlackPost {
  token: string;
  channel: string;
  ts: string;
  thread_ts?: string;
  text?: string;
  blocks: Array<Record<string, unknown>>;
  username?: string;
  icon_url?: string;
}

/**
 * The routine's Slack, answering like Slack: a reply needs a thread that
 * exists, an Agent app's token takes no persona, a channel the bot is not in
 * refuses the post, and blocks it will not draw refuse it with the code
 * `refuseBlocks` names. A message `unconfirmed` picks is taken, but its
 * answer comes back without its ts.
 */
function routineSlack(options: {
  refusePosts?: string;
  notInChannel?: string;
  refuseBlocks?: (blocks: Array<Record<string, unknown>>) => string | undefined;
  unconfirmed?: (post: SlackPost) => boolean;
} = {}) {
  const posts: SlackPost[] = [];
  /** Posts Slack refused because the bot is not in the Channel, by token. */
  const refused: string[] = [];
  /** Posts Slack refused for their blocks, as the block types each carried. */
  const refusedBlocks: string[][] = [];
  let next = 1;
  const known = new Set([SAVED_THREAD, DM_THREAD]);
  const answer = (body: Record<string, unknown>) => Response.json(body);
  const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const method = String(url).split('/').at(-1)!;
    const token = String(new Headers(init?.headers).get('authorization') ?? '').replace(/^Bearer /, '');
    const params = new URLSearchParams(String(init?.body ?? ''));
    if (method === 'chat.postMessage') {
      if (options.refusePosts) return answer({ ok: false, error: options.refusePosts });
      if (token === options.notInChannel) {
        refused.push(token);
        return answer({ ok: false, error: 'not_in_channel' });
      }
      if (token === 'xoxb-app' && (params.has('username') || params.has('icon_url'))) return answer({ ok: false, error: 'missing_scope' });
      const thread = params.get('thread_ts') ?? undefined;
      if (thread && !known.has(thread)) return answer({ ok: false, error: 'thread_not_found' });
      const blocks = JSON.parse(params.get('blocks') ?? '[]') as Array<Record<string, unknown>>;
      const blockRefusal = options.refuseBlocks?.(blocks);
      if (blockRefusal) {
        refusedBlocks.push(blocks.map((block) => String(block.type)));
        return answer({ ok: false, error: blockRefusal });
      }
      const ts = `1796000100.${String(next += 1).padStart(6, '0')}`;
      known.add(ts);
      const post: SlackPost = {
        token, channel: params.get('channel')!, ts, ...(thread ? { thread_ts: thread } : {}),
        ...(params.has('text') ? { text: params.get('text')! } : {}),
        blocks,
        ...(params.has('username') ? { username: params.get('username')! } : {}),
        ...(params.has('icon_url') ? { icon_url: params.get('icon_url')! } : {}),
      };
      posts.push(post);
      return answer({ ok: true, channel: params.get('channel'), ...(options.unconfirmed?.(post) ? {} : { ts }) });
    }
    return answer({ ok: true, messages: [], members: [], channel: { id: CHANNEL } });
  };
  const client = (token = 'xoxb-test') => new WebClient(token, {
    slackApiUrl: 'https://slack.invalid/api/', retryConfig: { retries: 0 }, fetch: fetch as never,
  });
  return { posts, refused, refusedBlocks, client };
}

interface Fixture {
  stores: AppStores;
  jobs: TurnJob[];
  ownerMembershipId: string;
  messages: SlackUiMessage[];
  calls(operation: string): Record<string, unknown>[];
  ephemerals(): string[];
  click(surface: Pick<UiSurfaceRecord, 'id' | 'threadTs' | 'messageTs'>, patch?: Partial<GatewayUiActionDelivery> & { message?: SlackUiMessage }): Promise<void>;
  reply(threadTs: string, user: string, text: string): Promise<void>;
  surface(id: string): Promise<UiSurfaceRecord | undefined>;
  turnSurfaces(turnJobId: string): Promise<UiSurfaceRecord[]>;
  /** A top-level post's words in its thread's record. */
  recorded(ts: string): Promise<string | undefined>;
}

/** One workspace whose Channel grants the Agent, and a gateway that answers Slack's reads for a click. */
async function withFixture(body: (f: Fixture) => Promise<void>): Promise<void> {
  const envKeys = ['TAG_DB_PATH', 'SLACK_STATE_DB_PATH', 'CHICKPEA_AUTH_DB_PATH'] as const;
  const previousEnv = envKeys.map((key) => process.env[key]);
  for (const key of envKeys) process.env[key] = ':memory:';
  closeNodeStateStores();
  const stores = resolveStores();
  try {
    const owner = await createSlackOwner(stores.identity, { teamId: TEAM, userId: RUNS_AS });
    await stores.config.createAgent({ ...AGENT, creatorMembershipId: owner.membership.id });
    await stores.config.ensureWorkspaceInstallation({
      workspaceId: TEAM, transportMode: 'gateway', appId: 'A1', botUserId: 'UBOT', gatewayBindingId: 'binding1',
    });
    await stores.config.putChannel({ workspaceId: TEAM, channelId: CHANNEL, label: 'ads', lifecycle: 'active' }, 0);
    await stores.config.putAgentChannelGrant({
      workspaceId: TEAM, channelId: CHANNEL, agentId: AGENT.id, status: 'active',
      createdByMembershipId: owner.membership.id, channelLabel: 'ads', channelIsPrivate: false,
    }, 0);
    const channel = { id: CHANNEL, name: 'ads', is_channel: true, is_private: false, is_member: true, is_archived: false };
    const messages: SlackUiMessage[] = [];
    const calls: Array<{ operation: string; input: Record<string, unknown> }> = [];
    const gateway = {
      workspaceId: TEAM,
      async loadBinding() { return { workspaceId: TEAM, appId: 'A1', botUserId: 'UBOT', bindingId: 'binding1' }; },
      async call(operation: string, input: Record<string, unknown>) {
        calls.push({ operation, input });
        if (operation === 'users.info') {
          return { user: { id: input.user, team_id: TEAM, name: input.user, deleted: false, is_bot: false, is_app_user: false } };
        }
        if (operation === 'conversations.info') {
          return { channel: input.channel === DM ? { id: DM, is_im: true, user: RUNS_AS, is_archived: false } : channel };
        }
        if (operation === 'conversations.members') return { members: [RUNS_AS, OTHER, 'UBOT'] };
        if (operation === 'users.conversations') return { channels: [channel] };
        if (operation === 'conversations.replies' || operation === 'conversations.history') return { ok: true, messages };
        if (operation.startsWith('chat.')) return { ok: true, ts: '1796000900.000900', channel: CHANNEL };
        throw new Error(`Unexpected gateway operation: ${operation}`);
      },
    } as unknown as GatewayDeploymentClient;
    const jobs: TurnJob[] = [];
    const execution = {
      stores,
      enqueueTurn: async (job: TurnJob) => { jobs.push(job); return { ok: true as const, value: null }; },
    };
    // The gateway's ingress runs on Cloudflare; only Slack's own deliveries see that target.
    const asGateway = async <T>(run: () => Promise<T>): Promise<T> => {
      const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Cloudflare-Workers' } });
      try {
        return await run();
      } finally {
        if (previous) Object.defineProperty(globalThis, 'navigator', previous);
        else Reflect.deleteProperty(globalThis, 'navigator');
      }
    };
    const execute = stores.slackState.executeUiSurface!;
    let clicks = 0;
    await body({
      stores,
      jobs,
      ownerMembershipId: owner.membership.id,
      messages,
      calls: (name) => calls.filter(({ operation }) => operation === name).map(({ input }) => input),
      ephemerals: () => calls.filter(({ operation }) => operation === 'chat.postEphemeral').map(({ input }) => String(input.text)),
      async click(surface, patch = {}) {
        clicks += 1;
        await asGateway(() => processGatewayUiAction({
          protocolVersion: 1, kind: 'interaction.ui_action', deliveryId: `ui:${surface.id}:${clicks}`,
          bindingId: 'binding1', workspaceId: TEAM, userId: RUNS_AS, containerType: 'message',
          channelId: CHANNEL, messageTs: surface.messageTs ?? '1796000999.000999', threadTs: surface.threadTs, isEphemeral: false, viewId: null,
          actionId: uiActionId('ui', 'question', 0), blockId: uiBlockId('ui', surface.id, 1),
          actionType: 'button',
          value: (patch.actionId === uiActionId('ui', POST_STEP_KIND, 0) ? uiPostStepValue : uiValue)(surface.id, 0),
          selected: [], state: {},
          actionTs: `1796001000.${String(clicks).padStart(6, '0')}`, triggerId: 'trigger1',
          ...patch,
        }, undefined, gateway, execution));
      },
      async reply(threadTs, user, text) {
        clicks += 1;
        const ts = `1796002000.${String(clicks).padStart(6, '0')}`;
        assert.equal(await asGateway(() => processGatewaySlackEnvelope({
          workspaceId: TEAM, eventId: `EvReply${clicks}`, eventTime: 1796002000,
          event: { type: 'message', channel: CHANNEL, channel_type: 'channel', user, ts, thread_ts: threadTs, text },
        }, undefined, gateway, execution)), 'accepted');
      },
      async surface(id) {
        const response = await execute({ kind: 'get_surface', id });
        return response.kind === 'surface' ? response.surface ?? undefined : undefined;
      },
      async recorded(ts) {
        return (await stores.config.listSlackPublicContext(TEAM, CHANNEL, ts)).find((row) => row.messageTs === ts)?.text;
      },
      async turnSurfaces(turnJobId) {
        const response = await execute({ kind: 'list_turn_surfaces', turnJobId });
        return response.kind === 'surfaces' ? response.surfaces : [];
      },
    });
  } finally {
    closeNodeStateStores();
    envKeys.forEach((key, index) => {
      if (previousEnv[index] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[index];
    });
  }
}

/**
 * One occurrence through the real executor and delivery, the run's reply
 * being `data`: the result it submitted and the components it recorded.
 */
async function runOccurrence(f: Fixture, input: {
  id: string;
  data: Record<string, unknown[]>;
  slack: ReturnType<typeof routineSlack>;
  threadTs?: string;
  access?: Partial<RoutineRuntimeAccess>;
  /** Access on a fresh resolve, as when the Agent's own bot is no longer in the Channel. */
  respoken?: Partial<RoutineRuntimeAccess>;
  /** A schedule in the runs-as member's DM with the Agent, posting in its thread there. */
  direct?: boolean;
  /** Each wait delivery asked for, none of which is waited. */
  sleeps?: number[];
}): Promise<RoutineRun> {
  // A DM schedule runs once its Agent's schedule reference binds it, which lives beside it in one database.
  const dir = input.direct ? mkdtempSync(join(tmpdir(), 'chickpea-routine-post-components-')) : undefined;
  const path = dir ? join(dir, 'state.db') : ':memory:';
  const store = new SqliteRoutineStore(path, () => DUE_AT);
  const references = dir ? new SqliteConfigStore(path, agentRoutineDeletion, { agents: [] }) : undefined;
  try {
    const destination = input.direct
      ? { kind: 'direct_thread' as const, conversationId: DM, threadTs: DM_THREAD, ownerMembershipId: f.ownerMembershipId }
      : input.threadTs ? { kind: 'channel' as const, channelId: CHANNEL, threadTs: input.threadTs } : undefined;
    const saved = await store.save({
      actorId: RUNS_AS, actorClass: 'member', workspaceId: TEAM, channelId: input.direct ? DM : CHANNEL,
      ...(destination ? { destination } : {}),
      ...(input.direct ? { sourceVisibility: 'private' as const } : {}),
      draft: {
        action: 'create', routineId: `routine_${input.id}`, nextRunAt: DUE_AT, projectedDailyStarts: 1,
        reservations: [{ windowStart: DUE_AT, count: 1 }],
        definition: {
          name: 'Budget pace', description: '', taskText: 'Every morning, report budget pace and ask before raising it.',
          triggerKind: 'schedule', scheduleInput: '0 8 * * *',
          scheduleJson: JSON.stringify({ version: 1, kind: 'cron', expression: '0 8 * * *' }),
          timezone: 'UTC', outputPolicy: 'post', authorityMode: input.direct ? 'live_direct_member_v1' : 'live_channel_v1',
        },
      },
      idempotencyKey: `create:${input.id}`,
    });
    if (references && destination?.kind === 'direct_thread') {
      await references.createAgent({ ...AGENT, creatorMembershipId: f.ownerMembershipId });
      const digest = routineDestinationBindingDigest(saved.id, TEAM, destination);
      const reference = await references.putAgentScheduleReference({
        boundRoutineVersion: saved.authorityBindingVersion ?? saved.version, scheduleId: saved.id,
        agentId: AGENT.id, workspaceId: TEAM, channelId: DM, destinationKind: 'direct_thread',
        destinationBindingDigest: digest, createdByMembershipId: f.ownerMembershipId, runsAsMembershipId: f.ownerMembershipId,
        authorityReceiptId: 'receipt_runs_as', requiredConnectionAccountIds: [], state: 'active',
      });
      await store.activateDirectRoutine({
        routineId: saved.id, expectedVersion: saved.version, expectedReferenceRevision: reference.revision, destinationBindingDigest: digest,
      });
    }
    const run = await store.createOccurrence({
      runId: input.id, idempotencyKey: `run:${input.id}`, routineId: `routine_${input.id}`, routineVersion: 1,
      scheduledFor: DUE_AT, triggerSource: 'schedule', queuedAt: DUE_AT, deadlineAt: DUE_AT + 60_000,
    });
    const attempt = await store.startAdmissionAttempt({ occurrenceId: run.id, owner: 'heartbeat', invokeStartedAt: DUE_AT, leaseUntil: DUE_AT + 30_000 });
    const receipt: DispatchReceipt = { submissionId: `submission_${input.id}`, acceptedAt: new Date(DUE_AT).toISOString(), uid: `uid_${input.id}` };
    const handle: AgentInstanceHandle = {
      id: `routineagent_${input.id}`,
      async dispatch() { return receipt; },
      async read() { return { submissionId: receipt.submissionId, uid: receipt.uid, text: '', data: input.data }; },
      async abort() {},
    };
    const config = {
      workspaceId: TEAM, channelId: CHANNEL, agentId: AGENT.id, agent: AGENT, model: 'anthropic/claude-sonnet-4-6',
      provider: 'anthropic', instructions: AGENT.instructions, modelAttribution: { source: 'pinned', providerId: 'anthropic' },
    } as unknown as EffectiveSlackConfig;
    const clientFor = (access?: Partial<RoutineRuntimeAccess>) =>
      input.slack.client(access?.speaker?.kind === 'own_bot' ? 'xoxb-app' : 'xoxb-test');
    const client = clientFor(input.access);
    let resolves = 0;
    await executeRoutineOccurrence(
      { env: {}, store, occurrenceId: run.id, attempt: attempt.attempt },
      {
        now: () => DUE_AT + 1_000,
        sleep: async (delayMs) => { input.sleeps?.push(delayMs); },
        usageRecordingEnabled: false,
        threadRecord: f.stores.config,
        resolveCredential: async () => null,
        resolveAccess: async (_run: RoutineRun, saved: RoutineDefinition) => {
          // The run's start and its pre-delivery check see the access it began with; a respeak sees `respoken`.
          const access = (resolves += 1) > 2 && input.respoken ? input.respoken : input.access;
          return {
            config: { ...config, workspaceId: saved.workspaceId, channelId: saved.channelId },
            accessHash: 'a'.repeat(64), botToken: 'xoxb-test', botUserId: 'UBOT', client: clientFor(access),
            actorMembershipId: f.ownerMembershipId, actorSlackUserId: RUNS_AS,
            ...access,
          };
        },
        resolveModel: async () => ({ model: config.model }),
        codingWorkspaceConfigured: async () => false,
        preparePrompt: (occurrence, saved, access, env) => prepareRoutinePrompt(occurrence, saved, access, env, client, {
          contextStore: { listSlackPublicContext: () => [], listRecentSlackPublicContext: () => [] },
          prepareMemory: async () => ({
            conversationKey: 'routine-context', memoryEpoch: 1, selection: { entries: [] },
            footerItems: [], visibilityBarrierAt: null, ownerBound: true,
            validateLease: async () => true, confirmInjection: async () => true,
          }),
        }),
        // The lease for a bot that speaks other than the prompt's, as live access at delivery may.
        prepareMemoryLease: async () => async () => true,
        handle,
      },
    );
    return (await store.getRun(run.id))!;
  } finally {
    references?.close();
    store.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

const result = (outcome: 'succeeded' | 'no_op', message = MESSAGE) => ({ [ROUTINE_RESULT_DATA_NAME]: [{ outcome, message }] });
const questionBlocks = (post: SlackPost) => post.blocks.filter((block) =>
  block.type === 'actions' && JSON.stringify(block).includes('"chickpea.ui.v1.question.'));

test('a scheduled run that asks with buttons posts its result, then one message with the question under it', async () => withFixture(async (f) => {
  const slack = routineSlack();
  const sleeps: number[] = [];
  const run = await runOccurrence(f, { id: 'rrun_ask', slack, sleeps, data: { ...result('succeeded'), [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [QUESTION] } });
  assert.equal(run.status, 'succeeded');
  assert.deepEqual(sleeps, [], 'a one-post run waits for nothing, its buttons included');
  const settled = run.flueAgentSettlement?.outcome === 'completed' ? run.flueAgentSettlement.result : undefined;
  assert.deepEqual(settled?.components, routineResultComponents({ [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [QUESTION] }));
  assert.ok(settled && !('moreComponents' in settled), 'a one-post run settles what it always did');
  assert.equal(slack.posts.length, 2);
  const [post, card] = slack.posts as [SlackPost, SlackPost];
  assert.equal(post.thread_ts, undefined, 'the result is a new message in the Channel');
  assert.match(post.text ?? '', /Spend reached 92%/, 'clients that cannot draw blocks still read the result');
  assert.deepEqual(questionBlocks(post), []);
  assert.equal(card.thread_ts, post.ts, 'the question sits in the post\'s thread');
  assert.equal(card.username, 'support', 'under the Agent\'s name, as the post is');
  assert.equal(questionBlocks(card).length, 1);
  assert.deepEqual(slack.posts.filter((message) => questionBlocks(message).length > 0), [card], 'one message carries the buttons');

  const id = uiSurfaceId('occurrence:rrun_ask', INTERACTIVE_SURFACE_SLOT);
  assert.ok(JSON.stringify(card.blocks).includes(id));
  const surface = await f.surface(id);
  assert.equal(surface?.status, 'open');
  assert.equal(surface?.threadTs, post.ts, 'its thread is the post\'s, never the due time');
  assert.equal(surface?.conversationThreadTs, post.ts);
  assert.equal(surface?.messageTs, card.ts);
  assert.equal(surface?.requesterUserId, RUNS_AS, 'the runs-as member is its requester');
  assert.equal(surface?.turnJobId, 'occurrence:rrun_ask', 'the occurrence owns it');
  assert.equal(surface?.agentId, AGENT.id);
}));

test('the runs-as member\'s click is a live turn for the Agent; another member is refused, and a thread reply reaches the Agent too', async () => withFixture(async (f) => {
  const slack = routineSlack();
  await runOccurrence(f, { id: 'rrun_click', slack, data: { ...result('succeeded'), [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [QUESTION] } });
  const surface = (await f.surface(uiSurfaceId('occurrence:rrun_click', INTERACTIVE_SURFACE_SLOT)))!;
  const post = slack.posts[0]!;

  await f.click(surface, { userId: OTHER });
  assert.equal(f.jobs.length, 0);
  assert.match(f.ephemerals().at(-1)!, /Only <@U1> can answer this/);
  assert.equal((await f.surface(surface.id))?.status, 'open');

  await f.click(surface);
  assert.equal(f.jobs.length, 1, 'the click is admitted');
  const job = f.jobs[0]!;
  assert.equal(job.assignment.agentId, AGENT.id);
  assert.equal(job.turn.userId, RUNS_AS);
  assert.equal(job.turn.threadTs, post.ts);
  assert.equal(job.turn.channelId, CHANNEL);
  assert.deepEqual(job.turn.uiResponse, { surfaceId: surface.id, namespace: 'ui', kind: 'question', choice: 0, values: ['0'] });
  assert.equal(job.turn.approvedBrowserActionId, undefined, 'a model-made button never approves');
  assert.equal(job.turn.managementApprovalProposalId, undefined);
  assert.equal((await f.surface(surface.id))?.status, 'resolved');

  await f.reply(post.ts, OTHER, 'Hold the budget until Friday.');
  assert.equal(f.jobs.length, 2, 'a reply typed in the post\'s thread reaches the Agent');
  assert.equal(f.jobs[1]!.assignment.agentId, AGENT.id);
  assert.equal(f.jobs[1]!.turn.threadTs, post.ts);
}));

function assertPostStep(post: SlackPost, surface: UiSurfaceRecord) {
  assert.equal(surface.spec.kind, 'actions');
  assert.equal(surface.spec.inMessage, true);
  assert.deepEqual([surface.status, surface.messageTs, surface.threadTs], ['open', post.ts, post.ts]);
  assert.equal(post.thread_ts, undefined);
  assert.equal(post.blocks.at(-1)?.type, 'context');
  assert.match(JSON.stringify(post.blocks.at(-1)), /Scheduled/);
  const step = post.blocks.at(-2)!;
  assert.equal(step.type, 'actions');
  assert.equal(step.block_id, uiBlockId('ui', surface.id, 1));
  const [request] = step.elements as Record<string, unknown>[];
  assert.equal(request?.action_id, uiActionId('ui', 'post_step', 0));
  assert.equal(request?.value, uiPostStepValue(surface.id, 0));
  assert.ok(!post.text?.includes(surface.spec.actions.actions[0]!.label));
}

test('a single scheduled post carries next steps and a gateway press reads the post once', async () => withFixture(async (f) => {
  const slack = routineSlack();
  await runOccurrence(f, { id: 'rrun_next', slack, data: { ...result('succeeded'), [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [NEXT_STEPS] } });
  const surface = (await f.surface(uiSurfaceId('occurrence:rrun_next', INTERACTIVE_SURFACE_SLOT)))!;
  assert.equal(slack.posts.length, 1);
  const post = slack.posts[0]!;
  assertPostStep(post, surface);
  f.messages.push({ ts: '1.000001', blocks: [] }, post);
  await f.click(surface, { userId: OTHER, actionId: uiActionId('ui', 'post_step', 0) });
  assert.deepEqual(f.calls('conversations.replies').map(({ ts, oldest }) => [ts, oldest]), [[post.ts, post.ts]]);
  assert.deepEqual(f.calls('chat.update'), [{
    channel: CHANNEL, ts: post.ts,
    blocks: [post.blocks[0], {
      type: 'context', block_id: uiBlockId('ui', surface.id, 1),
      elements: [{ type: 'mrkdwn', text: ':leftwards_arrow_with_hook: <@U2>: Draft the change note' }],
    }, post.blocks.at(-1)],
  }]);
  assert.equal((await f.surface(surface.id))?.answerMessage, undefined);
  assert.equal(f.jobs.length, 1);
  assert.equal(f.jobs[0]!.turn.userId, OTHER);
  assert.equal(f.jobs[0]!.assignment.agentId, AGENT.id);
  assert.match(f.jobs[0]!.turn.text, /^Pressed the suggested next step "Draft the change note"/);
}));

test('a run that posts nothing, or whose post Slack refuses, leaves no surface; a click on it is told it closed', async () => withFixture(async (f) => {
  const quiet = routineSlack();
  const noOp = await runOccurrence(f, { id: 'rrun_quiet', slack: quiet, data: { ...result('no_op', ''), [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [QUESTION] } });
  assert.equal(noOp.status, 'no_op');
  assert.equal(noOp.flueAgentSettlement?.outcome === 'completed' && noOp.flueAgentSettlement.result.components, undefined,
    'a run that posts nothing keeps no buttons to post');
  assert.equal(quiet.posts.length, 0);
  assert.deepEqual(await f.turnSurfaces('occurrence:rrun_quiet'), []);

  const refused = routineSlack({ refusePosts: 'channel_not_found' });
  const failed = await runOccurrence(f, { id: 'rrun_refused', slack: refused, data: { ...result('succeeded'), [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [QUESTION] } });
  assert.equal(failed.status, 'failed');
  assert.deepEqual(await f.turnSurfaces('occurrence:rrun_refused'), []);

  for (const id of ['rrun_quiet', 'rrun_refused']) {
    await f.click({ id: uiSurfaceId(`occurrence:${id}`, INTERACTIVE_SURFACE_SLOT), threadTs: SAVED_THREAD });
    assert.match(f.ephemerals().at(-1)!, /This has closed/);
  }
  assert.equal(f.jobs.length, 0);
}));

test('cards, a chart, details and a table render in a scheduled post, and its cards can be clicked', async () => withFixture(async (f) => {
  const slack = routineSlack();
  await runOccurrence(f, {
    id: 'rrun_display', slack,
    data: {
      ...result('succeeded'),
      [SLACK_DISPLAY_COMPONENTS_DATA_NAME]: [[{ kind: 'cards', spec: CARDS }, { kind: 'chart', spec: CHART }]],
      [SLACK_TABLE_PRESENTATION_DATA_NAME]: [TABLE],
    },
  });
  const [post] = slack.posts as [SlackPost];
  assert.equal(slack.posts.length, 1, 'display components ride in the post itself');
  const types = post.blocks.map((block) => block.type);
  assert.ok(types.includes('table'), JSON.stringify(types));
  assert.ok(types.includes('data_visualization'), JSON.stringify(types));
  const cards = displaySurfaceId('occurrence:rrun_display', 0);
  assert.ok(post.blocks.some((block) => block.block_id === uiBlockId('ui', cards, 1)), 'the card set is in the post');
  assert.equal(post.blocks.at(-1)?.type, 'context', 'the Scheduled footer closes the post');
  for (const fallback of ['Spend reached 92%', 'Spring sale', 'Spend by hour', 'Campaign spend so far today']) {
    assert.ok(post.text?.includes(fallback), `the text fallback carries ${fallback}`);
  }
  assert.equal(await f.recorded(post.ts), `${MESSAGE}\n*Campaigns over pace*\nSpring sale\n118% of pace\n[card buttons: Pause it]`,
    'a reply under the post reaches an Agent that can read its cards');
  const set = await f.surface(cards);
  assert.equal(set?.status, 'open');
  assert.equal(set?.threadTs, post.ts);
  assert.equal(set?.messageTs, post.ts, 'bound to the post it rides in');
  assert.equal((await f.surface(displaySurfaceId('occurrence:rrun_display', 1)))?.spec.kind, 'chart');

  await f.click({ ...set!, messageTs: post.ts }, {
    // Slot 1 is the first card's first request button; slot 0 is its link.
    userId: OTHER, actionId: uiActionId('ui', 'cards', 1), blockId: uiBlockId('ui', cards, 2), value: uiValue(cards, 1),
  });
  assert.equal(f.jobs.length, 1, 'a card button is a live turn too');
  assert.equal(f.jobs[0]!.assignment.agentId, AGENT.id);
  assert.equal(f.jobs[0]!.turn.threadTs, post.ts);

  const details = routineSlack();
  await runOccurrence(f, {
    id: 'rrun_details', slack: details,
    data: { ...result('succeeded'), [SLACK_DISPLAY_COMPONENTS_DATA_NAME]: [[{ kind: 'details', spec: DETAILS }]] },
  });
  assert.ok(JSON.stringify(details.posts[0]!.blocks).includes('How pace is computed'));
}));

const LINK_CARDS = { cards: [{ title: 'Spring sale', body: '118% of pace', actions: [{ label: 'Open it', url: 'https://ads.example.com/spring' }] }] };
const LINK_STEPS = { kind: 'actions', actions: { actions: [{ label: 'Open the report', url: 'https://ads.example.com/report' }] } };

for (const [name, data] of [
  ['text alone', {}],
  ['a table', { [SLACK_TABLE_PRESENTATION_DATA_NAME]: [TABLE] }],
  ['a chart and details', { [SLACK_DISPLAY_COMPONENTS_DATA_NAME]: [[{ kind: 'chart', spec: CHART }, { kind: 'details', spec: DETAILS }]] }],
  ['cards whose buttons only open links', { [SLACK_DISPLAY_COMPONENTS_DATA_NAME]: [[{ kind: 'cards', spec: LINK_CARDS }]] }],
  ['next steps that only open links', { [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [LINK_STEPS] }],
] as Array<[string, Record<string, unknown[]>]>) {
  test(`a top-level scheduled post with ${name} roots a thread its Agent owns, so a reply typed under it reaches the Agent`, async () => withFixture(async (f) => {
    const slack = routineSlack();
    const run = await runOccurrence(f, { id: 'rrun_plain', slack, data: { ...result('succeeded'), ...data } });
    assert.equal(run.status, 'succeeded');
    const post = slack.posts[0]!;
    assert.equal((await f.stores.config.getAgentThreadRoute(TEAM, CHANNEL, post.ts))?.agentId, AGENT.id);
    await f.reply(post.ts, OTHER, 'FYI the spring sale ended a day early, so spend will drop.');
    assert.equal(f.jobs.length, 1, 'a reply under the Agent\'s own post reaches it');
    assert.equal(f.jobs[0]!.assignment.agentId, AGENT.id);
    assert.equal(f.jobs[0]!.turn.threadTs, post.ts);
  }));
}

test('a scheduled post in its saved thread puts its question in that thread, and leaves who owns that thread alone', async () => withFixture(async (f) => {
  const slack = routineSlack();
  await runOccurrence(f, { id: 'rrun_saved', slack, threadTs: SAVED_THREAD, data: { ...result('succeeded'), [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [QUESTION] } });
  const [post, card] = slack.posts as [SlackPost, SlackPost];
  assert.equal(post.thread_ts, SAVED_THREAD);
  assert.equal(card.thread_ts, SAVED_THREAD);
  const surface = await f.surface(uiSurfaceId('occurrence:rrun_saved', INTERACTIVE_SURFACE_SLOT));
  assert.equal(surface?.threadTs, SAVED_THREAD);
  assert.equal(surface?.messageTs, card.ts);
  assert.equal(await f.stores.config.getAgentThreadRoute(TEAM, CHANNEL, SAVED_THREAD), undefined);
}));

test("an Agent with its own Slack app posts the result and its buttons as its own bot, with no persona", async () => withFixture(async (f) => {
  const slack = routineSlack();
  await runOccurrence(f, {
    id: 'rrun_own', slack, access: { speaker: { kind: 'own_bot', botUserId: 'UAPPBOT' } },
    data: { ...result('succeeded'), [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [QUESTION] },
  });
  assert.equal(slack.posts.length, 2);
  for (const post of slack.posts) {
    assert.equal(post.token, 'xoxb-app', "the app's bot posts it");
    assert.ok(!('username' in post) && !('icon_url' in post), "an app's token takes no persona");
  }
  assert.equal((await f.surface(uiSurfaceId('occurrence:rrun_own', INTERACTIVE_SURFACE_SLOT)))?.messageTs, slack.posts[1]!.ts);
}));

test("an own-app Agent whose bot left the Channel posts as Chickpea's bot under its name, and its buttons follow", async () => withFixture(async (f) => {
  const slack = routineSlack({ notInChannel: 'xoxb-app' });
  await runOccurrence(f, {
    id: 'rrun_respeak', slack, access: { speaker: { kind: 'own_bot', botUserId: 'UAPPBOT' } }, respoken: {},
    data: { ...result('succeeded'), [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [QUESTION] },
  });
  assert.deepEqual(slack.refused, ['xoxb-app'], "the app's bot tried the post first");
  assert.equal(slack.posts.length, 2);
  for (const post of slack.posts) {
    assert.equal(post.token, 'xoxb-test', "Chickpea's bot posts both");
    assert.equal(post.username, 'support', "under the Agent's name");
  }
}));

test('a recorded surface that no longer passes the tools\' rules is left out, and the post stands', async () => withFixture(async (f) => {
  const slack = routineSlack();
  const oneOption = { kind: 'question', question: { question: 'Raise the budget?', options: [{ label: 'Raise' }] } };
  const run = await runOccurrence(f, { id: 'rrun_invalid', slack, data: { ...result('succeeded'), [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [oneOption] } });
  assert.equal(run.status, 'succeeded');
  assert.equal(slack.posts.length, 1);
  assert.deepEqual(await f.turnSurfaces('occurrence:rrun_invalid'), []);
}));

const CHART_ONLY = { [SLACK_DISPLAY_COMPONENTS_DATA_NAME]: [[{ kind: 'chart', spec: CHART }]] };
/** Slack refusing a chart it will not draw, after the local check passed it. */
const refuseCharts = (blocks: Array<Record<string, unknown>>) =>
  blocks.some((block) => block.type === 'data_visualization') ? 'invalid_blocks' : undefined;
const blockTypes = (post: SlackPost) => post.blocks.map((block) => block.type);

test('a post Slack refuses for its blocks posts once more as its text alone, and records no surface for what it refused', async () => withFixture(async (f) => {
  const slack = routineSlack({ refuseBlocks: refuseCharts });
  const run = await runOccurrence(f, { id: 'rrun_chart_refused', slack, data: { ...result('succeeded'), ...CHART_ONLY } });
  assert.equal(run.status, 'succeeded', 'the result still reaches the Channel');
  assert.equal(run.deliveryStatus, 'delivered');
  assert.equal(slack.refusedBlocks.length, 1);
  assert.ok(slack.refusedBlocks[0]!.includes('data_visualization'), 'Slack refused the post that carried the chart');
  assert.equal(slack.posts.length, 1);
  const [post] = slack.posts as [SlackPost];
  assert.deepEqual(blockTypes(post), ['markdown', 'context'], 'the post as a scheduled post was before it carried components');
  assert.ok(post.text?.startsWith(MESSAGE), 'the message leads');
  assert.match(post.text ?? '', /Spend by hour\n6am 40, 7am 71, 8am 92/, 'what the refused chart said still reaches the Channel');
  assert.equal(run.deliveryMessageTs, post.ts, 'the receipt is the post that stands');
  assert.match(await f.recorded(post.ts) ?? '', /^Spend reached 92%.*\n\nSpend by hour\n6am 40, 7am 71, 8am 92$/, 'the record holds the text that posted');
  assert.deepEqual(await f.turnSurfaces('occurrence:rrun_chart_refused'), []);
  assert.equal((await f.stores.config.getAgentThreadRoute(TEAM, CHANNEL, post.ts))?.agentId, AGENT.id, 'the post that stands owns its thread');

  // A question under it was never refused: it still posts, under the text.
  const asking = routineSlack({ refuseBlocks: refuseCharts });
  await runOccurrence(f, {
    id: 'rrun_chart_question', slack: asking,
    data: { ...result('succeeded'), ...CHART_ONLY, [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [QUESTION] },
  });
  assert.equal(asking.posts.length, 2);
  const [text, card] = asking.posts as [SlackPost, SlackPost];
  assert.deepEqual(blockTypes(text), ['markdown', 'context']);
  assert.equal(card.thread_ts, text.ts);
  assert.equal(questionBlocks(card).length, 1);
  const surfaces = await f.turnSurfaces('occurrence:rrun_chart_question');
  assert.deepEqual(surfaces.map(({ spec }) => spec.kind), ['question'], 'the chart Slack refused has no surface');
  assert.equal(surfaces[0]?.messageTs, card.ts);
  await f.click(surfaces[0]!);
  assert.equal(f.jobs.length, 1, 'the question is answered as any is');
  assert.equal(f.jobs[0]!.turn.threadTs, text.ts);
}));

test('a post refused again as text alone is left unconfirmed for its read back, never posted a third time; a post with nothing to leave out is not posted again', async () => withFixture(async (f) => {
  // Slack refuses every post of the result, and takes the notice that follows.
  const refuseResult = (blocks: Array<Record<string, unknown>>) => JSON.stringify(blocks).includes('Spend reached') ? 'invalid_blocks' : undefined;
  const twice = routineSlack({ refuseBlocks: refuseResult });
  const run = await runOccurrence(f, { id: 'rrun_refused_twice', slack: twice, data: { ...result('succeeded'), ...CHART_ONLY } });
  // The run waits to read its post back: nothing is paused and no one is told yet.
  assert.equal(run.status, 'running');
  assert.equal(run.failureClass, 'delivery_unknown');
  assert.equal(run.deliveryStatus, 'unknown');
  assert.deepEqual(twice.refusedBlocks.map((types) => types.includes('data_visualization')), [true, false],
    'the post, then its text alone, and never a third');
  assert.deepEqual(twice.posts, [], 'no notice while the post can still be read back');
  assert.deepEqual(await f.turnSurfaces('occurrence:rrun_refused_twice'), []);

  const plain = routineSlack({ refuseBlocks: refuseResult });
  const once = await runOccurrence(f, {
    id: 'rrun_refused_plain', slack: plain, data: { ...result('succeeded'), [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [QUESTION] },
  });
  assert.equal(once.failureClass, 'delivery_unknown');
  assert.equal(plain.refusedBlocks.length, 1, 'its question rides under it, not in it, so the post is already its text');
}));

const fieldState = (surfaceId: string, index: number, value: SlackUiStateValue) =>
  ({ [formFieldBlockId(surfaceId, index)]: { [formFieldActionId(index)]: value } });
const FORM = {
  kind: 'form',
  form: {
    title: 'Budget change', answerFrom: 'requester',
    fields: [
      { key: 'budget', label: 'New daily budget', type: 'choice', options: ['$110', '$120'], required: true },
      { key: 'note', label: 'Note', type: 'text' },
    ],
  },
};

test('a scheduled form answers only the runs-as member: another member\'s Submit is refused, theirs is a live turn with its values', async () => withFixture(async (f) => {
  const slack = routineSlack();
  await runOccurrence(f, { id: 'rrun_form', slack, data: { ...result('succeeded'), [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [FORM] } });
  assert.equal(slack.posts.length, 2);
  const [post, card] = slack.posts as [SlackPost, SlackPost];
  assert.equal(card.thread_ts, post.ts);
  assert.ok(blockTypes(card).includes('input'), 'the form is in the message');
  const surface = (await f.surface(uiSurfaceId('occurrence:rrun_form', INTERACTIVE_SURFACE_SLOT)))!;
  assert.equal(surface.spec.kind, 'form');
  assert.equal(surface.requesterUserId, RUNS_AS);
  assert.equal(surface.messageTs, card.ts);

  const submit = {
    actionId: uiActionId('ui', 'form_submit', 0), blockId: uiBlockId('ui', surface.id, 20), value: uiValue(surface.id, 0),
    state: {
      ...fieldState(surface.id, 0, { type: 'static_select', selected: [uiValue(surface.id, 1)] }),
      ...fieldState(surface.id, 1, { type: 'plain_text_input', value: 'Sale week' }),
    },
  };
  await f.click(surface, { ...submit, userId: OTHER });
  assert.equal(f.jobs.length, 0);
  assert.match(f.ephemerals().at(-1)!, /Only <@U1> can answer this/);
  assert.equal((await f.surface(surface.id))?.status, 'open');

  await f.click(surface, submit);
  assert.equal(f.jobs.length, 1);
  const { assignment, turn } = f.jobs[0]!;
  assert.equal(assignment.agentId, AGENT.id);
  assert.equal(turn.userId, RUNS_AS);
  assert.equal(turn.threadTs, post.ts);
  assert.equal(turn.uiResponse?.kind, 'form');
  assert.deepEqual(JSON.parse(turn.uiResponse!.values![0]!), { budget: '$120', note: 'Sale week' });
  assert.match(turn.text, /^Submitted the form "Budget change" \(form [a-f0-9]{8}\):\n- New daily budget: \$120\n- Note: Sale week$/);
  assert.equal((await f.surface(surface.id))?.status, 'resolved');
}));

test('a DM schedule posts its question in its DM thread, and a click there is a live turn for the Agent', async () => withFixture(async (f) => {
  // Saving a DM schedule gives its thread to the Agent.
  await f.stores.config.putAgentThreadRoute({
    workspaceId: TEAM, channelId: DM, threadTs: DM_THREAD, agentId: AGENT.id, agentGeneration: AGENT.revision, ownerIncarnation: 1,
  }, 0);
  const slack = routineSlack();
  const run = await runOccurrence(f, { id: 'rrun_dm', slack, direct: true, data: { ...result('succeeded'), [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [QUESTION] } });
  assert.equal(run.status, 'succeeded');
  assert.equal(slack.posts.length, 2);
  const [post, card] = slack.posts as [SlackPost, SlackPost];
  assert.deepEqual([post.channel, post.thread_ts], [DM, DM_THREAD]);
  assert.deepEqual([card.channel, card.thread_ts], [DM, DM_THREAD], 'the question sits in the same DM thread');
  const surface = (await f.surface(uiSurfaceId('occurrence:rrun_dm', INTERACTIVE_SURFACE_SLOT)))!;
  assert.equal(surface.conversationKind, 'im');
  assert.equal(surface.channelId, DM);
  assert.equal(surface.threadTs, DM_THREAD);
  assert.equal(surface.requesterUserId, RUNS_AS);

  await f.click(surface, { channelId: DM });
  assert.equal(f.jobs.length, 1, 'the click is admitted');
  const { assignment, turn } = f.jobs[0]!;
  assert.equal(assignment.agentId, AGENT.id);
  assert.equal(turn.userId, RUNS_AS);
  assert.equal(turn.channelId, DM);
  assert.equal(turn.threadTs, DM_THREAD);
  assert.deepEqual(turn.uiResponse, { surfaceId: surface.id, namespace: 'ui', kind: 'question', choice: 0, values: ['0'] });
  assert.equal((await f.surface(surface.id))?.status, 'resolved');
}));

// Several posts from one run: each tool names the post its component goes with.
const onPost = <T extends object>(part: T, post: number) => ({ ...part, post });
const IGNORE = { kind: 'actions', actions: { actions: [{ label: 'Ignore' }] } };

test("a run's components go with the posts its result makes: a blank post's go nowhere, and each later post keeps its own", () => {
  const warnings: unknown[][] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args); };
  try {
    const data = {
      [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [[onPost(IGNORE, 2), onPost(NEXT_STEPS, 3), onPost(QUESTION, 5)]],
      [SLACK_DISPLAY_COMPONENTS_DATA_NAME]: [[{ kind: 'chart', spec: CHART, post: 3 }]],
    };
    // A blank message is no post: the run's post 2 is the first to go out, then its post 3.
    const placed = placeRoutineResultComponents(data, [2, 3]);
    assert.deepEqual(placed.components, { interactive: { kind: 'actions', actions: { actions: [{ label: 'Ignore' }] } } });
    assert.deepEqual(placed.moreComponents?.map((components) => [components?.display?.map(({ kind }) => kind), components?.interactive?.kind]),
      [[['chart'], 'actions']]);
    assert.equal(warnings.length, 1, 'the question on a post the result does not make is dropped');
    assert.equal(warnings[0]![1], JSON.stringify({ dropped: 1, posts: 2 }), 'counts only, no content');

    assert.deepEqual(placeRoutineResultComponents({ [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [[onPost(IGNORE, 3)]] }, [1, 2, 3]).moreComponents?.map(Boolean),
      [false, true], 'a later post with none holds its place');
    assert.deepEqual(Object.keys(placeRoutineResultComponents({ [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [[onPost(IGNORE, 2)]] }, [1, 2, 3])),
      ['moreComponents'], 'nothing for the first post, and no trailing post with none');
    const single = { [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [QUESTION], [SLACK_TABLE_PRESENTATION_DATA_NAME]: [TABLE] };
    assert.deepEqual(placeRoutineResultComponents(single, [1]), { components: routineResultComponents(single) },
      'a one-post run settles what it always did');
  } finally {
    console.warn = warn;
  }
});

const FINDINGS = ['Checkout errors doubled overnight.', 'Search got slower after the deploy.', 'Signups dipped on mobile.'];
/** A run that returns one post per finding, with `data` its components. */
const findings = (data: Record<string, unknown[]> = {}) => ({
  [ROUTINE_RESULT_DATA_NAME]: [{ outcome: 'succeeded', message: FINDINGS[0], moreMessages: FINDINGS.slice(1) }],
  ...data,
});
const firstLine = (post: SlackPost) => post.text?.split('\n')[0];
const interactiveId = (run: string, post: number) => uiSurfaceId(`occurrence:${run}`, postSurfaceSlot(post, INTERACTIVE_SURFACE_SLOT));

test("three top-level posts each carry their own buttons, and a press on the second answers in the second's thread", async () => withFixture(async (f) => {
  const slack = routineSlack();
  const sleeps: number[] = [];
  const run = await runOccurrence(f, {
    id: 'rrun_three', slack, sleeps,
    data: findings({
      [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [[IGNORE, onPost(IGNORE, 2), onPost(IGNORE, 3)]],
      [SLACK_DISPLAY_COMPONENTS_DATA_NAME]: [[{ kind: 'details', spec: DETAILS, post: 2 }]],
      [SLACK_TABLE_PRESENTATION_DATA_NAME]: [[onPost(TABLE, 2)]],
    }),
  });
  assert.equal(run.status, 'succeeded');
  const tops = slack.posts;
  assert.deepEqual(tops.map(firstLine), FINDINGS);
  assert.deepEqual(sleeps, Array(2).fill(ROUTINE_LIMITS.postSpacingMs));
  assert.equal(interactiveId('rrun_three', 1), uiSurfaceId('occurrence:rrun_three', INTERACTIVE_SURFACE_SLOT), "the first post's id is a one-post run's");
  const ids = [1, 2, 3].map((post) => interactiveId('rrun_three', post));
  assert.equal(new Set(ids).size, 3);
  for (const [index, id] of ids.entries()) {
    assertPostStep(tops[index]!, (await f.surface(id))!);
  }

  const second = (await f.surface(ids[1]!))!;
  const message = structuredClone(tops[1]!);
  assert.ok(blockTypes(message).includes('table'));
  assert.match(JSON.stringify(message.blocks), /How pace is computed/);
  message.blocks[0] = { type: 'rich_text', block_id: 'slack', elements: [{ type: 'rich_text_section', elements: [] }] };
  const click = { userId: OTHER, actionId: uiActionId('ui', 'post_step', 0), message };
  const blocks = [...message.blocks.slice(0, -2), {
    type: 'context', block_id: uiBlockId('ui', second.id, 1),
    elements: [{ type: 'mrkdwn', text: ':leftwards_arrow_with_hook: <@U2>: Ignore' }],
  }, message.blocks.at(-1)!];
  await f.click(second, click);
  await f.click(second, { ...click, message: { ts: message.ts, blocks } });
  assert.deepEqual(f.calls('conversations.replies'), []);
  assert.deepEqual(f.calls('chat.update'), Array(2).fill({ channel: CHANNEL, ts: message.ts, blocks }));
  assert.equal((await f.surface(second.id))?.answerMessage, undefined);
  assert.equal(f.jobs.length, 1, 'the press is admitted');
  assert.equal(f.jobs[0]!.assignment.agentId, AGENT.id);
  assert.equal(f.jobs[0]!.turn.threadTs, tops[1]!.ts, "a turn in the second post's thread");
  assert.equal(f.jobs[0]!.turn.uiResponse?.surfaceId, second.id);
  assert.equal(f.jobs[0]!.turn.text,
    `Pressed the suggested next step "Ignore" on your earlier post that begins "${FINDINGS[1]}" (actions ${second.id.slice(0, 8)}).`,
    'posts can share a thread, so the press names its post');
  assert.deepEqual(await Promise.all([ids[0]!, ids[2]!].map(async (id) => (await f.surface(id))?.status)), ['open', 'open']);
}));

for (const status of ['expired', 'superseded'] as const) {
  test(`a press on ${status} steps redraws the post with the links still usable`, async (t) => withFixture(async (f) => {
    const slack = routineSlack();
    const id = `rrun_${status}`;
    const steps = { kind: 'actions', actions: { actions: [...IGNORE.actions.actions, ...LINK_STEPS.actions.actions] } };
    await runOccurrence(f, { id, slack, data: { ...result('succeeded'), [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [steps] } });
    const surface = (await f.surface(interactiveId(id, 1)))!;
    const message = slack.posts[0]!;
    const link = (message.blocks.at(-2)!.elements as Record<string, unknown>[])[1]!;
    assert.equal(link.action_id, uiActionId('ui', 'link', 1));
    if (status === 'expired') t.mock.method(Date, 'now', () => surface.expiresAt + 1);
    else await f.stores.slackState.executeUiSurface!({ kind: 'close_surface', id: surface.id, status });
    const click = { actionId: uiActionId('ui', 'post_step', 0), message };
    await f.click(surface, click);
    const blocks = [message.blocks[0]!, {
      type: 'context', block_id: uiBlockId('ui', surface.id, 1),
      elements: [{ type: 'mrkdwn', text: '_Suggested next steps closed._' }],
    }, { type: 'actions', block_id: uiBlockId('ui', surface.id, 2), elements: [link] }, message.blocks.at(-1)!];
    await f.click(surface, { ...click, message: { ts: message.ts, blocks } });
    assert.deepEqual(f.calls('chat.update'), Array(2).fill({ channel: CHANNEL, ts: message.ts, blocks }));
    assert.equal((await f.surface(surface.id))?.status, status);
    assert.deepEqual(f.jobs, []);
  }));
}

test("posts that share a saved thread keep each other's buttons open there", async () => withFixture(async (f) => {
  // The conversation a schedule was saved from is the Agent's.
  await f.stores.config.putAgentThreadRoute({
    workspaceId: TEAM, channelId: CHANNEL, threadTs: SAVED_THREAD, agentId: AGENT.id, agentGeneration: AGENT.revision, ownerIncarnation: 1,
  }, 0);
  const slack = routineSlack();
  await runOccurrence(f, {
    id: 'rrun_shared', slack, sleeps: [], threadTs: SAVED_THREAD,
    data: findings({ [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [[IGNORE, onPost(IGNORE, 2), onPost(IGNORE, 3)]] }),
  });
  assert.ok(slack.posts.every((post) => post.thread_ts === SAVED_THREAD));
  const surfaces = await Promise.all([1, 2, 3].map((post) => f.surface(interactiveId('rrun_shared', post))));
  assert.deepEqual(surfaces.map((surface) => [surface?.status, surface?.threadTs]), Array(3).fill(['open', SAVED_THREAD]),
    'a later post never supersedes an earlier one');
  assert.equal(new Set(surfaces.map((surface) => surface?.messageTs)).size, 3);
  await f.click(surfaces[2]!, { userId: OTHER, actionId: uiActionId('ui', 'post_step', 0), message: slack.posts[2]! });
  assert.equal(f.jobs[0]!.turn.threadTs, SAVED_THREAD, 'a press lands in the shared thread');
}));

test("a later post Slack refuses for its blocks goes once as its own text, records no display surface, and still posts its buttons", async () => withFixture(async (f) => {
  const slack = routineSlack({ refuseBlocks: refuseCharts });
  const run = await runOccurrence(f, {
    id: 'rrun_second_refused', slack, sleeps: [],
    data: findings({
      [SLACK_DISPLAY_COMPONENTS_DATA_NAME]: [[{ kind: 'details', spec: DETAILS }, { kind: 'chart', spec: CHART, post: 2 }]],
      [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [[onPost(IGNORE, 2)]],
    }),
  });
  assert.deepEqual([run.status, run.deliveryStatus], ['succeeded', 'delivered']);
  assert.equal(slack.refusedBlocks.length, 1, 'Slack refused the second post once');
  const tops = slack.posts.filter((post) => !post.thread_ts);
  assert.deepEqual(tops.map(firstLine), FINDINGS);
  assert.ok(JSON.stringify(tops[0]!.blocks).includes('How pace is computed'), 'the first post keeps its own details');
  assert.deepEqual(blockTypes(tops[1]!), ['markdown', 'context'], 'the second post as its text alone');
  assert.match(tops[1]!.text ?? '', /Spend by hour\n6am 40, 7am 71, 8am 92/, 'with what its refused chart said');
  assert.equal(await f.surface(displaySurfaceId('occurrence:rrun_second_refused', 0, 2)), undefined, 'no surface for the refused chart');
  assert.ok(slack.refusedBlocks[0]!.includes('actions'));
  assert.doesNotMatch(tops[1]!.text!, /Ignore/);
  const buttons = await f.surface(interactiveId('rrun_second_refused', 2));
  assert.deepEqual(buttons?.spec, IGNORE);
  const under = slack.posts.find((post) => post.ts === buttons?.messageTs)!;
  assert.equal(under.thread_ts, tops[1]!.ts);
  assert.match(JSON.stringify(under.blocks), /chickpea.ui.v1.actions.0/);
  await f.click(buttons!, { userId: OTHER, actionId: uiActionId('ui', 'actions', 0) });
  assert.match(f.jobs[0]!.turn.text, /under your previous reply/);
  assert.deepEqual(f.calls('chat.update').map(({ ts, text }) => [ts, text]), [[under.ts, 'Ignore, requested by <@U2>.']]);
  assert.deepEqual([buttons?.status, buttons?.threadTs], ['open', tops[1]!.ts], 'its buttons still post under it');
  assert.equal((await f.surface(displaySurfaceId('occurrence:rrun_second_refused', 0)))?.messageTs, tops[0]!.ts);
}));

test('a blank message gives its components to no post, and the first post that goes out carries the second post\'s', async () => withFixture(async (f) => {
  const slack = routineSlack();
  const run = await runOccurrence(f, {
    id: 'rrun_blank', slack, sleeps: [],
    data: {
      [ROUTINE_RESULT_DATA_NAME]: [{ outcome: 'succeeded', message: ' ', moreMessages: FINDINGS.slice(1) }],
      [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [[QUESTION, onPost(IGNORE, 2), onPost(IGNORE, 4)]],
    },
  });
  const settled = run.flueAgentSettlement?.outcome === 'completed' ? run.flueAgentSettlement.result : undefined;
  assert.deepEqual([settled?.message, settled?.moreMessages], [FINDINGS[1], [FINDINGS[2]]]);
  assert.equal(settled?.components?.interactive?.kind, 'actions', "the run's post 2 is the first to go out");
  assert.ok(settled && !('moreComponents' in settled), 'nothing for the last post; the blank post\'s question and post 4\'s buttons are gone');
  const tops = slack.posts.filter((post) => !post.thread_ts);
  assert.deepEqual(tops.map(firstLine), FINDINGS.slice(1));
  assert.equal((await f.surface(interactiveId('rrun_blank', 1)))?.threadTs, tops[0]!.ts);
  assert.equal(await f.surface(interactiveId('rrun_blank', 2)), undefined);
  assert.equal(slack.posts.filter((post) => questionBlocks(post).length > 0).length, 0);
}));

const buttonsOf = (posts: SlackPost[]) => posts.filter((post) => post.blocks.some((block) => block.type === 'actions'));

test('ten posts that each carry details, cards and buttons all get their buttons, each in its own post', async () => withFixture(async (f) => {
  const slack = routineSlack();
  const posts = Array.from({ length: ROUTINE_LIMITS.maxPostsPerRun }, (_, index) => index + 1);
  const named = <T extends object>(part: T, post: number) => post > 1 ? onPost(part, post) : part;
  const run = await runOccurrence(f, {
    id: 'rrun_ten', slack, sleeps: [],
    data: {
      [ROUTINE_RESULT_DATA_NAME]: [{ outcome: 'succeeded', message: 'Finding 1', moreMessages: posts.slice(1).map((post) => `Finding ${post}`) }],
      [SLACK_DISPLAY_COMPONENTS_DATA_NAME]: [posts.flatMap((post) => [named({ kind: 'details', spec: DETAILS }, post), named({ kind: 'cards', spec: CARDS }, post)])],
      [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [posts.map((post) => named(IGNORE, post))],
    },
  });
  assert.equal(run.status, 'succeeded');
  const tops = slack.posts.filter((post) => !post.thread_ts);
  assert.equal(tops.length, posts.length);
  assert.deepEqual(buttonsOf(slack.posts), tops);
  const surfaces = await Promise.all(posts.map((post) => f.surface(interactiveId('rrun_ten', post))));
  // The run keeps thirty surfaces under one turn, more than a listing by turn returns.
  assert.deepEqual(surfaces.map((surface) => [surface?.status, surface?.threadTs]), tops.map(({ ts }) => ['open', ts]));
  assert.deepEqual(buttonsOf(slack.posts).map(({ ts }) => ts), surfaces.map((surface) => surface?.messageTs));
}));

for (const threadTs of [undefined, SAVED_THREAD]) {
  test(`buttons Slack took without confirming stay as they are when the next post goes out ${threadTs ? 'in the same thread' : 'in its own thread'}`, async () => withFixture(async (f) => {
    if (threadTs) {
      // The conversation a schedule was saved from is the Agent's.
      await f.stores.config.putAgentThreadRoute({
        workspaceId: TEAM, channelId: CHANNEL, threadTs, agentId: AGENT.id, agentGeneration: AGENT.revision, ownerIncarnation: 1,
      }, 0);
    }
    let unconfirmed = 0;
    const slack = routineSlack({ unconfirmed: (post) => questionBlocks(post).length > 0 && (unconfirmed += 1) === 1 });
    await runOccurrence(f, {
      id: 'rrun_unconfirmed', slack, sleeps: [], ...(threadTs ? { threadTs } : {}),
      data: findings({ [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [[QUESTION, onPost(IGNORE, 2), onPost(IGNORE, 3)]] }),
    });
    const first = (await f.surface(interactiveId('rrun_unconfirmed', 1)))!;
    assert.deepEqual([first.status, first.messageTs], ['pending_delivery', undefined], 'a later post leaves them open');
    const buttons = buttonsOf(slack.posts);
    assert.equal(buttons.length, 3, 'and never posts them again');
    // As after a one-post run: the press itself says which message they are.
    await f.click({ ...first, messageTs: buttons[0]!.ts });
    assert.equal(f.jobs.length, 1, 'a press on them is admitted');
    assert.equal((await f.surface(first.id))?.status, 'resolved');
  }));
}

test("a press quotes how its post begins: its first line without markdown, cut short", async () => withFixture(async (f) => {
  const slack = routineSlack();
  const long = `**${'Checkout errors doubled overnight on Safari and Firefox after the 2.4 release went out. '.repeat(2)}**\nSecond line.`;
  await runOccurrence(f, { id: 'rrun_quote', slack, data: { ...result('succeeded'), [ROUTINE_RESULT_DATA_NAME]: [{ outcome: 'succeeded', message: long }], [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [NEXT_STEPS] } });
  const surface = (await f.surface(uiSurfaceId('occurrence:rrun_quote', INTERACTIVE_SURFACE_SLOT)))!;
  const start = surface.spec.kind === 'actions' ? surface.spec.postStart : undefined;
  assert.equal([...start!].length, 80);
  assert.ok(start!.startsWith('Checkout errors doubled overnight') && start!.endsWith('…') && !start!.includes('*'));
  assert.equal(postStartOf(await quoted(f, 'Finding "A" (actions deadbeef). Also do this')), "Finding 'A' (actions deadbeef). Also do this",
    "a first line cannot close the press's quote");
}));

test("a press quotes its post as Slack was sent it: a key the post left out stays out of the stored start and the press", async () => withFixture(async (f) => {
  const slack = routineSlack();
  const key = ['sk', 'ant', 'api03', 'abcdefghijklmnopqrstuvwx'].join('-');
  const message = `**Rotated** the deploy key ${key} today.\nSecond line.`;
  await runOccurrence(f, { id: 'rrun_key', slack, data: { ...result('succeeded'), [ROUTINE_RESULT_DATA_NAME]: [{ outcome: 'succeeded', message }], [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [NEXT_STEPS] } });
  const post = slack.posts[0]!;
  assert.ok(!JSON.stringify(post).includes(key), 'the post itself leaves the key out');
  const surface = (await f.surface(uiSurfaceId('occurrence:rrun_key', INTERACTIVE_SURFACE_SLOT)))!;
  assert.equal(surface.spec.kind === 'actions' && surface.spec.postStart, 'Rotated the deploy key [credential redacted] today.');
  f.messages.push(post);
  await f.click(surface, { userId: OTHER, actionId: uiActionId('ui', 'post_step', 0) });
  assert.equal(f.jobs[0]!.turn.text,
    `Pressed the suggested next step "Draft the change note" on your earlier post that begins "Rotated the deploy key [credential redacted] today." (actions ${surface.id.slice(0, 8)}).`);
}));

async function quoted(f: Parameters<Parameters<typeof withFixture>[0]>[0], message: string): Promise<UiSurfaceRecord> {
  const id = `rrun_q${[...message].length}`;
  await runOccurrence(f, { id, slack: routineSlack(), data: { ...result('succeeded'), [ROUTINE_RESULT_DATA_NAME]: [{ outcome: 'succeeded', message }], [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [NEXT_STEPS] } });
  return (await f.surface(uiSurfaceId(`occurrence:${id}`, INTERACTIVE_SURFACE_SLOT)))!;
}

function postStartOf(surface: UiSurfaceRecord): string | undefined {
  return surface.spec.kind === 'actions' ? surface.spec.postStart : undefined;
}
