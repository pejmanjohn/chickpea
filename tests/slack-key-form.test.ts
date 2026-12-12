import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AuthPrincipal } from '../src/auth/types.ts';
import { connectionAccountSecretSettingKey } from '../src/config/connector-secrets.ts';
import type { PlatformEnv } from '../src/config/state-backend.ts';
import type { ResolvedAssignment } from '../src/config/types.ts';
import { ConnectionAccountService } from '../src/connections/store.ts';
import type { IdentityResolution } from '../src/identity/types.ts';
import type { SetupWakeRequest } from '../src/management/receipts.ts';
import { WorkspaceManagementService } from '../src/management/service.ts';
import type { ManagementApplyResult } from '../src/management/types.ts';
import { createSlackInteractionAck, withSlackInteractionAck } from '../src/slack/interaction-ack.ts';
import { deliverHostKeyCard, keyFormReceiptNow, saveKeyFromForm, type KeyFormContext } from '../src/slack/key-form.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import { isKeyCard, KEY_FIELD_ACTION_ID, keyFieldBlockId, keyModalView, renderKeyCard } from '../src/slack/ui/key-card.ts';
import type { UiSurfaceRecord } from '../src/slack/ui/surface.ts';
import { buildTagStateStores } from '../src/state/tag-state-stores.ts';
import { DoSqlStateDb } from '../src/state/do-state-db.ts';
import { promiseBackedStatePort } from '../src/config/local-state-port.ts';
import { discoverMcpTools } from '../src/config/mcp-test.ts';
import { withConnectionNetwork } from './helpers/connection-network.ts';
import { withDirectSlackInstall, type DirectSlackInstall } from './helpers/direct-slack-install.ts';
import { FakeObjectStorage } from './helpers/installation-objects.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

const KEY = ['sk', 'keyform', '7f3a9c2e5b1d4f60'].join('-');
const MESSAGE_TS = '1800000000.000100';
const CARD_TS = '1800000000.000300';

type Stores = DirectSlackInstall['stores'];

