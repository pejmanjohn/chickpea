import assert from 'node:assert/strict';

import type { AuthPrincipal } from '../../src/auth/types.ts';
import type { ResolvedAssignment } from '../../src/config/types.ts';
import { ConnectionAccountService } from '../../src/connections/store.ts';
import type { IdentityResolution } from '../../src/identity/types.ts';
import type { SetupWakeRequest } from '../../src/management/receipts.ts';
import { WorkspaceManagementService } from '../../src/management/service.ts';
import type { ManagementApplyResult } from '../../src/management/types.ts';
import { deliverHostKeyCard, type KeyFormContext } from '../../src/slack/key-form.ts';
import type { NormalizedSlackTurn } from '../../src/slack/types.ts';
import { isKeyCard, KEY_FIELD_ACTION_ID, keyFieldBlockId } from '../../src/slack/ui/key-card.ts';
import type { UiSurfaceRecord } from '../../src/slack/ui/surface.ts';
import type { DirectSlackInstall } from './direct-slack-install.ts';

/** What the key form's tests share: an Agent whose connection waits for a key, its card, and a submission of its form. */
export const KEY = ['sk', 'keyform', '7f3a9c2e5b1d4f60'].join('-');
export const MESSAGE_TS = '1800000000.000100';
export const CARD_TS = '1800000000.000300';

export type Stores = DirectSlackInstall['stores'];

export function principalOf(owner: IdentityResolution): AuthPrincipal {
  return {
    userId: owner.user.id,
    membershipId: owner.membership.id,
    organizationId: owner.membership.organizationId,
    role: owner.membership.role,
    authenticatorKind: 'better_auth',
    credentialId: `session_${owner.membership.id}`,
    correlationId: 'key_form_test',
    machine: false,
  };
}

export const MCP_TASKS = {
  kind: 'mcp', url: 'https://mcp.tasks.example/mcp', transport: 'streamable-http', authMode: 'bearer',
  headerNames: [], discoveredTools: [], allowedTools: [],
} as const;

/** An Agent with one Tasks connection waiting for its key: an API on `host`, or `MCP_TASKS`. */
export async function keyedAgent(
  stores: Pick<Stores, 'identity' | 'config' | 'settings' | 'management'>,
  host: string | typeof MCP_TASKS,
  checkRequest?: { method: 'GET'; path: string },
) {
  const owner = (await stores.identity.resolveSlackIdentity('T1', 'U1'))!;
  const agent = await stores.config.createAgent({
    id: 'agent_ops',
    name: 'Ops',
    creatorMembershipId: owner.membership.id,
    editPolicy: 'creator_and_admins',
    instructions: 'Run ops.',
    enabled: true,
    skills: [],
    mcpServers: [],
    apiConnections: [],
    repositories: [],
  });
  await new ConnectionAccountService({ config: stores.config, settings: stores.settings }).createForAgent({
    principal: principalOf(owner),
    agentId: agent.id,
    workspaceId: 'T1',
    ownerKind: 'team',
    providerId: 'tasks',
    label: 'Tasks',
    policy: typeof host === 'string' ? {
      kind: 'api', allowedHosts: [host], pathPrefixes: ['/v1'], headerName: 'Authorization',
      headerValuePrefix: 'Bearer ', allowedMethods: ['GET'], authMode: 'credential',
      ...(checkRequest ? { checkRequest } : {}),
    } : { ...host, headerNames: [...host.headerNames], discoveredTools: [], allowedTools: [] },
    pendingSetup: true,
    allowedCapabilities: [],
  });
  const service = new WorkspaceManagementService({
    identity: stores.identity, config: stores.config, management: stores.management, setupBaseUrl: 'https://chickpea.example',
  });
  const requestSetup = async (
    channelId: string,
    conversationKind: 'im' | 'mpim',
    messageTs = MESSAGE_TS,
    path?: string,
  ) => {
    const result = await service.applyWorkspaceChanges({
      context: {
        userId: owner.user.id,
        membershipId: owner.membership.id,
        organizationId: owner.membership.organizationId,
        actingAgentId: agent.id,
        origin: {
          kind: 'slack', workspaceId: 'T1', channelId, threadTs: MESSAGE_TS, messageTs, conversationKind,
          agentId: agent.id, requestText: 'connect Tasks',
        },
      },
      idempotencyKey: `key-form-${channelId}-${messageTs}`,
      operations: [{
        itemId: 'setup',
        kind: 'request_setup',
        target: typeof host === 'string'
          ? { kind: 'api_connection', agentId: agent.id, connectionId: 'tasks', ...(path ? { path } : {}) }
          : { kind: 'mcp_connection', agentId: agent.id, connectionId: 'tasks' },
      }],
    }) as ManagementApplyResult;
    const [outcome] = result.outcomes;
    assert.equal(outcome?.disposition, 'setup_required', JSON.stringify(result));
    return outcome!;
  };
  return { owner, agent, requestSetup };
}

