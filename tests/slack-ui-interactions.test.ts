import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createBrowserAction, getBrowserAction } from '../src/browser/actions.ts';
import {
  processGatewaySlackEnvelope,
  processGatewayUiAction,
  processGatewayViewSubmission,
} from '../src/channels/slack.ts';
import { closeNodeStateStores, resolveStores, type AppStores } from '../src/config/state-backend.ts';
import type { GatewayDeploymentClient } from '../src/slack/gateway/client.ts';
import type { GatewayUiActionDelivery, GatewayViewSubmissionDelivery } from '../src/slack/gateway/protocol.ts';
import type { TurnJob } from '../src/slack/turn-job-types.ts';
import { checkSlackBlocks } from '../src/slack/ui/block-kit-limits.ts';
import type { SlackUiStateValue } from '../src/slack/ui/interaction-payload.ts';
import { validatePresentCards, validateRequestForm } from '../src/slack/ui/presentation-tools.ts';
import { renderCards } from '../src/slack/ui/render-display.ts';
import { formFieldActionId, formFieldBlockId } from '../src/slack/ui/render-form.ts';
import { QUESTION_OTHER_CHOICE } from '../src/slack/ui/render-interactive.ts';
import {
  uiActionId,
  uiBlockId,
  uiSurfaceId,
  uiValue,
  type UiSurfaceRecord,
} from '../src/slack/ui/surface.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

const THREAD_TS = '3000.000100';
const CARD_TS = '3000.000300';

function member(id: string, patch: Record<string, unknown> = {}) {
  return {
    id, team_id: 'T1', name: id, deleted: false, is_bot: false, is_app_user: false,
    is_restricted: false, is_ultra_restricted: false, is_stranger: false, ...patch,
  };
}

interface Fixture {
  stores: AppStores;
  jobs: TurnJob[];
  calls: Array<{ operation: string; input: Record<string, unknown> }>;
  ownerMembershipId: string;
  surface(patch?: Partial<UiSurfaceRecord>): Promise<UiSurfaceRecord>;
  click(surfaceId: string, patch?: Partial<GatewayUiActionDelivery>): Promise<'accepted' | 'rejected'>;
  submit(surfaceId: string, patch?: Partial<GatewayViewSubmissionDelivery>): Promise<'accepted' | 'rejected'>;
  read(id: string): Promise<UiSurfaceRecord | undefined>;
  ephemerals(): string[];
  updates(): Array<Record<string, unknown>>;
  /** What conversations.replies returns for the Agent's thread. */
  thread: Array<Record<string, unknown>>;
  /** When set, Slack refuses every chat.update. */
  failUpdates: boolean;
  heldAction(scope?: { channelId: string; threadTs: string; agentId: string }): Promise<string>;
  message(envelope: Parameters<typeof processGatewaySlackEnvelope>[0]): Promise<void>;
}

async function withFixture(body: (f: Fixture) => Promise<void>): Promise<void> {
  const envKeys = ['TAG_DB_PATH', 'SLACK_STATE_DB_PATH', 'CHICKPEA_AUTH_DB_PATH'] as const;
  const previousEnv = envKeys.map((key) => process.env[key]);
  for (const key of envKeys) process.env[key] = ':memory:';
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  closeNodeStateStores();
  const stores = resolveStores();
  try {
    const owner = await createSlackOwner(stores.identity, { teamId: 'T1', userId: 'U1' });
    await stores.config.createAgent({
      id: 'agent_support', name: 'support', instructions: '', enabled: true, lifecycle: 'active',
      model: 'local-stub/ui-click',
      creatorMembershipId: owner.membership.id, editPolicy: 'creator_and_admins',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
      slackPresence: {
        requestedHandle: 'support', normalizedHandle: 'support', desiredState: 'active',
        health: 'healthy', userGroupId: 'SSUPPORT',
        avatar: { kind: 'generated', revision: 1, seed: 'support' },
      },
    });
    await stores.config.ensureWorkspaceInstallation({
      workspaceId: 'T1', transportMode: 'gateway', appId: 'A1', botUserId: 'UBOT',
      gatewayBindingId: 'binding1',
    });
    await stores.config.putChannel({ workspaceId: 'T1', channelId: 'C1', label: 'ops', lifecycle: 'active' }, 0);
    await stores.config.putAgentChannelGrant({
      workspaceId: 'T1', channelId: 'C1', agentId: 'agent_support', status: 'active',
      createdByMembershipId: owner.membership.id, channelLabel: 'ops', channelIsPrivate: false,
    }, 0, 'system');
    const channel = { id: 'C1', name: 'ops', is_channel: true, is_private: false, is_member: true, is_archived: false };
    const calls: Fixture['calls'] = [];
    const gateway = {
      workspaceId: 'T1',
      async loadBinding() { return { workspaceId: 'T1', appId: 'A1', botUserId: 'UBOT', bindingId: 'binding1' }; },
      async call(operation: string, input: Record<string, unknown>) {
        calls.push({ operation, input });
        if (operation === 'users.info') {
          const id = String(input.user);
          return { user: member(id, id === 'UGUEST' ? { is_restricted: true } : {}) };
        }
        if (operation === 'conversations.info') return { channel };
        if (operation === 'conversations.members') return { members: ['U1', 'U2', 'UGUEST', 'UBOT'] };
        if (operation === 'users.conversations') return { channels: [channel] };
        if (operation === 'conversations.replies') return { ok: true, messages: fixture.thread };
        if (operation === 'chat.update' && fixture.failUpdates) throw new Error('cant_update_message');
        if (operation.startsWith('chat.')) return { ok: true, ts: '3000.000900', channel: 'C1' };
        throw new Error(`Unexpected gateway operation: ${operation}`);
      },
    } as unknown as GatewayDeploymentClient;
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Cloudflare-Workers' } });
    const jobs: TurnJob[] = [];
    const execution = {
      stores,
      enqueueTurn: async (job: TurnJob) => { jobs.push(job); return { ok: true as const, value: null }; },
    };
    // The mention that opens the Agent's thread.
    assert.equal(await processGatewaySlackEnvelope({
      workspaceId: 'T1', eventId: 'Ev3000', eventTime: 3000,
      event: {
        type: 'message', channel: 'C1', channel_type: 'channel', user: 'U1', ts: THREAD_TS,
        text: '<!subteam^SSUPPORT|@support> Update my billing plan.',
      },
    }, undefined, gateway, execution), 'accepted');
    assert.equal(jobs.length, 1);
    const turnJobId = jobs[0]!.id;
    let actions = 0;

    const execute = stores.slackState.executeUiSurface!;
    const fixture: Fixture = {
      stores,
      jobs,
      calls,
      ownerMembershipId: owner.membership.id,
      async message(envelope) {
        assert.equal(await processGatewaySlackEnvelope(envelope, undefined, gateway, execution), 'accepted');
      },
      async heldAction(scope = { channelId: 'C1', threadTs: THREAD_TS, agentId: 'agent_support' }) {
        const held = await createBrowserAction(stores.settings, {
          workspaceId: 'T1', ...scope,
          actorSlackUserId: 'U1', actorMembershipId: owner.membership.id,
          loginId: `wl_${'a'.repeat(32)}`, host: 'billing.example.com', url: 'https://billing.example.com/plan',
          title: 'Plan', ref: 'e3', role: 'button', name: 'Confirm change', occurrence: 0, action: 'click',
          description: 'click "Confirm change"',
        });
        return held.id;
      },
      async surface(patch = {}) {
        const now = Date.now();
        const browserActionId = patch.spec?.kind === 'approval' && patch.spec.approval === 'browser_step'
          ? patch.spec.browserActionId
          : await fixture.heldAction();
        const record: UiSurfaceRecord = {
          id: uiSurfaceId(turnJobId, `host-approval:${actions += 1}`),
          namespace: 'host',
          workspaceId: 'T1', channelId: 'C1', threadTs: THREAD_TS, conversationThreadTs: THREAD_TS,
          conversationKind: 'channel', agentId: 'agent_support', turnJobId, requesterUserId: 'U1',
          spec: { kind: 'approval', approval: 'browser_step', browserActionId, description: 'click "Confirm change"', host: 'billing.example.com' },
          status: 'open', messageTs: CARD_TS,
          createdAt: now, updatedAt: now, expiresAt: now + 60_000,
          ...patch,
        };
        const stored = await execute({ kind: 'put_surface', record });
        assert.equal(stored.kind, 'surface');
        return (stored as { surface: UiSurfaceRecord }).surface;
      },
      async click(surfaceId, patch = {}) {
        return processGatewayUiAction({
          protocolVersion: 1, kind: 'interaction.ui_action', deliveryId: `ui:${surfaceId}:${patch.actionTs ?? ''}`,
          bindingId: 'binding1', workspaceId: 'T1', userId: 'U1', containerType: 'message',
          channelId: 'C1', messageTs: CARD_TS, threadTs: THREAD_TS, isEphemeral: false, viewId: null,
          actionId: uiActionId('host', 'approval', 0), blockId: uiBlockId('host', surfaceId, 1),
          actionType: 'button', value: uiValue(surfaceId, 0), selected: [], state: {},
          actionTs: '3001.123456', triggerId: 'trigger1',
          ...patch,
        }, undefined, gateway, execution);
      },
      async submit(surfaceId, patch = {}) {
        return processGatewayViewSubmission({
          protocolVersion: 1, kind: 'interaction.view_submission', deliveryId: `view:${surfaceId}`,
          bindingId: 'binding1', workspaceId: 'T1', userId: 'U1', viewId: 'V1',
          callbackId: 'chickpea.ui.v1.form', privateMetadata: surfaceId, state: {}, triggerId: null,
          ...patch,
        }, undefined, gateway, execution);
      },
      async read(id) {
        const response = await execute({ kind: 'get_surface', id });
        return response.kind === 'surface' ? response.surface ?? undefined : undefined;
      },
      ephemerals: () => calls.filter(({ operation }) => operation === 'chat.postEphemeral')
        .map(({ input }) => String(input.text)),
      updates: () => calls.filter(({ operation }) => operation === 'chat.update').map(({ input }) => input),
      thread: [],
      failUpdates: false,
    };
    await body(fixture);
  } finally {
    if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator);
    else Reflect.deleteProperty(globalThis, 'navigator');
    closeNodeStateStores();
    envKeys.forEach((key, index) => {
      if (previousEnv[index] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[index];
    });
  }
}