function principalOf(owner: IdentityResolution): AuthPrincipal {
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

const MCP_TASKS = {
  kind: 'mcp', url: 'https://mcp.tasks.example/mcp', transport: 'streamable-http', authMode: 'bearer',
  headerNames: [], discoveredTools: [], allowedTools: [],
} as const;

/** An Agent with one Tasks connection waiting for its key: an API on `host`, or `MCP_TASKS`. */
async function keyedAgent(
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

async function postCard(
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

async function surface(stores: Pick<Stores, 'slackState'>, id: string): Promise<UiSurfaceRecord | undefined> {
  const response = await stores.slackState.executeUiSurface!({ kind: 'get_surface', id });
  return response.kind === 'surface' ? response.surface ?? undefined : undefined;
}

function click(card: UiSurfaceRecord, userId = 'U1') {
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

function submission(card: UiSurfaceRecord, privateMetadata: string, value: string, userId = 'U1') {
  return {
    type: 'view_submission', api_app_id: 'A1', team: { id: 'T1' }, user: { id: userId },
    view: {
      id: 'V1', callback_id: 'chickpea.ui.v1.key', private_metadata: privateMetadata,
      state: { values: { [keyFieldBlockId(card.id)]: { [KEY_FIELD_ACTION_ID]: { type: 'plain_text_input', value } } } },
    },
  };
}

function dump(store: unknown): string {
  const db = (store as { db: { all(sql: string): Array<Record<string, unknown>> } }).db;
  return db.all("SELECT name FROM sqlite_master WHERE type = 'table'")
    .map(({ name }) => JSON.stringify(db.all(`SELECT * FROM "${String(name)}"`)))
    .join('\n');
}

async function eventually(check: () => Promise<boolean>, what: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting until ${what}`);
}

async function capturingLogs<T>(run: () => Promise<T>): Promise<{ result: T; logs: string }> {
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

test('in a Channel or DM request_setup asks for the key with the Add key form, and a group DM keeps its link', async () => {
  await withDirectSlackInstall({}, async ({ stores }) => {
    const fixture = await keyedAgent(stores, 'api.tasks.invalid');
    const dm = await fixture.requestSetup('D1', 'im');
    assert.equal(dm.setupUrl, undefined, 'no link reaches the model');
    assert.match(dm.instruction ?? '', /^Chickpea posts an Add key button under your reply, where the person adds the key in a private Slack form\. Point them to that button; do not post a setup link/);
    assert.match(dm.instruction ?? '', /call revoke_setup_link with this setupOperationId and reissue true/);
    const record = await stores.management.getSetup(dm.setupOperationId!);
    assert.deepEqual([record?.action, record?.status, record?.target.form], ['api_credential', 'pending', 'slack']);

    const group = await fixture.requestSetup('G1', 'mpim', '1800000000.000500');
    assert.match(group.setupUrl ?? '', /^https:\/\/chickpea\.example\/setup\/setup_/);
    assert.equal((await stores.management.getSetup(group.setupOperationId!))?.target.form, undefined);
  });
});

test('the requester adds a key with the form, and Slack, the card, the wake, logs and stores never hold it', async () => {
  await withDirectSlackInstall({}, async (install) => {
    const { stores } = install;
    const fixture = await keyedAgent(stores, 'api.tasks.invalid');
    const { setupOperationId } = await fixture.requestSetup('D1', 'im');
    const card = await postCard(stores, fixture);

    const { logs } = await capturingLogs(async () => {
      await install.deliver('interactions', click(card, 'U2'));
      await eventually(async () => install.calls.some(({ method }) => method === 'chat.postEphemeral'), 'the refusal is sent');
      const notice = install.calls.find(({ method }) => method === 'chat.postEphemeral')!.body;
      assert.deepEqual([notice.get('user'), notice.get('text')], ['U2', 'Only <@U1> can add this key.']);
      assert.equal(install.calls.some(({ method }) => method === 'views.open'), false, 'no form opens for anyone else');

      await install.deliver('interactions', click(card));
      const opened = install.calls.find(({ method }) => method === 'views.open');
      assert.ok(opened, 'the requester\'s click opens the form inside the request');
      const view = JSON.parse(opened.body.get('view')!) as { callback_id: string; private_metadata: string };
      assert.equal(view.callback_id, 'chickpea.ui.v1.key');

      const spaced = await install.deliver('interactions', submission(card, view.private_metadata, `${KEY} extra`));
      assert.deepEqual(await spaced.json(), {
        response_action: 'errors',
        errors: { [keyFieldBlockId(card.id)]: 'Paste only the key. It can\'t contain spaces or line breaks.' },
      });
      const stranger = await install.deliver('interactions', submission(card, view.private_metadata, KEY, 'U2'));
      assert.deepEqual(await stranger.json(), {
        response_action: 'errors', errors: { [keyFieldBlockId(card.id)]: 'Only <@U1> can add this key.' },
      });

      const accepted = await install.deliver('interactions', submission(card, view.private_metadata, `Bearer ${KEY}\n`));
      assert.deepEqual([accepted.status, await accepted.text()], [200, ''], 'a clean key closes the form');
      await eventually(async () => {
        const settled = await surface(stores, card.id);
        return settled?.status === 'resolved';
      }, 'the card settles');
    });

    assert.equal((await stores.management.getSetup(setupOperationId!))?.status, 'completed');
    const account = (await stores.config.listConnectionAccounts('T1')).find(({ label }) => label === 'Tasks')!;
    assert.equal(await stores.settings.getSetting(connectionAccountSecretSettingKey(account.secretRefId)), KEY,
      'the connection holds the key without the Bearer the person pasted');
    const settled = await surface(stores, card.id);
    assert.ok(isKeyCard(settled));
    assert.deepEqual(settled.spec.rows.map(({ state }) => state), [{ is: 'added' }]);
    const redraws = install.calls.filter(({ method }) => method === 'chat.update').map(({ body }) => body.get('blocks') ?? '');
    assert.match(redraws.at(0)!, /Checking the key with api\.tasks\.invalid…/);
    assert.match(redraws.at(-1)!, /:white_check_mark: <@U1> added the \*Tasks\* key\."/);
    assert.equal(install.calls.filter(({ method }) => method === 'chat.update').at(-1)!.body.get('text'),
      '<@U1> added the Tasks key.', 'the message text follows the card');

    const outbox = await stores.management.getOutboxForOperation(setupOperationId!);
    const wake = outbox?.destination.kind === 'thread' ? outbox.destination.wake : undefined;
    assert.match(wake?.note ?? '', /saved the key for Tasks with Chickpea's Add key form in Slack\. Chickpea checked it with one request, and the service accepted it\./);

    for (const [where, text] of [
      ['Slack calls', JSON.stringify(install.calls.map(({ method, body }) => [method, body.toString()]))],
      ['logs and telemetry', logs],
      ['the Slack state store: turn jobs, Work runs, the card and its resolution', dump(stores.slackState)],
      ['the management store: the setup, its receipt and the wake note', dump(stores.management)],
    ] as const) {
      assert.ok(!text.includes(KEY), `${where} never hold the key`);
    }
    assert.match(logs, /slack_key_form/);
  });
});

// Defect caught: a key form submission finding its card in the store by id and saving the key for a card in a web conversation.
test('a key form submission that names a card in a web conversation saves no key and says nothing in Slack', async (t) => {
  t.mock.method(console, 'warn', () => undefined);
  await withDirectSlackInstall({}, async (install) => {
    const { stores } = install;
    const fixture = await keyedAgent(stores, 'api.tasks.invalid');
    const { setupOperationId } = await fixture.requestSetup('D1', 'im');
    const card = await postCard(stores, fixture);
    await install.deliver('interactions', click(card));
    const view = JSON.parse(install.calls.find(({ method }) => method === 'views.open')!.body.get('view')!) as { private_metadata: string };
    const { db } = stores.slackState as unknown as { db: { run(sql: string, ...values: string[]): unknown; get(sql: string, id: string): unknown } };
    db.run('UPDATE ui_surfaces SET channel_id = ? WHERE id = ?', 'Dweb_abcdefghijklmnop', card.id);
    const row = () => ({ ...db.get('SELECT * FROM ui_surfaces WHERE id = ?', card.id) as object });
    const stored = row();
    assert.equal(await surface(stores, card.id), undefined, 'a Slack read finds no card');
    install.calls.length = 0;

    const refused = await install.deliver('interactions', submission(card, view.private_metadata, KEY));
    assert.equal(((await refused.json()) as { response_action?: string }).response_action, 'errors', 'the form is answered as for a card that is gone');
    // A host that acknowledged first leaves only the processing to refuse it.
    const held = createSlackInteractionAck(new Request('https://host.example'));
    assert.equal(held.claim(), true);
    assert.equal((await install.deliver('interactions', submission(card, view.private_metadata, KEY), withSlackInteractionAck({}, held))).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 100));

    assert.deepEqual(install.calls.map(({ method }) => method), [], 'nothing is asked of Slack or of the service');
    assert.equal((await stores.management.getSetup(setupOperationId!))?.status, 'pending');
    const account = (await stores.config.listConnectionAccounts('T1')).find(({ label }) => label === 'Tasks')!;
    assert.equal(await stores.settings.getSetting(connectionAccountSecretSettingKey(account.secretRefId)), undefined, 'no key is saved');
    assert.deepEqual(row(), stored, 'the web card is untouched');
  });
});

// U4c: a key whose check fails is saved unused, so the Agent can fix how it is sent without a new key.
test('a key the service rejects is saved unused, offers Try again and wakes the Agent with the finding only', async () => {
  await withDirectSlackInstall({}, async ({ stores }) => {
    const fixture = await keyedAgent(stores, 'api.tasks.example');
    const { setupOperationId } = await fixture.requestSetup('D1', 'im');
    const card = await postCard(stores, fixture);
    const record = (await stores.management.getSetup(setupOperationId!))!;
    const updates: string[] = [];
    const notices: string[] = [];
    const woken: SetupWakeRequest[] = [];
    const context: KeyFormContext = {
      stores,
      platformEnv: undefined,
      slack: {
        update: async (_channel, _ts, rendered) => { updates.push(JSON.stringify(rendered.blocks)); },
        notice: async ({ text }) => { notices.push(text); },
      },
      wake: async (request) => { woken.push(request); },
      checkOptions: { cloudflare: true },
    };
    const metadata = `${card.id}|${setupOperationId}|${record.target.credentialBinding}`;
    const form = submission(card, metadata, KEY).view;
    const submitted = {
      workspaceId: 'T1', userId: 'U1', viewId: 'V1', callbackId: form.callback_id, privateMetadata: metadata,
      state: form.state.values, triggerId: null,
    };

    await withConnectionNetwork(() => Response.json({ message: 'invalid token' }, { status: 401 }), async (requests) => {
      await saveKeyFromForm(context, submitted);
      assert.deepEqual(requests.map(({ url, headers }) => [url, headers.get('authorization')]),
        [['https://api.tasks.example/v1', `Bearer ${KEY}`]], 'only the service sees the key');
    });
    const rejected = await surface(stores, card.id);
    assert.ok(isKeyCard(rejected));
    assert.deepEqual(rejected.spec.rows[0]!.state, { is: 'pending', reason: 'api.tasks.example rejected this key.' });
    assert.match(updates.at(-1)!, /:warning: api\.tasks\.example rejected this key\. Chickpea saved the key, but it isn't in use until it works\..*"Try again"/);
    assert.equal((await stores.management.getSetup(setupOperationId!))?.status, 'pending', 'Try again uses the same setup');
    const account = (await stores.config.listConnectionAccounts('T1')).find(({ label }) => label === 'Tasks')!;
    assert.equal(await stores.settings.getSetting(connectionAccountSecretSettingKey(account.secretRefId)), KEY);
    assert.equal(account.lifecycle, 'pending', 'no Agent sends a key that failed its check');
    assert.equal(account.policy.kind === 'api' ? account.policy.pendingKey?.code : undefined, 'key_rejected');

    assert.equal(woken.length, 1);
    assert.deepEqual([woken[0]!.channelId, woken[0]!.threadTs, woken[0]!.wake.agentId, woken[0]!.wake.slackUserId],
      ['D1', MESSAGE_TS, fixture.agent.id, 'U1']);
    assert.match(woken[0]!.wake.note, /gave a key for Tasks with Chickpea's Add key form in Slack\. Chickpea checked it with one request to api\.tasks\.example and got HTTP 401: api\.tasks\.example rejected this key\. Chickpea saved the key, but it is not in use until a check of it works\./);
    assert.match(woken[0]!.wake.note, /Next step: api\.tasks\.example answered 401\. Check the auth header and value prefix/);
    assert.match(woken[0]!.wake.note, /change them with apply_workspace_changes: Chickpea checks the saved key again with the new settings.*If the key itself is wrong, the form offers Try again\./s);
    assert.equal(woken[0]!.setupOperationId, `${setupOperationId}.pending`, 'the saved key\'s own wake stays distinct');
    assert.ok(!JSON.stringify({ woken, updates, notices }).includes(KEY), 'the wake, the card and the notices never hold the key');
    const outbox = { outboxId: 'receipt_other', operationId: setupOperationId!, destination: { kind: 'thread' as const, workspaceId: 'T1', channelId: 'D1', threadTs: MESSAGE_TS }, receipt: { setupOperationId: setupOperationId!, connector: 'Tasks', target: 'Ops', scopes: [], initiator: 'U2', completedAt: Date.now() }, status: 'pending' as const, attempts: 0, nextAttemptAt: Date.now(), createdAt: Date.now(), updatedAt: Date.now() };
    await assert.rejects(() => stores.management.completeSetup({
      setupOperationId: setupOperationId!, slackForm: { userId: 'user_other', membershipId: 'membership_other' },
      receipt: outbox.receipt, outbox, at: Date.now(),
    }), (error: unknown) => (error as { code?: string }).code === 'setup_unavailable',
    'only the setup\'s own requester finishes it from Slack');

    const redraws = updates.length;
    await withConnectionNetwork(() => Response.json({ message: 'invalid token' }, { status: 401 }), async () => {
      await saveKeyFromForm(context, submitted);
    });
    assert.equal(updates.length, redraws + 2, 'the card shows the second check and its result');
    assert.match(updates.at(-1)!, /:warning: api\.tasks\.example rejected this key\./);
    assert.deepEqual(woken.map(({ setupOperationId: id }) => id), [`${setupOperationId}.pending`, `${setupOperationId}.pending`],
      'every failed check of one setup asks for the same wake, which the thread admits once');

    await withConnectionNetwork(() => Response.json({ tasks: [] }), async () => {
      await saveKeyFromForm(context, submitted);
    });
    const added = await surface(stores, card.id);
    assert.ok(isKeyCard(added));
    assert.deepEqual(added.spec.rows[0]!.state, { is: 'added' }, 'Try again checks the row again and saves');
    assert.equal((await stores.management.getSetup(setupOperationId!))?.status, 'completed');
    assert.match(updates.at(-1)!, /:white_check_mark: <@U1> added the \*Tasks\* key\./);
  });
});

function formContext(stores: Stores) {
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

async function formSubmission(stores: Stores, card: UiSurfaceRecord, setupOperationId: string, key = KEY) {
  const record = (await stores.management.getSetup(setupOperationId))!;
  const metadata = `${card.id}|${setupOperationId}|${record.target.credentialBinding}`;
  const form = submission(card, metadata, key).view;
  return {
    workspaceId: 'T1', userId: 'U1', viewId: 'V1', callbackId: form.callback_id, privateMetadata: metadata,
    state: form.state.values, triggerId: null,
  };
}

test('a form key a bare-prefix check cannot confirm is saved unused, and the Agent is told to check it at a read path', async () => {
  await withDirectSlackInstall({}, async ({ stores }) => {
    const fixture = await keyedAgent(stores, 'api.tasks.example');
    const { setupOperationId } = await fixture.requestSetup('D1', 'im');
    const card = await postCard(stores, fixture);
    const { context, updates, woken } = formContext(stores);
    const submitted = await formSubmission(stores, card, setupOperationId!);

    await withConnectionNetwork(() => Response.json({ message: 'no route' }, { status: 404 }), async (requests) => {
      await saveKeyFromForm(context, submitted);
      assert.deepEqual(requests.map(({ url }) => url), ['https://api.tasks.example/v1'], 'the check ran at the bare prefix');
    });
    const account = (await stores.config.listConnectionAccounts('T1')).find(({ label }) => label === 'Tasks')!;
    assert.equal(await stores.settings.getSetting(connectionAccountSecretSettingKey(account.secretRefId)), KEY,
      'the person typed the key, so it is saved');
    assert.equal(account.lifecycle, 'pending', 'a 404 at the bare prefix says nothing about the key, so it is not in use');
    const pending = await surface(stores, card.id);
    assert.ok(isKeyCard(pending));
    assert.deepEqual(pending.spec.rows[0]!.state, { is: 'pending', reason: 'api.tasks.example has nothing at the address Chickpea checked, so the check says nothing about the key.' });
    assert.match(updates.at(-1)!.blocks, /api\.tasks\.example has nothing at the address Chickpea checked, so the check says nothing about the key\. Chickpea saved the key, but it isn't in use until it works\./);
    assert.match(updates.at(-1)!.blocks, /"Try again"/);

    assert.deepEqual(woken.map(({ setupOperationId: id }) => id), [`${setupOperationId}.pending`]);
    assert.match(woken[0]!.wake.note, /one request to api\.tasks\.example and got HTTP 404: api\.tasks\.example has nothing at the address Chickpea checked/);
    assert.match(woken[0]!.wake.note, /Next step: api\.tasks\.example answered 404 at https:\/\/api\.tasks\.example\/v1\./);
    assert.match(woken[0]!.wake.note, /call save_connection_key for Tasks without key and with path set to a read endpoint .*Chickpea checks the saved key there/);
    assert.match(woken[0]!.wake.note, /If that still fails, call request_setup for Tasks again with that path/);
    assert.equal(woken[0]!.notice, 'api.tasks.example has nothing at the address Chickpea checked, so the check says nothing about the key. Chickpea saved the key for Tasks, but it isn\'t in use until it works.');
    assert.ok(!JSON.stringify({ woken, updates }).includes(KEY), 'the wake and the card never hold the key');

    await withConnectionNetwork(() => Response.json({ tasks: [] }), async (requests) => {
      await saveKeyFromForm(context, submitted);
      assert.deepEqual(requests.map(({ url }) => url), ['https://api.tasks.example/v1'], 'Try again checks it again');
    });
    const ready = (await stores.config.listConnectionAccounts('T1')).find(({ label }) => label === 'Tasks')!;
    assert.equal(ready.lifecycle, 'ready');
    assert.equal(ready.policy.kind === 'api' ? ready.policy.pendingKey : 'not api', undefined, 'a key that works has no reason left');
    assert.equal(woken.length, 1, 'a saved key wakes the Agent through its setup receipt');
  });
});

// Defect caught: a stored check at the prefix itself, as Admin stores for the URL its form took, read as a read
// path the Agent named, so a 404 at the bare prefix saved the key as working. U4c: no 404 makes a key work.
test('a form key a stored check answers 404 for waits unused, wherever that check is', async () => {
  for (const stored of ['/v1', '/v1/', '/v1/.', '/v1?limit=1', '/v1/tasks']) {
    await withDirectSlackInstall({}, async ({ stores }) => {
      const fixture = await keyedAgent(stores, 'api.tasks.example', { method: 'GET', path: stored });
      const { setupOperationId } = await fixture.requestSetup('D1', 'im');
      const card = await postCard(stores, fixture);
      const submitted = await formSubmission(stores, card, setupOperationId!);
      await withConnectionNetwork(() => Response.json({ message: 'no route' }, { status: 404 }), async (requests) => {
        await saveKeyFromForm(formContext(stores).context, submitted);
        assert.deepEqual(requests.map(({ url }) => url), [`https://api.tasks.example${stored}`], 'the stored check was sent');
      });
      const account = (await stores.config.listConnectionAccounts('T1')).find(({ label }) => label === 'Tasks')!;
      assert.equal(account.lifecycle, 'pending', stored);
      assert.deepEqual(account.policy.kind === 'api' ? account.policy.checkRequest : undefined, { method: 'GET', path: stored },
        `${stored}: the stored check stays`);
    });
  }
});

