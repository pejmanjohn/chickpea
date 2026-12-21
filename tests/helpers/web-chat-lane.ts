import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AgentRunError, type AgentInstanceHandle } from '@flue/runtime';
import type { WebClient } from '@slack/web-api';
import { Hono } from 'hono';

import { createAdminRoutes } from '../../src/admin/routes.ts';
import type { RuntimePlanV2 } from '../../src/agents/runtime-plan.ts';
import { AuthDeniedError } from '../../src/auth/service.ts';
import type { AdminAuthenticationService, AuthPrincipal } from '../../src/auth/types.ts';
import {
  closeNodeStateStores, getIdentityStore, getSettingsStore, getSlackCredentialDependencies, getSlackStateStore, resolveStores,
  type AppStores,
} from '../../src/config/state-backend.ts';
import { configureModelAccessResolver } from '../../src/config/model-access.ts';
import { setLocalStubPiProvider } from '../../src/config/pi-provider.ts';
import { WORKSPACE_SLACK_INSTALLATION_ID } from '../../src/config/types.ts';
import type { IdentityResolution } from '../../src/identity/types.ts';
import { createLiveWorkspaceManagementService } from '../../src/management/live-service.ts';
import {
  invokeLiveSlackScheduleAction, invokeSlackWorkspaceManagementTool, parseSlackManagementSignal, scheduleToolOperation,
  turnSlackFiles, type SlackManagementSignal,
} from '../../src/management/slack-tools.ts';
import { setNodeRoutineSchedulerAvailable } from '../../src/routines/runtime-state.ts';
import { runFileTransport, runSlackClient } from '../../src/slack/agent-apps/files.ts';
import { stageArtifactWithReceipt } from '../../src/slack/artifact-staging.ts';
import {
  createArtifactReceiptAccumulator, SLACK_ARTIFACT_RECEIPTS_DATA_NAME, type SlackArtifactReceipts,
} from '../../src/slack/artifact-receipts.ts';
import { resolveSlackPublicUrl } from '../../src/slack/credentials.ts';
import { promptSlackThreadAgent } from '../../src/slack/flue-dispatch.ts';
import { promoteSlackCredentialBundle, stageSlackCredentialBundle } from '../../src/slack/installation-credentials.ts';
import { resolveSlackInstallationExecutionContext } from '../../src/slack/installation-execution.ts';
import { redrawCardSetAsAgent } from '../../src/slack/ui/agent-card-redraw.ts';
import { createUpdateCardTool } from '../../src/slack/ui/card-outcome-tool.ts';
import { createAskUserTool, createOfferActionsTool, createRequestFormTool, interactiveSurfaceScope } from '../../src/slack/ui/interactive-tools.ts';
import { setNodeTurnRelayWakeDefaults, startNodeTurnRelay, stopNodeTurnRelay } from '../../src/slack/node-turn-relay.ts';
import { messagePrincipal, turnSpeakerSource } from '../../src/slack/run-principal.ts';
import { runTurn } from '../../src/slack/run-turn.ts';
import { REQUIRED_SLACK_BOT_SCOPES } from '../../src/slack/scopes.ts';
import { openStateDb, type NodeStateDb } from '../../src/state/node-state-db.ts';
import { FakeSlackBackend, type WireEntry } from '../parity/fake-slack.ts';
import { createSlackOwner } from './slack-owner.ts';

export const TEAM = 'T0WEBCHAT1';
export const OWNER = 'U0OWNER001';
export const MEMBER = 'U0MEMBER01';
export const BOT = 'U0CHICKPEA';
/** The Owner's real Slack DM with the installation's bot. */
export const OWNER_DM = 'D0OWNER001';
export const PUBLIC_CHANNEL = 'C0GENERAL1';
/** In a public Channel, so every full member may DM it, and every member may edit it. */
export const AGENT = 'agent_sprout';
/** In no Channel: only the Owner, who created it, may DM it. Every member may edit it. */
export const PRIVATE_AGENT = 'agent_private';
const ORIGIN = 'https://chickpea.example';
const ENV = {
  TAG_DB_PATH: ':memory:', CHICKPEA_AUTH_DB_PATH: ':memory:', CHICKPEA_DISABLE_TELEMETRY: 'true',
  CHICKPEA_AUTH_SECRET: 'c'.repeat(64),
};

export type Json = Record<string, any>;

