/**
 * A scheduled post carries what a live reply carries: cards, a chart,
 * details and a table in the post, and an ask_user, offer_actions or
 * request_form under it. Its surfaces are recorded once Slack has the post,
 * and a click on them is admitted exactly as a click under a live reply is.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AgentInstanceHandle, DispatchReceipt } from '@flue/runtime';
import { WebClient } from '@slack/web-api';

import { ROUTINE_RESULT_DATA_NAME } from '../src/agents/routine-execution.ts';
import { processGatewaySlackEnvelope, processGatewayUiAction } from '../src/channels/slack.ts';
import type { EffectiveSlackConfig } from '../src/config/effective-config.ts';
import { closeNodeStateStores, resolveStores, type AppStores } from '../src/config/state-backend.ts';
import type { CustomAgentConfig } from '../src/config/types.ts';
import { executeRoutineOccurrence } from '../src/routines/execution.ts';
import { prepareRoutinePrompt } from '../src/routines/prompt.ts';
import type { RoutineRuntimeAccess } from '../src/routines/runtime.ts';
import { SqliteRoutineStore } from '../src/routines/store.ts';
import type { RoutineDefinition, RoutineRun } from '../src/routines/types.ts';
import type { GatewayDeploymentClient } from '../src/slack/gateway/client.ts';
import type { GatewayUiActionDelivery } from '../src/slack/gateway/protocol.ts';
import { SLACK_TABLE_PRESENTATION_DATA_NAME } from '../src/slack/table-presentation.ts';
import type { TurnJob } from '../src/slack/turn-job-types.ts';
import { SLACK_DISPLAY_COMPONENTS_DATA_NAME } from '../src/slack/ui/display-tools.ts';
import { INTERACTIVE_SURFACE_SLOT, SLACK_SCHEDULED_SURFACE_DATA_NAME } from '../src/slack/ui/interactive-tools.ts';
import {
  displaySurfaceId,
  uiActionId,
  uiBlockId,
  uiSurfaceId,
  uiValue,
  type UiSurfaceRecord,
} from '../src/slack/ui/surface.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

const TEAM = 'T1';
const CHANNEL = 'C1';
const RUNS_AS = 'U1';
const OTHER = 'U2';
const DUE_AT = Date.UTC(2026, 11, 1, 8, 0);
const SAVED_THREAD = '1796000000.000100';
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
 * exists, an Agent app's token takes no persona, and a channel the bot is
 * not in refuses the post.
 */
function routineSlack(options: { refusePosts?: string; notInChannel?: string } = {}) {
  const posts: SlackPost[] = [];
  /** Posts Slack refused because the bot is not in the Channel, by token. */
  const refused: string[] = [];
  let next = 1;
  const known = new Set([SAVED_THREAD]);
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
      const ts = `1796000100.${String(next += 1).padStart(6, '0')}`;
      known.add(ts);
      posts.push({
        token, channel: params.get('channel')!, ts, ...(thread ? { thread_ts: thread } : {}),
        ...(params.has('text') ? { text: params.get('text')! } : {}),
        blocks: JSON.parse(params.get('blocks') ?? '[]'),
        ...(params.has('username') ? { username: params.get('username')! } : {}),
        ...(params.has('icon_url') ? { icon_url: params.get('icon_url')! } : {}),
      });
      return answer({ ok: true, channel: params.get('channel'), ts });
    }
    return answer({ ok: true, messages: [], members: [], channel: { id: CHANNEL } });
  };
  const client = (token = 'xoxb-test') => new WebClient(token, {
    slackApiUrl: 'https://slack.invalid/api/', retryConfig: { retries: 0 }, fetch: fetch as never,
  });
  return { posts, refused, client };
}