export async function postCard(
  stores: Pick<Stores, 'slackState' | 'management' | 'config'>,
  fixture: Awaited<ReturnType<typeof keyedAgent>>,
): Promise<UiSurfaceRecord> {
  const posted: Array<{ text: string; blocks: unknown[] }> = [];
  await deliverHostKeyCard({
    turn: {
      workspaceId: 'T1', channelId: 'D1', threadTs: MESSAGE_TS, messageTs: MESSAGE_TS, userId: 'U1',
      actorMembershipId: fixture.owner.membership.id, source: 'dm_message', channelType: 'im',
      eventId: 'Ev1', text: 'connect Tasks', contextMode: 'thread',
    } as NormalizedSlackTurn,
    assignment: { agent: fixture.agent, runtimeContract: 'chickpea-v1' } as unknown as ResolvedAssignment,
    turnJobId: `msg:D1:${MESSAGE_TS}`,
    state: stores.slackState,
    management: stores.management,
    config: stores.config,
    messenger: { post: async (rendered) => { posted.push(rendered); return CARD_TS; } },
  });
  assert.equal(posted.length, 1, 'one card for the turn');
  const card = await surface(stores, JSON.stringify(posted[0]).match(/"value":"([a-f0-9]{32}):0"/)![1]!);
  assert.ok(isKeyCard(card));
  assert.equal(card.messageTs, CARD_TS);
  return card;
}

export async function surface(stores: Pick<Stores, 'slackState'>, id: string): Promise<UiSurfaceRecord | undefined> {
  const response = await stores.slackState.executeUiSurface!({ kind: 'get_surface', id });
  return response.kind === 'surface' ? response.surface ?? undefined : undefined;
}

export function click(card: UiSurfaceRecord, userId = 'U1') {
  return {
    type: 'block_actions', api_app_id: 'A1', trigger_id: 'trigger.1', team: { id: 'T1' }, user: { id: userId },
    container: { type: 'message', channel_id: 'D1', message_ts: CARD_TS, is_ephemeral: false },
    channel: { id: 'D1' }, message: { ts: CARD_TS, thread_ts: MESSAGE_TS },
    actions: [{
      action_id: 'chickpea.host.v1.key_add.0', block_id: `chickpea.host.v1.${card.id}.1`,
      type: 'button', value: `${card.id}:0`, action_ts: '1800000001.000100',
    }],
    state: { values: {} },
  };
}

export function submission(card: UiSurfaceRecord, privateMetadata: string, value: string, userId = 'U1') {
  return {
    type: 'view_submission', api_app_id: 'A1', team: { id: 'T1' }, user: { id: userId },
    view: {
      id: 'V1', callback_id: 'chickpea.ui.v1.key', private_metadata: privateMetadata,
      state: { values: { [keyFieldBlockId(card.id)]: { [KEY_FIELD_ACTION_ID]: { type: 'plain_text_input', value } } } },
    },
  };
}

export function dump(store: unknown): string {
  const db = (store as { db: { all(sql: string): Array<Record<string, unknown>> } }).db;
  return db.all("SELECT name FROM sqlite_master WHERE type = 'table'")
    .map(({ name }) => JSON.stringify(db.all(`SELECT * FROM "${String(name)}"`)))
    .join('\n');
}

export async function eventually(check: () => Promise<boolean>, what: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting until ${what}`);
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

export function formContext(stores: Stores) {
  const updates: Array<{ text: string; blocks: string }> = [];
  const notices: string[] = [];
  const woken: SetupWakeRequest[] = [];
  const context: KeyFormContext = {
    stores,
    platformEnv: undefined,
    slack: {
      update: async (_channel, _ts, rendered) => { updates.push({ text: rendered.text, blocks: JSON.stringify(rendered.blocks) }); },
      notice: async ({ text }) => { notices.push(text); },
    },
    wake: async (request) => { woken.push(request); },
    checkOptions: { cloudflare: true },
  };
  return { context, updates, notices, woken };
}

export async function formSubmission(stores: Stores, card: UiSurfaceRecord, setupOperationId: string, key = KEY) {
  const record = (await stores.management.getSetup(setupOperationId))!;
  const metadata = `${card.id}|${setupOperationId}|${record.target.credentialBinding}`;
  const form = submission(card, metadata, key).view;
  return {
    workspaceId: 'T1', userId: 'U1', viewId: 'V1', callbackId: form.callback_id, privateMetadata: metadata,
    state: form.state.values, triggerId: null,
  };
}