/** What the Agent's tools are given for one turn: the plan the turn froze and the signal its dispatch carried. */
export interface ModelTurn {
  plan: RuntimePlanV2;
  signal: SlackManagementSignal;
  /** What the turn was sent: the person's message, or a press as the host words it. */
  said: string;
  /** A workspace management tool, as the Agent's tool of that name runs it on Node. */
  manage(name: string, args: Json): Promise<Json>;
  /** `manage_scheduled_work`. */
  schedule(data: Json): Promise<Json>;
  /** The Slack client the Agent's tools act in the turn's conversation with. */
  slack(): Promise<WebClient>;
  /** The staging of one file for the turn's conversation, as `post_artifact` or `generate_image` stages it. */
  stageFile(filename: string, bytes: Uint8Array, kind?: 'file' | 'image'): Promise<Json>;
  /** The reply's data part for the files the turn staged, as the Agent's render writes it. */
  staged(): Json;
  /** `ask_user`, `offer_actions`, `request_form` or `update_card`, mounted as the Agent's render mounts it for this turn. */
  card(name: 'ask_user' | 'offer_actions' | 'request_form' | 'update_card', data: Json): Promise<string>;
}

/** The model for one turn: it may call tools, and returns the reply's text, with any data parts its tools wrote. */
export type Model = (turn: ModelTurn) => Promise<string | ModelReply> | string | ModelReply;
export interface ModelReply { text: string; data: Json }
/** Thrown by a model whose run Flue settles as failed. Any other error is a broken read, which the relay retries. */
export class ModelRunFailed extends Error {}

export interface Lane {
  stores: AppStores;
  /** The state database every store of the installation shares. */
  db: NodeStateDb;
  slack: FakeSlackBackend;
  owner: IdentityResolution;
  member: IdentityResolution;
  /** One model per turn dispatched, in order. A turn with none left fails. */
  models: Model[];
  /** The turns whose model ran, by turn job id. */
  ran: string[];
  /**
   * While `until` is set, the relay takes no turn up: an admitted turn stays
   * queued. `taken` runs each time the relay has authorized a turn and is
   * about to run it.
   */
  queue: { until?: Promise<void>; taken?: () => Promise<void> };
  /** `before` runs once a modal's submit holds its modal and before its handler hears it, which waits for it. */
  submitting: { before?: () => Promise<void> };
  /** The Slack requests sent since `mark`, by method. */
  sentToSlack(since?: number): string[];
  wire(since?: number): WireEntry[];
  request(
    as: 'owner' | 'member' | 'token',
    route: string,
    init?: { key?: string; body?: Json; query?: string; agent?: string },
  ): Promise<{ status: number; body: Json }>;
  /** A download by the token a read gave a file, with the response's headers and bytes. */
  file(as: 'owner' | 'member' | 'token', token: string, init?: { agent?: string; method?: 'HEAD' }): Promise<{
    status: number; headers: Headers; bytes: Uint8Array;
  }>;
  /** A read of any other Admin route, or a write to one when `write` names its method. */
  admin(as: 'owner' | 'member' | 'token', path: string, write?: { method: string; body: Json }): Promise<{ status: number; body: Json }>;
  /** Reads the conversation until no turn is running, as the panel polls; the last read. */
  settled(as: 'owner' | 'member', conversation: string): Promise<Json>;
  /** A Slack event delivered to the installation, as its events route admits it. */
  slackEvent(event: Json): Promise<void>;
}

const ULID = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function instanceUid(n: number): string {
  let value = '';
  for (let index = 0, rest = n; index < 26; index += 1, rest = Math.floor(rest / 32)) value = ULID[rest % 32] + value;
  return `inst_${value}`;
}

/**
 * One Node installation, whole: Admin's routes, the Slack channel's
 * admission, the Node turn relay and `runTurn`, over the stores a Node
 * process opens and a direct Slack installation whose Slack is the offline
 * harness's fake backend. Nothing names a web conversation level: the
 * build's own decides. Only the model is a stand-in. Each turn is dispatched
 * to a Flue handle whose reply a test writes, with the tools the Agent would
 * call running as they do on Node.
 */