function hasActions(update: Record<string, unknown>): boolean {
  return (update.blocks as Array<{ type: string }>).some((block) => block.type === 'actions');
}

test('Approve step click passes admission, stamps the held step, and redraws from stored state', async () => withFixture(async (f) => {
  const surface = await f.surface();
  const actionId = (surface.spec as { browserActionId: string }).browserActionId;
  assert.equal(await f.click(surface.id), 'accepted');

  assert.equal(f.jobs.length, 2);
  const turn = f.jobs[1]!.turn;
  assert.equal(turn.userId, 'U1');
  assert.equal(turn.approvedBrowserActionId, actionId);
  assert.deepEqual(turn.uiResponse, { surfaceId: surface.id, namespace: 'host', kind: 'approval', choice: 0 });
  assert.equal(turn.threadTs, THREAD_TS);
  assert.equal(turn.messageTs, '3001.123456');
  assert.match(turn.text, /^Approved the browser step with the Approve step button/);
  assert.equal(turn.managementApprovalProposalId, undefined);

  const stored = await f.read(surface.id);
  assert.equal(stored?.status, 'resolved');
  assert.equal(stored?.resolution?.byUserId, 'U1');
  assert.equal(stored?.resolution?.choice, 0);
  assert.equal((await getBrowserAction(f.stores.settings, actionId))?.status, 'approved');

  const update = f.updates().at(-1)!;
  assert.equal(update.ts, CARD_TS);
  assert.equal(hasActions(update), false);
  assert.match(JSON.stringify(update.blocks), /Approved by <@U1>/);
  assert.deepEqual(f.ephemerals(), []);
}));

test('Stop click spends the held step without stamping an approval', async () => withFixture(async (f) => {
  const surface = await f.surface();
  const actionId = (surface.spec as { browserActionId: string }).browserActionId;
  assert.equal(await f.click(surface.id, {
    actionId: uiActionId('host', 'approval', 1), value: uiValue(surface.id, 1),
  }), 'accepted');
  const turn = f.jobs[1]!.turn;
  assert.equal(turn.approvedBrowserActionId, undefined);
  assert.equal(turn.uiResponse?.choice, 1);
  assert.match(turn.text, /Stopped the browser step/);
  assert.equal((await getBrowserAction(f.stores.settings, actionId))?.status, 'consumed');
  assert.match(JSON.stringify(f.updates().at(-1)!.blocks), /Stopped by <@U1>/);
}));

test('a typed "stop" in the thread spends the step and retires its card as a typed answer', async () => withFixture(async (f) => {
  const surface = await f.surface();
  const actionId = (surface.spec as { browserActionId: string }).browserActionId;
  await f.message({
    workspaceId: 'T1', eventId: 'EvStop', eventTime: 3002,
    event: { type: 'message' as const, channel: 'C1', channel_type: 'channel', user: 'U1', ts: '3002.000100', thread_ts: THREAD_TS, text: 'stop' },
  });
  assert.equal(f.jobs.length, 2);
  assert.equal(f.jobs[1]!.turn.approvedBrowserActionId, undefined);
  assert.equal((await getBrowserAction(f.stores.settings, actionId))?.status, 'consumed');
  const stored = await f.read(surface.id);
  assert.equal(stored?.status, 'resolved');
  assert.equal(stored?.resolution?.choice, 1);
  assert.equal(stored?.resolution?.typed, true);
  const update = f.updates().at(-1)!;
  assert.equal(update.ts, CARD_TS);
  assert.equal(hasActions(update), false);
  assert.match(JSON.stringify(update.blocks), /Stopped by <@U1> \(typed reply\)/);
  // A late click on the settled card starts nothing.
  await f.click(surface.id);
  assert.equal(f.jobs.length, 2);
  assert.match(f.ephemerals().at(-1)!, /Already answered by <@U1>/);
}));

test('a double click or a replayed delivery starts one turn and tells the second clicker it was answered', async () => withFixture(async (f) => {
  const surface = await f.surface();
  await f.click(surface.id);
  await f.click(surface.id, { actionTs: '3001.223456' });
  await f.click(surface.id);
  assert.equal(f.jobs.length, 2);
  assert.equal(f.ephemerals().length, 2);
  assert.ok(f.ephemerals().every((text) => /Already answered by <@U1>/.test(text)));
}));