interface Fixture {
  stores: AppStores;
  jobs: TurnJob[];
  ownerMembershipId: string;
  ephemerals(): string[];
  click(surface: Pick<UiSurfaceRecord, 'id' | 'threadTs' | 'messageTs'>, patch?: Partial<GatewayUiActionDelivery>): Promise<void>;
  reply(threadTs: string, user: string, text: string): Promise<void>;
  surface(id: string): Promise<UiSurfaceRecord | undefined>;
  turnSurfaces(turnJobId: string): Promise<UiSurfaceRecord[]>;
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
    const calls: Array<{ operation: string; input: Record<string, unknown> }> = [];
    const gateway = {
      workspaceId: TEAM,
      async loadBinding() { return { workspaceId: TEAM, appId: 'A1', botUserId: 'UBOT', bindingId: 'binding1' }; },
      async call(operation: string, input: Record<string, unknown>) {
        calls.push({ operation, input });
        if (operation === 'users.info') {
          return { user: { id: input.user, team_id: TEAM, name: input.user, deleted: false, is_bot: false, is_app_user: false } };
        }
        if (operation === 'conversations.info') return { channel };
        if (operation === 'conversations.members') return { members: [RUNS_AS, OTHER, 'UBOT'] };
        if (operation === 'users.conversations') return { channels: [channel] };
        if (operation === 'conversations.replies' || operation === 'conversations.history') return { ok: true, messages: [] };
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
      ephemerals: () => calls.filter(({ operation }) => operation === 'chat.postEphemeral').map(({ input }) => String(input.text)),
      async click(surface, patch = {}) {
        clicks += 1;
        await asGateway(() => processGatewayUiAction({
          protocolVersion: 1, kind: 'interaction.ui_action', deliveryId: `ui:${surface.id}:${clicks}`,
          bindingId: 'binding1', workspaceId: TEAM, userId: RUNS_AS, containerType: 'message',
          channelId: CHANNEL, messageTs: surface.messageTs ?? '1796000999.000999', threadTs: surface.threadTs, isEphemeral: false, viewId: null,
          actionId: uiActionId('ui', 'question', 0), blockId: uiBlockId('ui', surface.id, 1),
          actionType: 'button', value: uiValue(surface.id, 0), selected: [], state: {},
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
}): Promise<RoutineRun> {
  const store = new SqliteRoutineStore(':memory:', () => DUE_AT);
  try {
    await store.save({
      actorId: RUNS_AS, actorClass: 'member', workspaceId: TEAM, channelId: CHANNEL,
      ...(input.threadTs ? { destination: { kind: 'channel', channelId: CHANNEL, threadTs: input.threadTs } } : {}),
      draft: {
        action: 'create', routineId: `routine_${input.id}`, nextRunAt: DUE_AT, projectedDailyStarts: 1,
        reservations: [{ windowStart: DUE_AT, count: 1 }],
        definition: {
          name: 'Budget pace', description: '', taskText: 'Every morning, report budget pace and ask before raising it.',
          triggerKind: 'schedule', scheduleInput: '0 8 * * *',
          scheduleJson: JSON.stringify({ version: 1, kind: 'cron', expression: '0 8 * * *' }),
          timezone: 'UTC', outputPolicy: 'post', authorityMode: 'live_channel_v1',
        },
      },
      idempotencyKey: `create:${input.id}`,
    });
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
        usageRecordingEnabled: false,
        threadRecord: f.stores.config,
        resolveCredential: async () => null,
        resolveAccess: async (_run: RoutineRun, saved: RoutineDefinition) => {
          const access = (resolves += 1) > 1 && input.respoken ? input.respoken : input.access;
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
        handle,
      },
    );
    return (await store.getRun(run.id))!;
  } finally {
    store.close();
  }
}

const result = (outcome: 'succeeded' | 'no_op', message = MESSAGE) => ({ [ROUTINE_RESULT_DATA_NAME]: [{ outcome, message }] });
const questionBlocks = (post: SlackPost) => post.blocks.filter((block) =>
  block.type === 'actions' && JSON.stringify(block).includes('"chickpea.ui.v1.question.'));

test('a scheduled run that asks with buttons posts its result, then one message with the question under it', async () => withFixture(async (f) => {
  const slack = routineSlack();
  const run = await runOccurrence(f, { id: 'rrun_ask', slack, data: { ...result('succeeded'), [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [QUESTION] } });
  assert.equal(run.status, 'succeeded');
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

test('next-step buttons under a scheduled post admit anyone in the thread', async () => withFixture(async (f) => {
  const slack = routineSlack();
  await runOccurrence(f, { id: 'rrun_next', slack, data: { ...result('succeeded'), [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [NEXT_STEPS] } });
  const surface = (await f.surface(uiSurfaceId('occurrence:rrun_next', INTERACTIVE_SURFACE_SLOT)))!;
  assert.equal(surface.spec.kind, 'actions');
  await f.click(surface, { userId: OTHER, actionId: uiActionId('ui', 'actions', 0) });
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
  test(`a top-level scheduled post with ${name} has no button to press, so a reply in its thread reaches no Agent`, async () => withFixture(async (f) => {
    const slack = routineSlack();
    const run = await runOccurrence(f, { id: 'rrun_plain', slack, data: { ...result('succeeded'), ...data } });
    assert.equal(run.status, 'succeeded');
    const post = slack.posts[0]!;
    await f.reply(post.ts, OTHER, 'Why did spend jump at 8?');
    assert.equal(f.jobs.length, 0, 'nobody addressed the Agent');
    assert.equal(await f.stores.config.getAgentThreadRoute(TEAM, CHANNEL, post.ts), undefined);
  }));
}

test('a scheduled post in its saved thread puts its question in that thread', async () => withFixture(async (f) => {
  const slack = routineSlack();
  await runOccurrence(f, { id: 'rrun_saved', slack, threadTs: SAVED_THREAD, data: { ...result('succeeded'), [SLACK_SCHEDULED_SURFACE_DATA_NAME]: [QUESTION] } });
  const [post, card] = slack.posts as [SlackPost, SlackPost];
  assert.equal(post.thread_ts, SAVED_THREAD);
  assert.equal(card.thread_ts, SAVED_THREAD);
  const surface = await f.surface(uiSurfaceId('occurrence:rrun_saved', INTERACTIVE_SURFACE_SLOT));
  assert.equal(surface?.threadTs, SAVED_THREAD);
  assert.equal(surface?.messageTs, card.ts);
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