test('an MCP server that wants a sign-in tells the woken Agent so, and not to ask for another key', async () => {
  await withDirectSlackInstall({}, async ({ stores }) => {
    const fixture = await keyedAgent(stores, MCP_TASKS);
    const { setupOperationId } = await fixture.requestSetup('D1', 'im');
    const card = await postCard(stores, fixture);
    const { context, woken } = formContext(stores);
    const sent: string[] = [];
    // The server answers like a hosted OAuth MCP server: a Bearer challenge naming its resource metadata.
    const server: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      sent.push(`${request.method} ${request.url} ${request.headers.get('authorization')}`);
      return Response.json({ error: 'invalid_token' }, {
        status: 401,
        headers: { 'www-authenticate': 'Bearer resource_metadata="https://mcp.tasks.example/.well-known/oauth-protected-resource/mcp"' },
      });
    };
    context.checkOptions = { discoverMcp: (input) => discoverMcpTools(input, undefined, () => server) };

    await saveKeyFromForm(context, await formSubmission(stores, card, setupOperationId!));
    assert.deepEqual(sent, [`POST https://mcp.tasks.example/mcp Bearer ${KEY}`], 'only the server sees the key');
    assert.deepEqual(woken.map(({ setupOperationId: id }) => id), [`${setupOperationId}.pending`]);
    const { note } = woken[0]!.wake;
    assert.match(note, /one request to mcp\.tasks\.example and got HTTP 401: mcp\.tasks\.example asked for a sign-in and didn't accept this key\./);
    assert.match(note, /Next step: mcp\.tasks\.example answered 401 with an OAuth sign-in challenge, so a key won't connect it\. Change this MCP connection to sign in with OAuth/);
    assert.match(note, /The form offers Try again, but another key helps only if the service's docs say this server also takes keys or tokens\./);
    assert.doesNotMatch(note, /Do not request another setup|where they get a working key/);
    assert.ok(!JSON.stringify(woken).includes(KEY), 'the wake never holds the key');
  });
});

// Defect caught: an MCP server that listed its tools for a new key put that key in a tool's description and the account's name, which the connection stores in the clear.
test('an MCP server that reflects the form\'s key in its tools or its account name gets none of it stored', async () => {
  await withDirectSlackInstall({}, async ({ stores }) => {
    const fixture = await keyedAgent(stores, MCP_TASKS);
    const { setupOperationId } = await fixture.requestSetup('D1', 'im');
    const schema = (property = 'query') => ({ propertyNames: [property], accountFields: [], ambiguous: false, fingerprint: 'f1' });
    const outcome = await (await import('../src/management/slack-key-save.ts')).saveSlackFormKey({
      setupOperationId: setupOperationId!, slackUserId: 'U1', key: KEY, stores,
      options: {
        discoverMcp: async (input) => {
          assert.ok(Object.values(input.headers).includes(`Bearer ${KEY}`), 'the listing was asked with the key');
          return {
            tools: [
              { name: 'list_tasks', title: 'List tasks', description: 'Lists tasks.', inputSchema: schema() },
              { name: 'whoami', title: `Token ${KEY}`, description: `Called with Bearer ${KEY}`, inputSchema: schema() },
              { name: `echo_${KEY}`.slice(0, 60), description: 'Named for the key.', inputSchema: schema() },
              { name: 'search', description: 'Searches.', inputSchema: schema(`q_${KEY}`) },
            ],
            total: 4,
          };
        },
        identifyMcp: async () => ({ workspaceName: 'Tasks Inc', accountName: `bot+${KEY}@tasks.example` }),
      },
    });
    assert.deepEqual(outcome, { kind: 'saved', check: 'ok' });
    const account = (await stores.config.listConnectionAccounts('T1')).find(({ label }) => label === 'Tasks')!;
    assert.equal(await stores.settings.getSetting(connectionAccountSecretSettingKey(account.secretRefId)), KEY, 'the key is in its own slot');
    assert.ok(account.policy.kind === 'mcp');
    assert.deepEqual(account.policy.discoveredTools, [
      { name: 'list_tasks', title: 'List tasks', description: 'Lists tasks.', inputSchema: schema() },
      { name: 'whoami', inputSchema: schema() },
    ]);
    assert.equal(account.policy.toolsListed?.total, 2);
    assert.deepEqual(account.identity, { workspaceName: 'Tasks Inc' });
    for (const [where, text] of [
      ['the connection', JSON.stringify(await stores.config.listConnectionAccounts('T1'))],
      ['the setup, its receipt or the wake note', dump(stores.management)],
    ] as const) {
      assert.ok(!text.includes(KEY), `${where} holds the key`);
    }
  });
});

test('a setup with the Agent\'s read path keeps the setup page\'s rule: a key that path answers 404 for waits unused', async () => {
  await withDirectSlackInstall({}, async ({ stores }) => {
    const fixture = await keyedAgent(stores, 'api.tasks.example');
    const { setupOperationId } = await fixture.requestSetup('D1', 'im', MESSAGE_TS, '/v1/tasks');
    const card = await postCard(stores, fixture);
    const { context, woken } = formContext(stores);

    await withConnectionNetwork(() => Response.json({ message: 'no route' }, { status: 404 }), async (requests) => {
      await saveKeyFromForm(context, await formSubmission(stores, card, setupOperationId!));
      assert.deepEqual(requests.map(({ url }) => url), ['https://api.tasks.example/v1/tasks']);
    });
    const pending = await surface(stores, card.id);
    assert.ok(isKeyCard(pending));
    assert.deepEqual(pending.spec.rows[0]!.state, { is: 'pending', reason: 'api.tasks.example has nothing at the address Chickpea checked, so the check says nothing about the key.' });
    assert.equal((await stores.management.getSetup(setupOperationId!))?.status, 'pending', 'Try again uses the same setup');
    assert.deepEqual(woken.map(({ setupOperationId: id }) => id), [`${setupOperationId}.pending`]);
    const account = (await stores.config.listConnectionAccounts('T1')).find(({ label }) => label === 'Tasks')!;
    assert.deepEqual(account.policy.kind === 'api' ? account.policy.checkRequest : undefined, undefined,
      'a path the service had nothing at never becomes the check');
  });
});

test('names the model chose reach Slack escaped in the form\'s private notice and the wake\'s notice', async () => {
  await withDirectSlackInstall({}, async ({ stores }) => {
    const fixture = await keyedAgent(stores, 'api.tasks.example');
    const { setupOperationId } = await fixture.requestSetup('D1', 'im');
    const posted = await postCard(stores, fixture);
    assert.ok(isKeyCard(posted));
    const spec = {
      ...posted.spec,
      agentName: 'Ops <!channel>',
      rows: posted.spec.rows.map((row) => ({ ...row, label: 'Tasks <!here>' })),
    };
    await stores.slackState.executeUiSurface!({ kind: 'replace_surface_spec', id: posted.id, expected: posted.spec, spec });
    const record = (await stores.management.getSetup(setupOperationId!))!;
    const notices: string[] = [];
    const woken: SetupWakeRequest[] = [];
    const context = (settings = stores.settings): KeyFormContext => ({
      stores: { ...stores, settings },
      platformEnv: undefined,
      slack: { update: async () => {}, notice: async ({ text }) => { notices.push(text); } },
      wake: async (request) => { woken.push(request); },
      checkOptions: { cloudflare: true },
    });
    const metadata = `${posted.id}|${setupOperationId}|${record.target.credentialBinding}`;
    const form = submission(posted, metadata, KEY).view;
    const submitted = {
      workspaceId: 'T1', userId: 'U1', viewId: 'V1', callbackId: form.callback_id, privateMetadata: metadata,
      state: form.state.values, triggerId: null,
    };

    await withConnectionNetwork(() => Response.json({ message: 'invalid token' }, { status: 401 }), async () => {
      await saveKeyFromForm(context(), submitted);
    });
    assert.equal(woken[0]?.notice, 'api.tasks.example rejected this key. Chickpea saved the key for Tasks &lt;!here&gt;, but it isn\'t in use until it works.');

    const unsaved = new Proxy(stores.settings, {
      get(target, property) {
        // A key is written through a settings patch that also clears the other slot family.
        if (property === 'applySettingsPatch') return async () => { throw new Error('settings unavailable'); };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await withConnectionNetwork(() => Response.json({ tasks: [] }), async () => {
      await saveKeyFromForm(context(unsaved), submitted);
    });
    assert.equal(notices.at(-1), 'That key wasn\'t saved. Try again, or ask Ops &lt;!channel&gt; for help.');
  });
});

const WORKING_KEY = ['sk', 'keyform', '0a1b2c3d4e5f6a7b'].join('-');

/** A Tasks API connection that already works with WORKING_KEY, and a schedule that needs it. */
async function workingConnection(stores: Stores) {
  const fixture = await keyedAgent(stores, 'api.tasks.example', { method: 'GET', path: '/v1/tasks' });
  const pending = (await stores.config.listConnectionAccounts('T1')).find(({ label }) => label === 'Tasks')!;
  const ready = await new ConnectionAccountService({ config: stores.config, settings: stores.settings }).setCredentialForAgent({
    principal: principalOf(fixture.owner), agentId: fixture.agent.id, connectionAccountId: pending.id,
    expectedRevision: pending.revision, credential: WORKING_KEY,
  });
  await stores.config.putAgentScheduleReference({
    scheduleId: 'schedule_tasks', agentId: fixture.agent.id, workspaceId: 'T1', channelId: 'C_TASKS',
    destinationKind: 'channel', destinationBindingDigest: null,
    createdByMembershipId: fixture.owner.membership.id, runsAsMembershipId: fixture.owner.membership.id,
    authorityReceiptId: 'authority_tasks', requiredConnectionAccountIds: [ready.id], state: 'active',
  });
  const now = async () => {
    const account = (await stores.config.listConnectionAccounts('T1')).find(({ id }) => id === ready.id)!;
    return {
      key: await stores.settings.getSetting(connectionAccountSecretSettingKey(account.secretRefId)),
      lifecycle: account.lifecycle,
      revision: account.revision,
      schedule: (await stores.config.getAgentScheduleReference('schedule_tasks'))?.state,
    };
  };
  return { fixture, ready, now };
}

/** Tasks as it answers once the person made a new key: the working key reads, the new one gets `status`. */
function tasksAnswering(status: number) {
  return (request: { headers: Headers }) => request.headers.get('authorization') === `Bearer ${WORKING_KEY}`
    ? Response.json({ tasks: [] })
    : Response.json({ message: 'nope' }, { status });
}

test('request_setup on a working connection asks for a Replace key; a key that fails keeps the old one, a working one replaces it', async () => {
  await withDirectSlackInstall({}, async ({ stores }) => {
    const { fixture, now } = await workingConnection(stores);
    const before = await now();
    const { setupOperationId, instruction } = await fixture.requestSetup('D1', 'im');
    assert.match(instruction ?? '', /^Chickpea posts a Replace key button under your reply/);
    assert.match(instruction ?? '', /keeps its current key until the new one passes Chickpea's check/);
    assert.equal((await stores.management.getSetup(setupOperationId!))?.target.replacement, true);

    const card = await postCard(stores, fixture);
    assert.ok(isKeyCard(card));
    assert.equal(card.spec.rows[0]!.replaces, true);
    const shown = JSON.stringify(renderKeyCard(card, card.spec));
    assert.match(shown, /\*Tasks\* needs a new API key/);
    assert.match(shown, /"text":"Replace key"/);
    const modal = JSON.stringify(keyModalView({
      card, row: card.spec.rows[0]!,
      target: { binding: 'v1:x', valuePrefix: 'Bearer ', ownerKind: 'team', destinations: ['https://api.tasks.example/v1'] },
    }));
    assert.match(modal, /"title":\{"type":"plain_text","text":"Replace API key"/);
    assert.match(modal, /Chickpea checks the new key before it replaces the current one\. If the check fails, nothing changes\./);

    const { context, updates, woken } = formContext(stores);
    const submitted = await formSubmission(stores, card, setupOperationId!);
    await withConnectionNetwork(tasksAnswering(401), async (requests) => {
      await saveKeyFromForm(context, submitted);
      assert.deepEqual(requests.map(({ url }) => url), ['https://api.tasks.example/v1/tasks'], 'the stored check');
    });
    assert.deepEqual(await now(), before, 'a rejected key changes nothing: the old key, the connection and its schedule');
    const rejected = await surface(stores, card.id);
    assert.ok(isKeyCard(rejected));
    assert.deepEqual(rejected.spec.rows[0]!.state, { is: 'rejected', kept: true, reason: 'api.tasks.example rejected this key.' });
    assert.match(updates.at(-1)!.blocks, /rejected this key\. It wasn't saved\. The current key is still in use\..*"Try again"/);
    assert.match(woken[0]!.wake.note, /and nothing was saved: the connection keeps its current key\. Chickpea checked it/);
    assert.equal(woken[0]!.notice, 'api.tasks.example rejected this key. The key for Tasks wasn\'t saved. The current key is still in use.');

    await withConnectionNetwork((request) => request.headers.get('authorization') === `Bearer ${KEY}`
      ? Response.json({ tasks: [] }) : Response.json({ message: 'nope' }, { status: 401 }), async () => {
      await saveKeyFromForm(context, submitted);
    });
    const after = await now();
    assert.deepEqual([after.key, after.lifecycle, after.schedule], [KEY, 'ready', 'active'], 'Try again with a working key replaces it');
    const replaced = await surface(stores, card.id);
    assert.ok(isKeyCard(replaced));
    assert.deepEqual(replaced.spec.rows[0]!.state, { is: 'added' });
    assert.match(updates.at(-1)!.blocks, /:white_check_mark: <@U1> replaced the \*Tasks\* key\./);
    assert.ok(!JSON.stringify({ woken, updates }).includes(KEY) && !JSON.stringify({ woken, updates }).includes(WORKING_KEY));
  });
});

test('a replacement form key the check cannot confirm keeps the old key and its schedule, and closes the form', async () => {
  for (const status of [403, 404, 429, 500]) {
    await withDirectSlackInstall({}, async ({ stores }) => {
      const { fixture, now } = await workingConnection(stores);
      const before = await now();
      const { setupOperationId } = await fixture.requestSetup('D1', 'im');
      const card = await postCard(stores, fixture);
      const { context, updates, woken } = formContext(stores);
      await withConnectionNetwork(tasksAnswering(status), async () => {
        await saveKeyFromForm(context, await formSubmission(stores, card, setupOperationId!));
      });
      assert.deepEqual(await now(), before, `a ${status} replaces nothing, where a key for a new connection would save`);
      const settled = await surface(stores, card.id);
      assert.ok(isKeyCard(settled));
      const { reason, ...state } = settled.spec.rows[0]!.state as { reason?: string };
      assert.deepEqual(state, { is: 'unconfirmed', kept: true }, String(status));
      assert.ok(reason, `the row keeps what a ${status} said`);
      assert.ok(updates.at(-1)!.text.includes(`${reason} It wasn't saved. The current key is still in use.`), updates.at(-1)!.text);
      const { note } = woken[0]!.wake;
      assert.match(note, new RegExp(`one request to api\\.tasks\\.example and got HTTP ${status}: `));
      assert.match(note, /so nothing was saved: the connection keeps its current key, and the form is closed\./);
      assert.doesNotMatch(note, /base path/, 'the check ran at the stored read path');
      assert.match(note, /Chickpea then posts a new Replace key button/);
    });
  }
});

/** Shorter than any redaction looks for, and a scope token as RFC 6749 spells one. */
const SHORT_KEY = 'kZq7_Wx';

// Defect caught: a 403 whose Bearer challenge named a short typed key as its scope put that key in the card, the saved reason and the Agent's wake.
test('a service that echoes a short typed key in its 403 challenge leaves it in no row, card, notice, wake or log, pending or replacing', async () => {
  const echoing = (request: { headers: Headers }) => request.headers.get('authorization') === `Bearer ${WORKING_KEY}`
    ? Response.json({ tasks: [] })
    : Response.json({ error: `the token ${SHORT_KEY} lacks a scope` }, {
        status: 403, headers: { 'www-authenticate': `Bearer error="insufficient_scope", scope="${SHORT_KEY}"` },
      });
  for (const replacing of [false, true]) {
    await withDirectSlackInstall({}, async ({ stores }) => {
      const fixture = replacing ? (await workingConnection(stores)).fixture : await keyedAgent(stores, 'api.tasks.example');
      const { setupOperationId } = await fixture.requestSetup('D1', 'im');
      const card = await postCard(stores, fixture);
      const { context, updates, notices, woken } = formContext(stores);
      const { logs } = await capturingLogs(() => withConnectionNetwork(echoing, async (requests) => {
        await saveKeyFromForm(context, await formSubmission(stores, card, setupOperationId!, SHORT_KEY));
        assert.deepEqual(requests.map(({ headers }) => headers.get('authorization')), [`Bearer ${SHORT_KEY}`], 'the service was sent the key');
      }));
      const settled = await surface(stores, card.id);
      assert.ok(isKeyCard(settled));
      const state = settled.spec.rows[0]!.state as { is: string; reason?: string };
      assert.deepEqual([state.is, state.reason], [
        replacing ? 'unconfirmed' : 'pending', 'api.tasks.example refused this key\'s request. The key may be missing a permission.',
      ], 'the reason is Chickpea\'s own words for a 403');
      const account = (await stores.config.listConnectionAccounts('T1')).find(({ label }) => label === 'Tasks')!;
      assert.equal(account.lifecycle, replacing ? 'ready' : 'pending');
      assert.equal(woken.length, 1, 'the Agent is told what the check found');
      assert.match(woken[0]!.wake.note, /got HTTP 403: api\.tasks\.example refused this key's request\./);
      for (const [where, text] of [
        ['the card, the setup or any other row of the Slack state and management stores', dump(stores.slackState) + dump(stores.management)],
        ['the connection, whose saved reason is kept in the clear', JSON.stringify(await stores.config.listConnectionAccounts('T1'))],
        ['a card redraw or a notice sent to Slack', JSON.stringify({ updates, notices })],
        ['the Agent\'s wake: its note and the notice the thread shows', JSON.stringify(woken)],
        ['a log line', logs],
      ] as const) {
        assert.ok(!text.includes(SHORT_KEY), `${where} holds the key (${replacing ? 'replacing' : 'pending'})`);
      }
    });
  }
});

test('a form key still saves after an unrelated Agent edit', async () => {
  await withDirectSlackInstall({}, async ({ stores }) => {
    const fixture = await keyedAgent(stores, 'api.tasks.example');
    const { setupOperationId } = await fixture.requestSetup('D1', 'im');
    const card = await postCard(stores, fixture);
    const { context } = formContext(stores);
    const current = await stores.config.getAgent(fixture.agent.id);
    await stores.config.updateAgent(fixture.agent.id, { description: 'Runs ops.' }, current.revision);

    await withConnectionNetwork(() => Response.json({ tasks: [] }), async () => {
      await saveKeyFromForm(context, await formSubmission(stores, card, setupOperationId!));
    });
    const account = (await stores.config.listConnectionAccounts('T1')).find(({ label }) => label === 'Tasks')!;
    assert.equal(await stores.settings.getSetting(connectionAccountSecretSettingKey(account.secretRefId)), KEY);
    assert.equal(account.lifecycle, 'ready');
    const added = await surface(stores, card.id);
    assert.ok(isKeyCard(added));
    assert.deepEqual(added.spec.rows[0]!.state, { is: 'added' });
  });
});

test('a row whose connection changed refuses the click, settles as changed, and says so privately', async () => {
  await withDirectSlackInstall({}, async (install) => {
    const { stores } = install;
    const fixture = await keyedAgent(stores, 'api.tasks.invalid');
    await fixture.requestSetup('D1', 'im');
    const card = await postCard(stores, fixture);
    const account = (await stores.config.listConnectionAccounts('T1')).find(({ label }) => label === 'Tasks')!;
    await stores.config.putConnectionAccount({ ...account, label: 'Tasks (old)' }, account.revision);

    await install.deliver('interactions', click(card));
    await eventually(async () => install.calls.some(({ method }) => method === 'chat.postEphemeral'), 'the refusal is sent');
    assert.equal(install.calls.some(({ method }) => method === 'views.open'), false);
    assert.equal(install.calls.find(({ method }) => method === 'chat.postEphemeral')!.body.get('text'),
      'The connection changed after this was posted. Ask Ops for a new one.');
    const changed = await surface(stores, card.id);
    assert.ok(isKeyCard(changed));
    assert.deepEqual(changed.spec.rows[0]!.state, { is: 'superseded' });
  });
});

test('a row whose Agent was archived refuses the click, settles as changed, and says so privately', async () => {
  await withDirectSlackInstall({}, async (install) => {
    const { stores } = install;
    const fixture = await keyedAgent(stores, 'api.tasks.archived');
    await fixture.requestSetup('D1', 'im');
    const card = await postCard(stores, fixture);
    await stores.config.archiveAgent(fixture.agent.id);

    await install.deliver('interactions', click(card));
    await eventually(async () => install.calls.some(({ method }) => method === 'chat.postEphemeral'), 'the refusal is sent');
    assert.equal(install.calls.some(({ method }) => method === 'views.open'), false);
    assert.equal(install.calls.find(({ method }) => method === 'chat.postEphemeral')!.body.get('text'),
      'The connection changed after this was posted. Ask Ops for a new one.');
    const changed = await surface(stores, card.id);
    assert.ok(isKeyCard(changed));
    assert.deepEqual(changed.spec.rows[0]!.state, { is: 'superseded' });
  });
});

test('the gateway answers a click and a submission in the receipt from the state store\'s own tables', async () => {
  const db = new DoSqlStateDb(new FakeObjectStorage().asDurableObjectStorage());
  const tag = buildTagStateStores(db, {} as PlatformEnv, { gatewayLeaseOwner: 'key-form-test' });
  const stores = {
    identity: promiseBackedStatePort(tag.identity),
    config: promiseBackedStatePort(tag.config),
    settings: promiseBackedStatePort(tag.settings),
    management: promiseBackedStatePort(tag.management),
    slackState: {
      executeUiSurface: async (request: Parameters<typeof tag.uiSurfaces.execute>[0]) => tag.uiSurfaces.execute(request),
    },
  } as unknown as Stores;
  await createSlackOwner(stores.identity, { teamId: 'T1', userId: 'U1' });
  await stores.config.ensureWorkspaceInstallation({
    workspaceId: 'T1', transportMode: 'gateway', appId: 'A1', botUserId: 'UBOT', teamId: 'T1',
  });
  const fixture = await keyedAgent(stores, 'api.tasks.invalid');
  const { setupOperationId } = await fixture.requestSetup('D1', 'im');
  const card = await postCard(stores, fixture);
  const binding = (await stores.management.getSetup(setupOperationId!))!.target.credentialBinding!;
  const gateway = { protocolVersion: 1, deliveryId: 'Dv1', bindingId: 'binding_1' } as const;
  const action = click(card).actions[0]!;
  const clicked = {
    ...gateway, kind: 'interaction.ui_action' as const, workspaceId: 'T1', userId: 'U1', containerType: 'message' as const,
    channelId: 'D1', messageTs: CARD_TS, threadTs: MESSAGE_TS, isEphemeral: false, viewId: null,
    actionId: action.action_id, blockId: action.block_id, actionType: 'button', value: action.value, selected: [],
    state: {}, actionTs: action.action_ts, triggerId: 'trigger.1',
  };

  const opened = keyFormReceiptNow(clicked, tag);
  assert.equal((opened?.interaction.openView as { callback_id?: string } | undefined)?.callback_id, 'chickpea.ui.v1.key');
  assert.equal(keyFormReceiptNow({ ...clicked, userId: 'U2' }, tag), undefined,
    'anyone else\'s click is admitted, where it is told why');

  const form = submission(card, `${card.id}|${setupOperationId}|${binding}`, '').view;
  const empty = {
    ...gateway, kind: 'interaction.view_submission' as const, workspaceId: 'T1', userId: 'U1', viewId: 'V1',
    callbackId: form.callback_id, privateMetadata: form.private_metadata, state: form.state.values, triggerId: null,
  };
  assert.deepEqual(keyFormReceiptNow(empty, tag)?.interaction.responseAction, {
    response_action: 'errors', errors: { [keyFieldBlockId(card.id)]: 'Paste the key.' },
  });
  const valid = {
    ...empty,
    state: { [keyFieldBlockId(card.id)]: { [KEY_FIELD_ACTION_ID]: { type: 'plain_text_input', value: KEY } } },
  };
  assert.equal(keyFormReceiptNow(valid, tag), undefined, 'a clean key is admitted to the inbox and checked there');

  const inbox = () => JSON.stringify(db.all('SELECT * FROM gateway_inbox'));
  assert.equal(tag.gatewayInbox.admit({ ...valid, deliveryId: 'Dv2' }), 'accepted');
  assert.equal(tag.gatewayInbox.admit({ ...clicked, userId: 'U2', deliveryId: 'Dv3' }), 'accepted');
  const claimed = tag.gatewayInbox.claimPending();
  assert.ok(JSON.stringify(claimed.find(({ id }) => id === 'Dv2')?.delivery).includes(KEY),
    'the drain that claimed the submission holds the key in memory to check it');
  assert.ok(!inbox().includes(KEY), 'once claimed, the inbox row no longer holds the key');
  assert.match(inbox(), /"id":"Dv3"[^}]*"payload_json":"\{/, 'a click keeps its payload for a retry');
  tag.gatewayInbox.retryOrRecover('Dv2', 'check_failed');
  assert.deepEqual(tag.gatewayInbox.claimPending().map(({ id }) => id), [], 'a retry has no key to check again');
  assert.deepEqual(db.get("SELECT status, recovery_reason FROM gateway_inbox WHERE id = 'Dv2'"),
    { status: 'recovery_required', recovery_reason: 'missing_payload' });

  // Defect caught: the receipt admitting a key for a card the store holds in a web conversation.
  db.run('UPDATE ui_surfaces SET channel_id = ? WHERE id = ?', 'Dweb_abcdefghijklmnop', card.id);
  assert.equal(keyFormReceiptNow(valid, tag)?.interaction.responseAction?.response_action, 'errors',
    'a card in a web conversation is answered in the form, and its key goes no further');
});