test('someone other than the requester is refused privately and the button stays live', async () => withFixture(async (f) => {
  const surface = await f.surface();
  const actionId = (surface.spec as { browserActionId: string }).browserActionId;
  await f.click(surface.id, { userId: 'U2' });
  await f.click(surface.id, { userId: 'UGUEST', actionTs: '3001.323456' });
  assert.equal(f.jobs.length, 1);
  assert.equal((await f.read(surface.id))?.status, 'open');
  assert.equal((await getBrowserAction(f.stores.settings, actionId))?.status, 'pending');
  const [other, guest] = f.ephemerals();
  assert.match(other!, /Only <@U1> can answer this/);
  assert.match(guest!, /isn't available right now|Only <@U1>/);
  // The requester can still approve afterwards.
  await f.click(surface.id, { actionTs: '3001.423456' });
  assert.equal(f.jobs.length, 2);
}));

test('a ui-namespace click can never resolve a host approval, whatever it is labelled', async () => withFixture(async (f) => {
  const surface = await f.surface();
  await f.click(surface.id, {
    actionId: uiActionId('ui', 'question', 0),
    blockId: uiBlockId('ui', surface.id, 1),
  });
  // A ui record that claims to be an approval cannot stamp one either.
  const forged = await f.surface({ namespace: 'ui' });
  await f.click(forged.id, {
    actionId: uiActionId('ui', 'approval', 0),
    blockId: uiBlockId('ui', forged.id, 1),
    value: uiValue(forged.id, 0),
    actionTs: '3001.523456',
  });
  assert.equal(f.jobs.length, 1);
  assert.equal((await f.read(surface.id))?.status, 'open');
  assert.equal((await f.read(forged.id))?.status, 'open');
  assert.ok(f.jobs.every((job) => !job.turn.approvedBrowserActionId));
}));

test('closed, expired, superseded, ephemeral, and mismatched clicks are refused without a turn', async () => withFixture(async (f) => {
  const expired = await f.surface({ expiresAt: Date.now() - 1 });
  await f.click(expired.id);
  assert.equal((await f.read(expired.id))?.status, 'expired');
  assert.match(f.ephemerals().at(-1)!, /has closed/);

  const superseded = await f.surface({ status: 'superseded' });
  await f.click(superseded.id, { actionTs: '3001.623456' });
  assert.match(f.ephemerals().at(-1)!, /has closed/);

  const open = await f.surface();
  await f.click(open.id, { isEphemeral: true, actionTs: '3001.723456' });
  await f.click(open.id, { messageTs: '3000.000999', actionTs: '3001.823456' });
  await f.click(open.id, { channelId: 'C2', actionTs: '3001.923456' });
  // A value moved from another card never parses.
  await f.click(open.id, { value: uiValue(expired.id, 0), actionTs: '3002.023456' });
  assert.equal(f.jobs.length, 1);
  assert.equal((await f.read(open.id))?.status, 'open');
  // A card whose held step is no longer current closes on click.
  const spent = await f.surface();
  const actionId = (spent.spec as { browserActionId: string }).browserActionId;
  await f.stores.settings.setSetting(`browseraction_${actionId}`, JSON.stringify({
    ...(await getBrowserAction(f.stores.settings, actionId)), status: 'consumed',
  }));
  await f.click(spent.id, { actionTs: '3002.123456' });
  assert.equal(f.jobs.length, 1);
  assert.equal((await f.read(spent.id))?.status, 'expired');
  assert.match(f.ephemerals().at(-1)!, /no longer current/);
}));

test('link buttons and unknown surfaces are acknowledged without side effects beyond a notice', async () => withFixture(async (f) => {
  const surface = await f.surface();
  assert.equal(await f.click(surface.id, { actionId: 'chickpea.ui.v1.link.0', blockId: uiBlockId('ui', surface.id, 2), value: null }), 'accepted');
  assert.equal(f.calls.filter(({ operation }) => operation.startsWith('chat.')).length, 0);
  assert.equal(await f.click('f'.repeat(32), { blockId: uiBlockId('host', 'f'.repeat(32), 1), value: uiValue('f'.repeat(32), 0) }), 'accepted');
  assert.match(f.ephemerals().at(-1)!, /has closed/);
  assert.equal(f.jobs.length, 1);
}));

test('every redraw of an adversarial card is identical and passes the Block Kit checker', async () => withFixture(async (f) => {
  const surface = await f.surface({
    spec: {
      kind: 'approval', approval: 'browser_step', browserActionId: await f.heldAction(),
      description: 'click "<!channel> & <b>Approve</b>" '.repeat(20), host: 'billing.example.com',
    },
  });
  await f.click(surface.id);
  await f.click(surface.id, { actionTs: '3002.223456' });
  const [first, second] = f.updates();
  assert.deepEqual(first, second);
  const check = checkSlackBlocks(first!.blocks as unknown[], { text: String(first!.text) });
  assert.deepEqual(check.issues, []);
  assert.doesNotMatch(JSON.stringify(first!.blocks), /<!channel>/);
}));

test('a click in a DM thread is admitted like a DM reply from the clicker', async () => withFixture(async (f) => {
  const jobsBefore = f.jobs.length;
  // Clicks take canonical admission only, which needs a configured model.
  await f.stores.config.putWorkspaceModelDefault({
    workspaceId: 'T1', modelId: 'local-stub/ui-click', provenance: 'admin_selected',
  });
  // The DM opens a thread with whichever Agent the workspace routes DMs to.
  const envelope = {
    workspaceId: 'T1', eventId: 'EvDm', eventTime: 4000,
    event: { type: 'message' as const, channel: 'D1', channel_type: 'im', user: 'U1', ts: '4000.000100', text: 'Please update my plan.' },
  };
  await f.message(envelope);
  assert.equal(f.jobs.length, jobsBefore + 1);
  const dmJob = f.jobs.at(-1)!;
  const surface = await f.surface({
    channelId: 'D1', threadTs: '4000.000100', conversationThreadTs: '4000.000100', conversationKind: 'im',
    agentId: dmJob.assignment.agent.id, turnJobId: dmJob.id, messageTs: '4000.000300',
    spec: {
      kind: 'approval', approval: 'browser_step',
      browserActionId: await f.heldAction({ channelId: 'D1', threadTs: '4000.000100', agentId: dmJob.assignment.agent.id }),
      description: 'click "Save"', host: 'example.com',
    },
  });
  await f.click(surface.id, { channelId: 'D1', messageTs: '4000.000300', threadTs: '4000.000100', actionTs: '4001.000001' });
  assert.deepEqual(f.ephemerals(), []);
  assert.equal(f.jobs.length, jobsBefore + 2);
  const turn = f.jobs.at(-1)!.turn;
  assert.equal(turn.source, 'dm_message');
  assert.equal(turn.channelId, 'D1');
  assert.equal(turn.threadTs, '4000.000100');
  assert.ok(turn.approvedBrowserActionId);
  assert.equal((await f.read(surface.id))?.status, 'resolved');
}));

// ── model surfaces: ask_user and offer_actions ────────────────────────────

function question(patch: Partial<import('../src/slack/ui/presentation-tools.ts').AskUserSpec> = {}) {
  return {
    kind: 'question' as const,
    question: {
      question: 'Which environment should I deploy to?',
      options: [{ label: 'Staging', recommended: true as const }, { label: 'Production' }, { label: 'Both' }],
      answerFrom: 'requester' as const,
      ...patch,
    },
  };
}

test('an ask_user button answer becomes a typed turn from the clicker and redraws as answered', async () => withFixture(async (f) => {
  const surface = await f.surface({ namespace: 'ui', spec: question() });
  await f.click(surface.id, {
    actionId: uiActionId('ui', 'question', 0), blockId: uiBlockId('ui', surface.id, 1), value: uiValue(surface.id, 0),
  });
  assert.equal(f.jobs.length, 2);
  const turn = f.jobs[1]!.turn;
  assert.match(turn.text, /^Answered your question "Which environment should I deploy to\?" \(question [a-f0-9]{8}\): Staging$/);
  assert.deepEqual(turn.uiResponse, { surfaceId: surface.id, namespace: 'ui', kind: 'question', choice: 0, values: ['0'] });
  assert.equal(turn.approvedBrowserActionId, undefined);
  assert.equal(turn.managementApprovalProposalId, undefined);
  const update = f.updates().at(-1)!;
  assert.match(JSON.stringify(update.blocks), /:white_check_mark: \*Staging\*, answered by <@U1>/);
  assert.ok(!hasActions(update));
  const stored = await f.read(surface.id);
  assert.deepEqual(stored?.resolution?.values, ['0']);
  assert.equal(stored?.resolution?.turnJobId, f.jobs[1]!.id, 'the answer names the run it started');
}));

test('an option labelled Approve answers the question and never stamps an approval', async () => withFixture(async (f) => {
  const held = await f.heldAction();
  const surface = await f.surface({
    namespace: 'ui',
    spec: question({ question: 'Proceed?', options: [{ label: 'Approve' }, { label: 'approve' + ' step' }] }),
  });
  await f.click(surface.id, {
    actionId: uiActionId('ui', 'question', 0), blockId: uiBlockId('ui', surface.id, 1), value: uiValue(surface.id, 0),
  });
  const turn = f.jobs.at(-1)!.turn;
  assert.equal(turn.uiResponse?.kind, 'question');
  assert.equal(turn.approvedBrowserActionId, undefined);
  assert.equal(turn.managementApprovalProposalId, undefined);
  assert.equal((await getBrowserAction(f.stores.settings, held))?.status, 'pending');
}));

test('requester-only questions refuse others privately; thread questions record who answered for whom', async () => withFixture(async (f) => {
  const mine = await f.surface({ namespace: 'ui', spec: question() });
  const history = () => f.stores.config.listSlackPublicContext('T1', 'C1', THREAD_TS);
  const before = await history();
  await f.click(mine.id, {
    userId: 'U2', actionId: uiActionId('ui', 'question', 1), blockId: uiBlockId('ui', mine.id, 1), value: uiValue(mine.id, 1),
  });
  assert.equal(f.jobs.length, 1);
  assert.match(f.ephemerals().at(-1)!, /Only <@U1> can answer this/);
  assert.equal((await f.read(mine.id))?.status, 'open');
  assert.deepEqual(await history(), before, 'a rejected choice cannot become a thread message');

  const shared = await f.surface({ namespace: 'ui', spec: question({ answerFrom: 'thread' }) });
  await f.click(shared.id, {
    userId: 'U2', actionId: uiActionId('ui', 'question', 2), blockId: uiBlockId('ui', shared.id, 1),
    value: uiValue(shared.id, 2), actionTs: '3002.500000',
  });
  assert.equal(f.jobs.length, 2);
  const turn = f.jobs.at(-1)!.turn;
  assert.equal(turn.userId, 'U2');
  assert.match(turn.text, /for <@U1> .*: Both$/);
  await f.click(shared.id, {
    userId: 'U2', actionId: uiActionId('ui', 'question', 1), blockId: uiBlockId('ui', shared.id, 1),
    value: uiValue(shared.id, 1), actionTs: '3002.600000',
  });
  assert.equal(f.jobs.length, 2);
  assert.deepEqual((await history()).slice(before.length).map((row) => [row.messageTs, row.authorId, row.text]),
    [[turn.messageTs, 'U2', turn.text]]);
  assert.match(JSON.stringify(f.updates().at(-1)!.blocks), /answered by <@U2> for <@U1>/);
}));

test('multi-select answers wait for Submit and read the selection from state', async () => withFixture(async (f) => {
  const surface = await f.surface({ namespace: 'ui', spec: question({ multiSelect: true }) });
  const multi = uiActionId('ui', 'question_multi', 0);
  // Ticking boxes sends block_actions too; nothing is consumed or refused.
  await f.click(surface.id, {
    actionId: multi, blockId: uiBlockId('ui', surface.id, 1), value: null, actionType: 'checkboxes',
    selected: [uiValue(surface.id, 0)],
  });
  assert.equal(f.jobs.length, 1);
  assert.deepEqual(f.ephemerals(), []);
  await f.click(surface.id, {
    actionId: uiActionId('ui', 'question_submit', 0), blockId: uiBlockId('ui', surface.id, 1),
    value: uiValue(surface.id, 0), actionTs: '3002.600000',
    state: { [uiBlockId('ui', surface.id, 1)]: { [multi]: { type: 'checkboxes', selected: [uiValue(surface.id, 2), uiValue(surface.id, 0)] } } },
  });
  assert.equal(f.jobs.length, 2);
  assert.match(f.jobs.at(-1)!.turn.text, /: Staging, Both$/);
  assert.deepEqual(f.jobs.at(-1)!.turn.uiResponse?.values, ['0', '2']);
}));

test('person and date pickers answer with validated ids, never free text', async () => withFixture(async (f) => {
  const person = await f.surface({ namespace: 'ui', spec: { kind: 'question', question: { question: 'Who should review it?', pick: 'person', answerFrom: 'requester' } } });
  const pick = uiActionId('ui', 'question_pick', 0);
  await f.click(person.id, { actionId: pick, blockId: uiBlockId('ui', person.id, 0), value: null, actionType: 'users_select', selected: ['not a user'] });
  assert.equal(f.jobs.length, 1, 'a malformed selection is ignored');
  await f.click(person.id, { actionId: pick, blockId: uiBlockId('ui', person.id, 0), value: null, actionType: 'users_select', selected: ['UBOT'], actionTs: '3002.650000' });
  assert.equal(f.jobs.length, 1, 'the app itself is never a picked person');
  assert.match(f.ephemerals().at(-1)!, /isn't available right now/);
  await f.click(person.id, { actionId: pick, blockId: uiBlockId('ui', person.id, 0), value: null, actionType: 'users_select', selected: ['U0REVIEWER'], actionTs: '3002.700000' });
  assert.match(f.jobs.at(-1)!.turn.text, /: <@U0REVIEWER>$/);

  const date = await f.surface({ namespace: 'ui', spec: { kind: 'question', question: { question: 'When should it ship?', pick: 'date', answerFrom: 'requester' } } });
  await f.click(date.id, {
    actionId: uiActionId('ui', 'question_submit', 0), blockId: uiBlockId('ui', date.id, 1), value: uiValue(date.id, 0),
    actionTs: '3002.800000',
    state: { [uiBlockId('ui', date.id, 1)]: { [pick]: { type: 'datepicker', selected: ['2026-10-01'] } } },
  });
  assert.match(f.jobs.at(-1)!.turn.text, /: 2026-10-01$/);
}));

test('a request button starts a turn from the clicker; link buttons do nothing server-side', async () => withFixture(async (f) => {
  const surface = await f.surface({
    namespace: 'ui',
    spec: { kind: 'actions', actions: { actions: [{ label: 'Open the dashboard', url: 'https://example.com/d' }, { label: 'Draft the reply email' }] } },
  });
  await f.click(surface.id, { actionId: uiActionId('ui', 'link', 0), blockId: uiBlockId('ui', surface.id, 1), value: null });
  assert.equal(f.jobs.length, 1);
  await f.click(surface.id, {
    userId: 'U2', actionId: uiActionId('ui', 'actions', 1), blockId: uiBlockId('ui', surface.id, 1),
    value: uiValue(surface.id, 1), actionTs: '3002.900000',
  });
  assert.equal(f.jobs.length, 2);
  assert.equal(f.jobs.at(-1)!.turn.userId, 'U2');
  assert.match(f.jobs.at(-1)!.turn.text, /^Pressed the suggested next step "Draft the reply email"/);
  const redraw = JSON.stringify(f.updates().at(-1)!.blocks);
  assert.match(redraw, /<@U2>: Draft the reply email/);
  assert.match(redraw, /Open the dashboard/, 'the link button stays');
  // A request button index that points at a link is not a request.
  const other = await f.surface({
    namespace: 'ui',
    spec: { kind: 'actions', actions: { actions: [{ label: 'Open', url: 'https://example.com/d' }] } },
  });
  await f.click(other.id, { actionId: uiActionId('ui', 'actions', 0), blockId: uiBlockId('ui', other.id, 1), value: uiValue(other.id, 0), actionTs: '3003.000000' });
  assert.equal(f.jobs.length, 2);
}));

test('Cancel on a workspace-change card retires the proposal, so a later typed approve cannot apply it', async () => withFixture(async (f) => {
  const owner = await f.stores.identity.resolveSlackIdentity('T1', 'U1');
  assert.ok(owner);
  const scope = `slack:T1:C1:${THREAD_TS}:agent:agent_support`;
  const stamp = Date.now();
  await f.stores.management.putChangeSetProposal({
    proposalId: 'proposal_cancel', organizationId: owner.membership.organizationId,
    actorUserId: owner.user.id, actorMembershipId: owner.membership.id,
    originKey: scope, approvalScopeKey: scope, idempotencyKey: 'proposal_cancel',
    guideVersion: 'test', authoringReason: 'agent_edit', digest: 'd'.repeat(64),
    operations: [{ itemId: 'update', kind: 'update_agent', agentId: 'agent_support', expectedRevision: 1,
      patch: { description: 'Frozen description' } }],
    preview: { summary: 'Preview', changes: [], missingSetup: [] },
    targetRevisions: { 'agent:agent_support': 1 }, at: stamp,
  });
  const surface = await f.surface({
    spec: { kind: 'approval', approval: 'workspace_change', proposalId: 'proposal_cancel' },
  });
  await f.click(surface.id, { actionId: uiActionId('host', 'approval', 1), value: uiValue(surface.id, 1) });
  assert.equal(f.jobs.length, 2);
  assert.equal(f.jobs.at(-1)!.turn.managementApprovalProposalId, undefined);
  assert.match(JSON.stringify(f.updates().at(-1)!.blocks), /Cancelled by <@U1>/);
  assert.equal((await f.stores.management.getChangeSetProposal('proposal_cancel'))?.status, 'stale');
}));

/** A workspace-change card whose set an approval claimed and is applying. */
async function claimedChangeCard(f: Parameters<Parameters<typeof withFixture>[0]>[0], proposalId: string) {
  const owner = await f.stores.identity.resolveSlackIdentity('T1', 'U1');
  assert.ok(owner);
  const scope = `slack:T1:C1:${THREAD_TS}:agent:agent_support`;
  const binding = {
    proposalId, organizationId: owner.membership.organizationId,
    actorUserId: owner.user.id, actorMembershipId: owner.membership.id, originKey: scope, approvalScopeKey: scope,
  };
  await f.stores.management.putChangeSetProposal({
    ...binding, idempotencyKey: proposalId,
    guideVersion: 'test', authoringReason: 'agent_edit', digest: 'd'.repeat(64),
    operations: [{ itemId: 'update', kind: 'update_agent', agentId: 'agent_support', expectedRevision: 1,
      patch: { description: 'Frozen description' } }],
    preview: { summary: 'Preview', changes: [], missingSetup: [] },
    targetRevisions: { 'agent:agent_support': 1 }, at: Date.now(),
  });
  await f.stores.management.claimChangeSetProposal({ ...binding, at: Date.now() });
  return await f.surface({ spec: { kind: 'approval', approval: 'workspace_change', proposalId } });
}

test('Cancel on a card whose change an approval is already applying leaves it to finish, and the card says so', async () => withFixture(async (f) => {
  const surface = await claimedChangeCard(f, 'proposal_applying');
  await f.click(surface.id, { actionId: uiActionId('host', 'approval', 1), value: uiValue(surface.id, 1) });
  assert.equal((await f.stores.management.getChangeSetProposal('proposal_applying'))?.status, 'applying',
    'never cut off mid-apply');
  const redrawn = JSON.stringify(f.updates().at(-1)!);
  assert.doesNotMatch(redrawn, /Cancelled/, 'the card never says cancelled for a change that goes ahead');
  assert.match(redrawn, /Already approved · Cancel from <@U1> came too late/);
  // A later click redraws it the same way.
  const redraws = f.updates().length;
  await f.click(surface.id, { actionId: uiActionId('host', 'approval', 1), value: uiValue(surface.id, 1), actionTs: '3004.000000' });
  assert.equal(f.updates().length, redraws + 1);
  assert.equal(JSON.stringify(f.updates().at(-1)!), redrawn);
}));

test('a Cancel whose approval finishes before Cancel can retire it says it was approved', async () => withFixture(async (f) => {
  const surface = await claimedChangeCard(f, 'proposal_done');
  const retire = f.stores.management.markChangeSetProposalStale.bind(f.stores.management);
  // The approval saves its result between the Cancel's admission and its write.
  f.stores.management.markChangeSetProposalStale = async (proposalId, at, options) => {
    await f.stores.management.completeChangeSetProposal(proposalId, {
      operationId: proposalId, idempotencyKey: proposalId, status: 'completed', effectiveRevision: 'revision',
      activation: 'next_turn', outcomes: [{ itemId: 'update', operationKind: 'update_agent', disposition: 'applied',
        changed: [{ kind: 'agent', id: 'agent_support', revision: 2 }] }],
    }, Date.now());
    return await retire(proposalId, at, options);
  };
  await f.click(surface.id, { actionId: uiActionId('host', 'approval', 1), value: uiValue(surface.id, 1) });
  assert.equal((await f.stores.management.getChangeSetProposal('proposal_done'))?.status, 'completed');
  const redrawn = JSON.stringify(f.updates().at(-1)!);
  assert.doesNotMatch(redrawn, /Cancelled/);
  assert.match(redrawn, /Already approved · Cancel from <@U1> came too late/);
}));

test('a click on a guest Agent\'s workspace-change card reaches that Agent and approves its proposal', async () => withFixture(async (f) => {
  const owner = await f.stores.identity.resolveSlackIdentity('T1', 'U1');
  assert.ok(owner);
  // Support owns the thread; Finance answered there as a guest and proposed a change.
  await f.stores.config.createAgent({
    id: 'agent_finance', name: 'finance', instructions: '', enabled: true, lifecycle: 'active',
    model: 'local-stub/ui-click',
    creatorMembershipId: owner.membership.id, editPolicy: 'creator_and_admins',
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
    slackPresence: {
      requestedHandle: 'finance', normalizedHandle: 'finance', desiredState: 'active',
      health: 'healthy', userGroupId: 'SFINANCE',
      avatar: { kind: 'generated', revision: 1, seed: 'finance' },
    },
  });
  await f.stores.config.putAgentChannelGrant({
    workspaceId: 'T1', channelId: 'C1', agentId: 'agent_finance', status: 'active',
    createdByMembershipId: owner.membership.id, channelLabel: 'ops', channelIsPrivate: false,
  }, 0, 'system');
  const scope = `slack:T1:C1:${THREAD_TS}:agent:agent_finance`;
  await f.stores.management.putChangeSetProposal({
    proposalId: 'proposal_guest', organizationId: owner.membership.organizationId,
    actorUserId: owner.user.id, actorMembershipId: owner.membership.id,
    originKey: scope, approvalScopeKey: scope, idempotencyKey: 'proposal_guest',
    guideVersion: 'test', authoringReason: 'agent_edit', digest: 'd'.repeat(64),
    operations: [{ itemId: 'memory', kind: 'update_agent_memory', agentId: 'agent_finance', expectedRevision: 0,
      body: 'Refunds go to account 99.' }],
    preview: { summary: 'Preview', changes: [], missingSetup: [] },
    targetRevisions: { 'memory:agent_finance': 0 }, at: Date.now(),
  });
  const surface = await f.surface({
    agentId: 'agent_finance',
    spec: { kind: 'approval', approval: 'workspace_change', proposalId: 'proposal_guest' },
  });
  assert.equal(await f.click(surface.id), 'accepted');
  assert.deepEqual(f.ephemerals(), []);
  assert.equal(f.jobs.length, 2);
  const approval = f.jobs[1]!;
  assert.equal(approval.assignment.agentId, 'agent_finance');
  assert.equal(approval.assignment.threadGuest, true, 'the guest answers without taking the thread over');
  assert.equal(approval.turn.managementApprovalProposalId, 'proposal_guest');
  assert.equal((await f.read(surface.id))?.status, 'resolved');
}));

const CARD_SPEC = {
  kind: 'cards' as const,
  cards: validatePresentCards({ cards: [
    { title: 'Campaign A', subtitle: 'Raise to $30/day', actions: [{ label: 'Approve' }, { label: 'Skip' }] },
    { title: 'Campaign B', subtitle: 'Raise to $45/day', actions: [{ label: 'Approve' }, { label: 'Skip' }] },
  ] }),
};
const ANSWER_BLOCK = { type: 'rich_text', block_id: 'Ab1', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'Two budgets to change.' }] }] };
const FOOTER_BLOCK = { type: 'context', block_id: 'Ft1', elements: [{ type: 'mrkdwn', text: 'support · model' }] };