export async function withLane(run: (lane: Lane) => Promise<void>, timestamp?: () => string): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-web-chat-e2e-'));
  const slack = new FakeSlackBackend({
    slack: {
      identity: { appId: 'A0WEBCHAT1', botUserId: BOT, teamId: TEAM },
      workspaceUsers: [{ id: OWNER, teamId: TEAM }, { id: MEMBER, teamId: TEAM }],
      channels: [{ id: PUBLIC_CHANNEL, name: 'general', isMember: true }],
      channelMembers: { [PUBLIC_CHANNEL]: [OWNER, MEMBER, BOT] },
      directMessages: { [OWNER]: OWNER_DM },
      historyMessages: [],
      repliesPages: [{ messages: [] }],
    },
  }, timestamp);
  const listener = await slack.listen();
  const env: Record<string, string> = {
    ...ENV,
    SLACK_STATE_DB_PATH: join(directory, 'state.db'),
    CHICKPEA_CREDENTIAL_KEYRING_PATH: join(directory, 'keyring.json'),
    SLACK_API_URL: `${listener.url}/api/`,
    LOCAL_STUB_URL: `${listener.url}/v1`,
  };
  const previous = Object.keys(env).map((key) => [key, process.env[key]] as const);
  const { workspaceEnv } = await import('../fixtures/workspace-subscription.ts');
  (await import('node:fs')).writeFileSync(env.CHICKPEA_CREDENTIAL_KEYRING_PATH!, JSON.stringify({
    version: 1, currentKeyId: 'fixture', keys: { fixture: workspaceEnv.CHICKPEA_CREDENTIAL_KEY_FIXTURE },
  }), { mode: 0o600 });
  Object.assign(process.env, env);
  // The side calls a turn's admission makes (a typed approval's judge) reach the fake backend's model.
  setLocalStubPiProvider({ baseUrl: env.LOCAL_STUB_URL!, modelIds: ['web-chat-e2e'] });
  configureModelAccessResolver({ resolve: async () => ({ apiKey: 'sk-test-not-a-key' }) } as never);
  closeNodeStateStores();
  const stores = resolveStores();
  const db = openStateDb(env.SLACK_STATE_DB_PATH!);
  const models: Model[] = [];
  const ran: string[] = [];
  const queue: Lane['queue'] = {};
  const submitting: Lane['submitting'] = {};
  /** The submissions asked to stop, and the one each instance is running. */
  const aborted = new Set<string>();
  const running = new Map<string, string>();
  const replies = new Map<string, Promise<ModelReply>>();
  let dispatched = 0;
  // Ends every model still thinking when the lane closes, so a failed test leaves no turn running.
  let close!: () => void;
  const closed = new Promise<never>((_resolve, reject) => { close = () => reject(new Error('The lane closed.')); });
  closed.catch(() => undefined);
  try {
    const owner = await createSlackOwner(stores.identity, { teamId: TEAM, userId: OWNER, suffix: 'web-chat-e2e' });
    const provisioned = await stores.identity.provisionSlackMember({ slackTeamId: TEAM, slackUserId: MEMBER });
    assert.ok('resolution' in provisioned && provisioned.resolution);
    const member = provisioned.resolution;
    const control = await stores.identity.getAuthControl();
    assert.ok(control);
    await stores.identity.updateAuthControl({ expectedRevision: control.revision, canonicalAdminOrigin: ORIGIN });
    await stores.identity.updateOrganizationAuth({
      organizationId: owner.membership.organizationId, authMode: 'slack_active', canonicalAdminOrigin: ORIGIN,
    });

    const credentials = getSlackCredentialDependencies();
    const secrets = { clientId: 'offline.client', clientSecret: 'offline-client-secret', signingSecret: 'offline-signing-secret' };
    const app = await stageSlackCredentialBundle(credentials, {
      identityId: WORKSPACE_SLACK_INSTALLATION_ID, identityClass: 'workspace_installation', purpose: 'app_credentials',
      expectedActiveRevision: null, appId: 'A0WEBCHAT1', secrets,
    });
    await promoteSlackCredentialBundle(credentials, {
      identityId: WORKSPACE_SLACK_INSTALLATION_ID, candidateRevision: app.revision, expectedActiveRevision: null,
    });
    const connected = await stageSlackCredentialBundle(credentials, {
      identityId: WORKSPACE_SLACK_INSTALLATION_ID, identityClass: 'workspace_installation', purpose: 'connected_credentials',
      expectedActiveRevision: app.revision, appId: 'A0WEBCHAT1', teamId: TEAM, botUserId: BOT,
      grantedScopes: [...REQUIRED_SLACK_BOT_SCOPES], validatedAt: Date.now(),
      secrets: { ...secrets, botToken: 'xoxb-offline-bot-token' },
    });
    await promoteSlackCredentialBundle(credentials, {
      identityId: WORKSPACE_SLACK_INSTALLATION_ID, candidateRevision: connected.revision, expectedActiveRevision: app.revision,
    });
    const installation = await stores.config.ensureWorkspaceInstallation({
      workspaceId: TEAM, transportMode: 'direct', teamId: TEAM, appId: 'A0WEBCHAT1', botUserId: BOT,
    });
    await stores.config.updateWorkspaceInstallation(TEAM, { runtimeContract: 'chickpea-v1', health: 'healthy' }, installation.revision);

    const agent = {
      instructions: 'Help the team.', enabled: true, creatorMembershipId: owner.membership.id, lifecycle: 'active' as const,
      configurationGeneration: 1, model: 'local-stub/web-chat-e2e', editPolicy: 'all_workspace_members' as const,
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    };
    await stores.config.createAgent({ ...agent, id: AGENT, name: 'Sprout' });
    await stores.config.createAgent({ ...agent, id: PRIVATE_AGENT, name: 'Private' });
    await stores.config.putAgentChannelGrant({
      workspaceId: TEAM, channelId: PUBLIC_CHANNEL, agentId: AGENT, channelLabel: 'general', status: 'active', createdByMembershipId: owner.membership.id,
    }, undefined, 'system');

    const principal = (resolution: IdentityResolution, extra: Partial<AuthPrincipal> = {}): AuthPrincipal => ({
      userId: resolution.user.id, membershipId: resolution.membership.id, organizationId: resolution.membership.organizationId,
      role: resolution.membership.role, authenticatorKind: 'better_auth', credentialId: 'session', correlationId: 'request', machine: false,
      ...extra,
    });
    const principals: Record<string, AuthPrincipal> = {
      owner: principal(owner),
      member: principal(member),
      token: principal(owner, { authenticatorKind: 'personal_token', machine: true }),
    };
    const authService: AdminAuthenticationService = {
      async authenticateRequest(request) {
        const named = principals[request.headers.get('x-as') ?? ''];
        if (!named) throw new AuthDeniedError();
        return named;
      },
    };
    const admin = new Hono();
    admin.route('/', createAdminRoutes({
      authService,
      webChat: {
        submit: async (submission, channelId) => {
          await submitting.before?.();
          return (await import('../../src/channels/slack.ts')).submitWebConversationModal(submission, channelId);
        },
      },
    }));

    const modelTurn = (plan: RuntimePlanV2, signal: SlackManagementSignal, said: string): ModelTurn => {
      let receipts: SlackArtifactReceipts = { schemaVersion: 1, receipts: [] };
      const accumulator = createArtifactReceiptAccumulator((update) => { receipts = update(receipts); });
      return {
      plan,
      signal,
      said,
      manage: async (name, args) => {
        const identity = getIdentityStore();
        const settings = getSettingsStore();
        const service = createLiveWorkspaceManagementService(undefined, {
          identity, settings, slackFiles: turnSlackFiles(undefined, signal),
          overrides: { setupBaseUrl: () => resolveSlackPublicUrl(undefined, settings) },
        });
        return await invokeSlackWorkspaceManagementTool({ signal, identity, service, name: name as never, args: args as never }) as Json;
      },
      schedule: async (data) =>
        await invokeLiveSlackScheduleAction(signal, async () => undefined, scheduleToolOperation(signal, data as never)) as Json,
      slack: () => runSlackClient(undefined, plan, turnSpeakerSource(signal.turnJobId)),
      stageFile: async (filename, bytes, kind = 'file') => stageArtifactWithReceipt({
        transport: await runFileTransport(undefined, plan, turnSpeakerSource(signal.turnJobId)),
        artifact: { kind, filename, bytes },
        destination: {
          workspaceId: plan.conversation.workspaceId, agentId: plan.agentId, channelId: plan.artifactDestination.channelId,
          ...(plan.artifactDestination.threadTs ? { threadTs: plan.artifactDestination.threadTs } : {}),
        },
        accumulator,
        writeReceipts: () => undefined,
      }),
      staged: () => ({ [SLACK_ARTIFACT_RECEIPTS_DATA_NAME]: [receipts] }),
      card: async (name, data) => {
        const scope = interactiveSurfaceScope(signal, plan.agentId);
        assert.ok(scope, 'the turn\'s conversation takes cards');
        const sink = { store: async () => getSlackStateStore(), scope };
        const tool = name === 'ask_user' ? createAskUserTool(sink)
          : name === 'offer_actions' ? createOfferActionsTool(sink)
          : name === 'request_form' ? createRequestFormTool(sink)
          : createUpdateCardTool({
              ...sink,
              redraw: (surface) => redrawCardSetAsAgent(undefined, messagePrincipal(signal), surface),
            });
        return (await tool.run({ data: data as never, toolCallId: 'call_web_chat' })).output;
      },
      };
    };
    const agentPrompt: typeof promptSlackThreadAgent = (input) => {
      let message: unknown;
      const handle = {
        id: 'web-chat-e2e',
        dispatch: async (request: { message: unknown }) => {
          message = request.message;
          dispatched += 1;
          running.set(input.state.dispatchEnvelope!.instanceId, `sub_${dispatched}`);
          // A thread's later turns continue the incarnation its first dispatch created.
          const uid = input.state.dispatchEnvelope!.uid ?? instanceUid(dispatched);
          return { submissionId: `sub_${dispatched}`, acceptedAt: new Date().toISOString(), uid };
        },
        read: async (receipt: { submissionId: string; uid: string }) => {
          let reply = replies.get(receipt.submissionId);
          if (!reply) {
            const model = models.shift();
            assert.ok(model, 'a model remains for every turn dispatched');
            assert.ok(input.runtimePlan, 'the turn froze a plan');
            const signal = parseSlackManagementSignal(message as never, input.runtimePlan);
            assert.ok(signal, 'the dispatch carried the turn\'s signal');
            ran.push(signal.turnJobId);
            const turn = modelTurn(input.runtimePlan, signal, String((message as { body?: unknown }).body ?? ''));
            reply = Promise.resolve().then(() => model(turn))
              .then((said) => typeof said === 'string' ? { text: said, data: {} } : said, (error: unknown) => {
                if (!(error instanceof ModelRunFailed)) throw error;
                throw new AgentRunError({ outcome: 'failed', submissionId: receipt.submissionId });
              });
            replies.set(receipt.submissionId, reply);
          }
          const { text, data } = await Promise.race([reply, closed]);
          if (aborted.has(receipt.submissionId)) {
            throw new AgentRunError({ outcome: 'aborted', submissionId: receipt.submissionId });
          }
          return { text, data, submissionId: receipt.submissionId, uid: receipt.uid, metadata: {} };
        },
        abort: async () => undefined,
      } as unknown as AgentInstanceHandle;
      return promptSlackThreadAgent({ ...input, handle });
    };
    setNodeTurnRelayWakeDefaults({
      executeTurn: async (turn, assignment, platformEnv, options) => {
        await queue.taken?.();
        return runTurn(turn, assignment, platformEnv, { ...options, agentPrompt });
      },
      // Named, as the relay resolves no installation of its own for an executor a test supplies.
      resolveInstallation: async (workspaceId) => {
        await queue.until;
        return resolveSlackInstallationExecutionContext(workspaceId);
      },
      abortAgent: async (target) => void aborted.add(running.get(target.instanceId) ?? ''),
    });
    setNodeRoutineSchedulerAvailable(true);
    startNodeTurnRelay();

    const request: Lane['request'] = async (as, route, init = {}) => {
      const url = `${ORIGIN}/admin/api/agents/${init.agent ?? AGENT}/chat${route}${init.query ? `?${init.query}` : ''}`;
      const response = await admin.request(url, {
        method: init.body ? 'POST' : 'GET',
        headers: {
          'x-as': as, origin: ORIGIN, 'sec-fetch-site': 'same-origin',
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...(init.key ? { 'idempotency-key': init.key } : {}),
        },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}),
      });
      return { status: response.status, body: await response.json().catch(() => ({})) as Json };
    };
    await run({
      stores, db, slack, owner, member, models, ran, queue, submitting, request,
      async file(as, token, init = {}) {
        const response = await admin.request(`${ORIGIN}/admin/api/agents/${init.agent ?? AGENT}/chat/files/${token}`, {
          method: init.method ?? 'GET', headers: { 'x-as': as, 'sec-fetch-site': 'same-origin' },
        });
        return { status: response.status, headers: response.headers, bytes: new Uint8Array(await response.arrayBuffer()) };
      },
      async admin(as, path, write) {
        const response = await admin.request(`${ORIGIN}${path}`, {
          headers: { 'x-as': as, origin: ORIGIN, 'sec-fetch-site': 'same-origin', ...(write ? { 'content-type': 'application/json' } : {}) },
          ...(write ? { method: write.method, body: JSON.stringify(write.body) } : {}),
        });
        return { status: response.status, body: await response.json().catch(() => ({})) as Json };
      },
      wire: (since = 0) => slack.wireLog.slice(since).filter(({ kind }) => kind === 'slack'),
      sentToSlack: (since = 0) => slack.wireLog.slice(since).filter(({ kind }) => kind === 'slack').map(({ method }) => method),
      async settled(as, conversation) {
        const deadline = Date.now() + 15_000;
        for (;;) {
          const read = await request(as, '', { query: `conversation=${conversation}` });
          assert.equal(read.status, 200, JSON.stringify(read.body));
          if (!read.body.running) return read.body;
          assert.ok(Date.now() < deadline, 'the turn ended');
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      },
      async slackEvent(event) {
        const { processSlackEvent } = await import('../../src/channels/slack.ts');
        // A reaction has no `ts` of its own, only `event_ts`.
        const at = String(event.ts ?? event.event_ts);
        await processSlackEvent({
          token: '', team_id: TEAM, api_app_id: 'A0WEBCHAT1', event_id: `Ev${at.replace('.', '')}`,
          event_time: Math.floor(Number(at)), type: 'event_callback', event,
        } as never, undefined);
      },
    });
  } finally {
    close();
    await stopNodeTurnRelay();
    setNodeTurnRelayWakeDefaults(undefined);
    setNodeRoutineSchedulerAvailable(false);
    db.close();
    closeNodeStateStores();
    await listener.close();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  }
}

/** The person's live conversation with the Agent, as a panel that just opened holds it. */
export async function opened(lane: Lane, as: 'owner' | 'member' = 'owner', agent?: string): Promise<string> {
  const read = await lane.request(as, '', agent ? { agent } : {});
  assert.equal(read.status, 200, JSON.stringify(read.body));
  return read.body.conversation as string;
}

/** One message sent from the panel, read once its turn has ended. */
let sends = 0;
export async function said(lane: Lane, conversation: string, text: string, key = `message-${sends += 1}`): Promise<Json> {
  const sent = await lane.request('owner', '/messages', { key, body: { conversation, text } });
  assert.deepEqual([sent.status, sent.body.accepted], [200, true], JSON.stringify(sent.body));
  return lane.settled('owner', conversation);
}

export const texts = (read: Json): string[] =>
  (read.messages as Json[]).map((message) => String(message.markdown ?? message.text?.text ?? ''));

export const buttons = (message: Json): Json[] =>
  (message.blocks as Json[] ?? []).flatMap((block) => block.elements ?? []).filter((element: Json) => element.type === 'button');

/** The inputs of a drawn modal, in order. */
export const fields = (modal: Json): Json[] => (modal.blocks as Json[]).filter((block) => block.type === 'input');
export const read = async (lane: Lane, conversation: string): Promise<Json> =>
  (await lane.request('owner', '', { query: `conversation=${conversation}` })).body;
export const press = (lane: Lane, key: string, body: Json) => lane.request('owner', '/press', { key, body });

/**
 * Every row of every table of the installation's database, as text: the
 * conversation, the cards, turn jobs and run text, the setup and its
 * receipt, the audit rows, and the settings a connection's key is kept in.
 */
export function everyRow(lane: Lane): string {
  return lane.db.all("SELECT name FROM sqlite_master WHERE type = 'table'")
    .map(({ name }) => `${String(name)}: ${JSON.stringify(lane.db.all(`SELECT * FROM "${String(name)}"`))}`)
    .join('\n');
}

export async function capturingLogs<T>(run: () => Promise<T>): Promise<{ result: T; logs: string }> {
  const lines: unknown[][] = [];
  const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const previous = methods.map((method) => console[method]);
  for (const method of methods) console[method] = (...args: unknown[]) => { lines.push(args); };
  try {
    return { result: await run(), logs: JSON.stringify(lines) };
  } finally {
    methods.forEach((method, index) => { console[method] = previous[index]!; });
  }
}