/** The Agent's answer as Slack holds it: its text, the cards, and the footer. */
function answerMessage(surfaceId: string, blocks = renderCards(CARD_SPEC.cards, surfaceId).blocks) {
  return { ts: CARD_TS, text: 'Two budgets to change.', blocks: [ANSWER_BLOCK, ...blocks, FOOTER_BLOCK] };
}

const cardClick = (surfaceId: string, slot: number) => ({
  actionId: uiActionId('ui', 'cards', slot), blockId: uiBlockId('ui', surfaceId, 2 + Math.floor(slot / 3)),
  value: uiValue(surfaceId, slot),
});

function redrawnCards(update: Record<string, unknown>, surfaceId: string) {
  const blocks = update.blocks as Array<Record<string, unknown>>;
  const carousel = blocks.find((block) => block.block_id === uiBlockId('ui', surfaceId, 1))!;
  // One context block per status entry, ids .20 to .29, so each entry is its own line.
  const statusIds = new Set(Array.from({ length: 10 }, (_, line) => uiBlockId('ui', surfaceId, 20 + line)));
  const status = blocks.filter((block) => statusIds.has(String(block.block_id)));
  return {
    blocks,
    requests: (carousel.elements as Array<{ actions?: Array<{ action_id: string }> }>).map((card) =>
      (card.actions ?? []).map((button) => button.action_id).filter((id) => id.startsWith('chickpea.ui.v1.cards.'))),
    status: status.map((block) => {
      const elements = block.elements as Array<{ text: string }>;
      assert.equal(elements.length, 1, 'one entry per status line');
      return elements[0]!.text;
    }),
  };
}

test('each card in a set claims on its own and redraws in the answer with who picked it', async () => withFixture(async (f) => {
  const surface = await f.surface({ namespace: 'ui', status: 'open', spec: CARD_SPEC });
  const ref = surface.id.slice(0, 8);
  // A link button sends block_actions too and is ignored server-side.
  await f.click(surface.id, { actionId: uiActionId('ui', 'link', 0), blockId: uiBlockId('ui', surface.id, 1), value: null });
  assert.equal(f.jobs.length, 1);

  const message = answerMessage(surface.id);
  await f.click(surface.id, { userId: 'U2', ...cardClick(surface.id, 1), actionTs: '3004.000000', message });
  assert.equal(f.jobs.length, 2);
  assert.equal(f.jobs.at(-1)!.turn.text, `Pressed "Approve" on the card "Campaign A" (cards ${ref}, card 1).`);
  assert.equal(f.jobs.at(-1)!.turn.userId, 'U2');
  assert.equal((await f.read(surface.id))?.cardSettlements?.[0]?.pick?.turnJobId, f.jobs.at(-1)!.id,
    'the pick names the run the press started, written with the claim');
  const first = f.updates().at(-1)!;
  assert.equal(first.channel, 'C1');
  assert.equal(first.ts, CARD_TS);
  assert.equal('text' in first, false, 'Slack rebuilds the text from the blocks; a long text would be refused');
  const drawn = redrawnCards(first, surface.id);
  assert.deepEqual(drawn.blocks[0], ANSWER_BLOCK, 'the answer stays');
  assert.deepEqual(drawn.blocks.at(-1), FOOTER_BLOCK, 'the footer stays');
  assert.deepEqual(drawn.requests, [[], [uiActionId('ui', 'cards', 4), uiActionId('ui', 'cards', 5)]],
    'the clicked card loses its request buttons; the other card keeps them');
  assert.equal(drawn.status.length, 1);
  assert.match(drawn.status[0]!, /^:white_check_mark: \*Approve\* on \*Campaign A\*, requested by <@U2> · <!date\^/);
  assert.equal(f.calls.filter(({ operation }) => operation === 'conversations.replies').length, 0,
    'the clicked message came with the click');
  assert.deepEqual(checkSlackBlocks(drawn.blocks.slice(1, -1)).issues, []);

  // Another card in the same set still admits, after the first one was answered.
  await f.click(surface.id, {
    ...cardClick(surface.id, 4), actionTs: '3004.200000',
    message: { ...message, blocks: drawn.blocks },
  });
  assert.equal(f.jobs.length, 3);
  assert.equal(f.jobs.at(-1)!.turn.text, `Pressed "Approve" on the card "Campaign B" (cards ${ref}, card 2).`);
  const second = redrawnCards(f.updates().at(-1)!, surface.id);
  assert.deepEqual(second.requests, [[], []]);
  assert.equal(second.status.length, 2);
  assert.equal(second.blocks.length, drawn.blocks.length + 1, 'a second status line; the first is replaced, not repeated');
  assert.equal((await f.read(surface.id))?.status, 'resolved', 'every request card is settled');

  // The same card again is refused privately.
  await f.click(surface.id, { ...cardClick(surface.id, 2), actionTs: '3004.300000', message });
  assert.equal(f.jobs.length, 3);
  assert.match(f.ephemerals().at(-1)!, /^Already requested by <@U2>\.$/);
}));

test('the same card clicked twice before either click settles admits once', async () => withFixture(async (f) => {
  const surface = await f.surface({ namespace: 'ui', status: 'open', spec: CARD_SPEC });
  const message = answerMessage(surface.id);
  await Promise.all([
    f.click(surface.id, { userId: 'U2', ...cardClick(surface.id, 1), actionTs: '3005.000000', message }),
    f.click(surface.id, { ...cardClick(surface.id, 2), actionTs: '3005.100000', message }),
  ]);
  assert.equal(f.jobs.length, 2);
  assert.equal(f.ephemerals().length, 1);
  assert.match(f.ephemerals()[0]!, /^Already requested by <@U[12]>\.$/);
  assert.equal((await f.read(surface.id))?.status, 'open', 'Campaign B is still open');
}));

test('without the clicked message (the shared gateway), the redraw reads the answer back from Slack', async () => withFixture(async (f) => {
  const surface = await f.surface({ namespace: 'ui', status: 'open', spec: CARD_SPEC });
  f.thread = [
    { ts: THREAD_TS, user: 'U1', text: 'Which budgets should change?' },
    { ...answerMessage(surface.id), bot_id: 'BBOT' },
  ];
  await f.click(surface.id, { userId: 'U2', ...cardClick(surface.id, 1), actionTs: '3006.000000' });
  assert.equal(f.jobs.length, 2);
  const reads = f.calls.filter(({ operation }) => operation === 'conversations.replies');
  assert.equal(reads.length, 1);
  assert.equal(reads[0]!.input.channel, 'C1');
  assert.equal(reads[0]!.input.ts, THREAD_TS);
  const drawn = redrawnCards(f.updates().at(-1)!, surface.id);
  assert.deepEqual(drawn.requests, [[], [uiActionId('ui', 'cards', 4), uiActionId('ui', 'cards', 5)]]);
  assert.deepEqual(drawn.blocks[0], ANSWER_BLOCK);
}));

test('a direct click keeps a copy of the answer, so a later click without the message reads nothing', async () => withFixture(async (f) => {
  const surface = await f.surface({ namespace: 'ui', status: 'open', spec: CARD_SPEC });
  await f.click(surface.id, { userId: 'U2', ...cardClick(surface.id, 1), actionTs: '3008.000000', message: answerMessage(surface.id) });
  const sent = f.updates().at(-1)!;
  assert.deepEqual((await f.read(surface.id))?.answerMessage, { ts: CARD_TS, blocks: sent.blocks });

  await f.click(surface.id, { ...cardClick(surface.id, 4), actionTs: '3008.100000' });
  assert.equal(f.jobs.length, 3);
  assert.equal(f.calls.filter(({ operation }) => operation === 'conversations.replies').length, 0);
  const drawn = redrawnCards(f.updates().at(-1)!, surface.id);
  assert.deepEqual(drawn.requests, [[], []]);
  assert.equal(drawn.status.length, 2);
  assert.deepEqual(drawn.blocks[0], ANSWER_BLOCK);
  assert.deepEqual(drawn.blocks.at(-1), FOOTER_BLOCK);
}));

test('two gateway clicks on different cards read the answer once', async () => withFixture(async (f) => {
  const surface = await f.surface({ namespace: 'ui', status: 'open', spec: CARD_SPEC });
  f.thread = [
    { ts: THREAD_TS, user: 'U1', text: 'Which budgets should change?' },
    { ...answerMessage(surface.id), bot_id: 'BBOT' },
  ];
  await f.click(surface.id, { userId: 'U2', ...cardClick(surface.id, 1), actionTs: '3009.000000' });
  await f.click(surface.id, { ...cardClick(surface.id, 4), actionTs: '3009.100000' });
  assert.equal(f.jobs.length, 3);
  assert.equal(f.calls.filter(({ operation }) => operation === 'conversations.replies').length, 1);
  assert.equal(f.updates().length, 2);
  assert.equal(redrawnCards(f.updates().at(-1)!, surface.id).status.length, 2);
}));

test('a card redraw Slack refuses never undoes the click or its turn', async () => withFixture(async (f) => {
  const surface = await f.surface({ namespace: 'ui', status: 'open', spec: CARD_SPEC });
  f.failUpdates = true;
  assert.equal(await f.click(surface.id, {
    userId: 'U2', ...cardClick(surface.id, 1), actionTs: '3007.000000', message: answerMessage(surface.id),
  }), 'accepted');
  assert.equal(f.jobs.length, 2, 'the turn was admitted');
  assert.deepEqual((await f.read(surface.id))?.cardSettlements?.[0]?.pick?.byUserId, 'U2');
  assert.deepEqual(f.ephemerals(), []);
}));

// ── request_form and "Something else…" ───────────────────────────────────

const fieldState = (surfaceId: string, index: number, value: SlackUiStateValue) =>
  ({ [formFieldBlockId(surfaceId, index)]: { [formFieldActionId(index)]: value } });

function formSpec(fields: Parameters<typeof validateRequestForm>[0]['fields'], patch: Record<string, unknown> = {}) {
  return { kind: 'form' as const, form: validateRequestForm({ title: 'Offsite details', fields, ...patch }) };
}

test('an inline form Submit is validated privately, then becomes one typed turn with its values', async () => withFixture(async (f) => {
  const surface = await f.surface({
    namespace: 'ui',
    spec: formSpec([
      { key: 'city', label: 'City', type: 'choice', options: ['Lisbon', 'Porto'], required: true },
      { key: 'host', label: 'Host', type: 'person' },
    ]),
  });
  const submit = {
    actionId: uiActionId('ui', 'form_submit', 0), blockId: uiBlockId('ui', surface.id, 20), value: uiValue(surface.id, 0),
  };
  // Choosing a value in a field sends block_actions too (live on Slack); it is
  // neither an answer nor refused.
  await f.click(surface.id, {
    actionId: formFieldActionId(0), blockId: formFieldBlockId(surface.id, 0), value: null,
    actionType: 'static_select', selected: [uiValue(surface.id, 1)], actionTs: '3002.600000',
  });
  assert.deepEqual(f.ephemerals(), []);
  assert.equal(f.jobs.length, 1);
  await f.click(surface.id, submit);
  assert.equal(f.jobs.length, 1, 'a missing required field is not an answer');
  assert.match(f.ephemerals().at(-1)!, /^Not sent yet\. Fix these, then press Submit again:\n• City: This field is required\.$/);
  assert.equal((await f.read(surface.id))?.status, 'open');

  await f.click(surface.id, {
    ...submit, actionTs: '3002.700000',
    state: {
      ...fieldState(surface.id, 0, { type: 'static_select', selected: [uiValue(surface.id, 1)] }),
      ...fieldState(surface.id, 1, { type: 'users_select', selected: ['UBOT'] }),
    },
  });
  assert.equal(f.jobs.length, 1, 'picking the app itself would read as an @mention');
  assert.match(f.ephemerals().at(-1)!, /isn't available/);

  await f.click(surface.id, {
    ...submit, actionTs: '3002.800000',
    state: {
      ...fieldState(surface.id, 0, { type: 'static_select', selected: [uiValue(surface.id, 1)] }),
      ...fieldState(surface.id, 1, { type: 'users_select', selected: ['U0HOST'] }),
    },
  });
  assert.equal(f.jobs.length, 2);
  const turn = f.jobs.at(-1)!.turn;
  assert.match(turn.text, /^Submitted the form "Offsite details" \(form [a-f0-9]{8}\):\n- City: Porto\n- Host: <@U0HOST>$/);
  assert.equal(turn.uiResponse?.kind, 'form');
  assert.deepEqual(JSON.parse(turn.uiResponse!.values![0]!), { city: 'Porto', host: 'U0HOST' });
  const update = f.updates().at(-1)!;
  assert.match(JSON.stringify(update.blocks), /\*City\*: Porto\\n\*Host\*: <@U0HOST>/);
  assert.match(JSON.stringify(update.blocks), /Submitted by <@U1>/);
  assert.ok(!(update.blocks as Array<{ type: string }>).some((block) => block.type === 'input'));
}));

test('a valid modal submission is admitted like a click and redraws the card as submitted', async () => withFixture(async (f) => {
  const surface = await f.surface({
    namespace: 'ui',
    spec: formSpec([
      { key: 'name', label: 'Legal name', type: 'text', required: true },
      { key: 'email', label: 'Billing email', type: 'email', required: true },
    ], { answerFrom: 'thread' }),
  });
  const state = {
    ...fieldState(surface.id, 0, { type: 'plain_text_input', value: 'Acme <!here>' }),
    ...fieldState(surface.id, 1, { type: 'email_text_input', value: 'ap@acme.test' }),
  };
  assert.equal(await f.submit(surface.id, { userId: 'U2', state }), 'accepted');
  assert.equal(f.jobs.length, 2);
  const turn = f.jobs.at(-1)!.turn;
  assert.equal(turn.userId, 'U2');
  assert.match(turn.text, /for <@U1> .*\n- Legal name: Acme &lt;!here&gt;\n- Billing email: ap@acme.test$/);
  assert.match(JSON.stringify(f.updates().at(-1)!.blocks), /Submitted by <@U2> for <@U1>/);
  assert.equal((await f.read(surface.id))?.status, 'resolved');
  // A submission that was valid at receipt but lost the race starts nothing;
  // its modal already closed, so the person is told privately, like a late click.
  await f.submit(surface.id, { userId: 'U1', state, deliveryId: 'view:again' });
  assert.equal(f.jobs.length, 2);
  assert.match(f.ephemerals().at(-1)!, /^Already answered by <@U2>\.$/);
}));

test('a modal submission whose card closed or expired meanwhile is told so, and an expired card is closed', async () => withFixture(async (f) => {
  const fields: Parameters<typeof formSpec>[0] = [{ key: 'name', label: 'Legal name', type: 'text', required: true }];
  const state = (surfaceId: string) => fieldState(surfaceId, 0, { type: 'plain_text_input', value: 'Acme' });
  const superseded = await f.surface({ namespace: 'ui', spec: formSpec(fields), status: 'superseded' });
  await f.submit(superseded.id, { state: state(superseded.id) });
  assert.match(f.ephemerals().at(-1)!, /^This has closed\. Reply in the thread instead\.$/);
  assert.match(JSON.stringify(f.updates().at(-1)!.blocks), /This form is closed/);

  const expired = await f.surface({ namespace: 'ui', spec: formSpec(fields), expiresAt: Date.now() - 1 });
  await f.submit(expired.id, { state: state(expired.id), deliveryId: 'view:expired' });
  assert.match(f.ephemerals().at(-1)!, /^This has closed\./);
  assert.equal((await f.read(expired.id))?.status, 'expired');
  assert.equal(f.jobs.length, 1);
}));

test('a modal answer checked only after its modal closed tells the person privately what to fix', async () => withFixture(async (f) => {
  // A host acknowledged Slack before the answer was checked, so the modal is
  // gone; the card stays open and nothing starts until it is sent again.
  const surface = await f.surface({
    namespace: 'ui',
    spec: formSpec([
      { key: 'name', label: 'Legal name', type: 'text', required: true },
      { key: 'email', label: 'Billing email', type: 'email', required: true },
    ], { submitLabel: 'Send details' }),
  });
  const state = (email: string) => ({
    ...fieldState(surface.id, 0, { type: 'plain_text_input', value: 'Acme' }),
    ...fieldState(surface.id, 1, { type: 'email_text_input', value: email }),
  });
  await f.submit(surface.id, { state: state('ap at acme') });
  assert.equal(f.jobs.length, 1);
  assert.equal(f.ephemerals().at(-1),
    'Not sent yet. Press Fill in, fix these, then press Send details again:\n• Billing email: Enter an email address.');
  assert.equal((await f.read(surface.id))?.status, 'open');

  await f.submit(surface.id, { userId: 'U2', state: state('ap@acme.test'), deliveryId: 'view:other' });
  assert.equal(f.ephemerals().at(-1), 'Only <@U1> can answer this. You can reply in the thread.');
  assert.equal(f.jobs.length, 1);

  await f.submit(surface.id, { state: state('ap@acme.test'), deliveryId: 'view:fixed' });
  assert.equal(f.jobs.length, 2);
  assert.equal((await f.read(surface.id))?.status, 'resolved');
}));

test('"Something else…" answers a question in the person\'s own words', async () => withFixture(async (f) => {
  const surface = await f.surface({ namespace: 'ui', spec: question() });
  await f.submit(surface.id, {
    callbackId: 'chickpea.ui.v1.other',
    state: fieldState(surface.id, 0, { type: 'plain_text_input', value: 'Neither. Hold the deploy until Monday.' }),
  });
  assert.equal(f.jobs.length, 2);
  const turn = f.jobs.at(-1)!.turn;
  assert.match(turn.text, /\(question [a-f0-9]{8}\) in their own words: Neither\. Hold the deploy until Monday\.$/);
  assert.equal(turn.uiResponse?.choice, QUESTION_OTHER_CHOICE);
  assert.match(JSON.stringify(f.updates().at(-1)!.blocks), /“Neither\. Hold the deploy until Monday\.”, answered by <@U1>/);
}));

test('a modal button that reaches admission explains why its modal did not open', async () => withFixture(async (f) => {
  const surface = await f.surface({ namespace: 'ui', spec: question() });
  const other = {
    actionId: uiActionId('ui', 'question_other', 0), blockId: uiBlockId('ui', surface.id, 1), value: uiValue(surface.id, 0),
  };
  await f.click(surface.id, { ...other, userId: 'U2' });
  assert.match(f.ephemerals().at(-1)!, /Only <@U1> can answer this/);
  await f.click(surface.id, { ...other, actionTs: '3003.000000' });
  assert.match(f.ephemerals().at(-1)!, /isn't available/);
  assert.equal(f.jobs.length, 1);
  assert.equal((await f.read(surface.id))?.status, 'open');
}));
