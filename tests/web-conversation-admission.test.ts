import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileRuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import { admitSlackTurn } from '../src/channels/slack-admission.ts';
import { admitSetupWake } from '../src/channels/slack.ts';
import {
  completeManagementSetupReceipt,
  drainManagementReceiptOutbox,
  type SetupWakeRequest,
} from '../src/management/receipts.ts';
import type { ResolvedAssignment } from '../src/config/types.ts';
import { slackManagementOrigin } from '../src/management/service.ts';
import { parseSlackManagementSignal } from '../src/management/slack-tools.ts';
import { type ManagementStore, SqliteManagementStore } from '../src/management/store.ts';
import type { ManagementReceiptOutboxRecord, ManagementSetupRecord } from '../src/management/types.ts';
import { createAgentAskCollector } from '../src/slack/agent-asks.ts';
import { carriedWebDestination, type WebConversationDestination } from '../src/slack/conversation-kind.ts';
import { frontDeskConversation } from '../src/slack/front-desk.ts';
import { TurnJobStoreLogic } from '../src/slack/turn-jobs.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import type { UiSurfaceRecord } from '../src/slack/ui/surface.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { dmTurn, withAdmissionFixture } from './helpers/admission-fixture.ts';

const WEB_CHANNEL = 'Dweb_abcdefghijklmnop';
const WEB: WebConversationDestination = { kind: 'web', conversationId: 'wc_0123', generation: 3 };
const MENTION = '<!subteam^SSUPPORT|@support> Hello there.';

function webTurn(ts: string, text: string, extra: Partial<NormalizedSlackTurn> = {}): NormalizedSlackTurn {
  return dmTurn(ts, text, { channelId: WEB_CHANNEL, webDestination: WEB, ...extra });
}

test('a web turn is admitted as a DM, and its job and presentation carry its kind and generation', async () => {
  await withAdmissionFixture(async ({ stores, enqueued, admission }) => {
    const outcome = await admitSlackTurn(await admission(webTurn('6000.000100', MENTION)));

    assert.equal(outcome.kind, 'admitted');
    assert.deepEqual(enqueued[0]?.turn.webDestination, WEB, 'the queued job');
    assert.equal(enqueued[0]?.turn.channelType, 'im');
    const [stored] = await stores.slackState.listPendingTurns!();
    assert.deepEqual(stored?.turn.webDestination, WEB, 'the stored job');
    assert.ok(outcome.kind === 'admitted' && outcome.runId);
    const presentation = await stores.slackState.getRunPresentation!(outcome.runId);
    assert.deepEqual(presentation?.root.webDestination, WEB, 'the presentation its repair reads');
  });
});

test('a turn whose kind and channel id disagree is not admitted and takes no claim', async () => {
  await withAdmissionFixture(async ({ stores, enqueued, admission }) => {
    const webIdWithoutKind = dmTurn('6100.000100', MENTION, { channelId: WEB_CHANNEL });
    const kindWithoutWebId = dmTurn('6100.000200', MENTION, { webDestination: WEB });
    assert.deepEqual(await admitSlackTurn(await admission(webIdWithoutKind)), { kind: 'not_admitted' });
    assert.deepEqual(await admitSlackTurn(await admission(kindWithoutWebId)), { kind: 'not_admitted' });
    assert.deepEqual(enqueued, []);
    assert.equal(await stores.slackState.claim('evt:Ev6100.000100'), true);
    assert.equal(await stores.slackState.claim('evt:Ev6100.000200'), true);
  });
});

test('an answer to a surface in a web conversation is admitted with the surface\'s destination', async () => {
  await withAdmissionFixture(async ({ stores, enqueued, admission }) => {
    await admitSlackTurn(await admission(webTurn('6200.000100', MENTION)));
    const response = await stores.slackState.executeUiSurface!({
      kind: 'put_surface',
      record: {
        id: 'e'.repeat(32), namespace: 'ui', workspaceId: 'T1', channelId: WEB_CHANNEL,
        threadTs: '6200.000100', conversationThreadTs: '6200.000100', conversationKind: 'im', webDestination: WEB,
        agentId: 'agent_support', turnJobId: `msg:${WEB_CHANNEL}:6200.000100`, requesterUserId: 'U1',
        spec: { kind: 'actions', actions: { actions: [] } } as unknown as UiSurfaceRecord['spec'],
        status: 'pending_delivery', createdAt: Date.now(), updatedAt: Date.now(), expiresAt: Date.now() + 60_000,
      },
    });
    assert.equal(response.kind, 'surface');
    const surface = response.kind === 'surface' ? response.surface : undefined;
    assert.ok(surface);
    assert.deepEqual(surface.webDestination, WEB);

    // The answer arrives as a DM message in the surface's conversation, with no destination of its own.
    const answer = dmTurn('6200.000200', 'Chose: Yes', { channelId: WEB_CHANNEL, threadTs: '6200.000100' });
    const ui = { surface, choice: 0, outcome: 'unavailable' as const };
    const outcome = await admitSlackTurn(await admission(answer, { ui }));

    assert.equal(outcome.kind, 'admitted', `click outcome: ${ui.outcome}`);
    assert.deepEqual(enqueued[1]?.turn.webDestination, WEB);
  });
});

test('a modal submit in a web conversation is admitted with the surface\'s destination and its values', async () => {
  await withAdmissionFixture(async ({ stores, enqueued, admission }) => {
    await admitSlackTurn(await admission(webTurn('6250.000100', MENTION)));
    const response = await stores.slackState.executeUiSurface!({
      kind: 'put_surface',
      record: {
        id: 'f'.repeat(32), namespace: 'ui', workspaceId: 'T1', channelId: WEB_CHANNEL,
        threadTs: '6250.000100', conversationThreadTs: '6250.000100', conversationKind: 'im', webDestination: WEB,
        agentId: 'agent_support', turnJobId: `msg:${WEB_CHANNEL}:6250.000100`, requesterUserId: 'U1',
        spec: { kind: 'form', form: { title: 'Order', fields: [{ key: 'item', type: 'text', label: 'Item' }] } } as unknown as UiSurfaceRecord['spec'],
        status: 'pending_delivery', createdAt: Date.now(), updatedAt: Date.now(), expiresAt: Date.now() + 60_000,
      },
    });
    const surface = response.kind === 'surface' ? response.surface : undefined;
    assert.ok(surface);

    // A submit has no message of its own: its turn is built from the surface, with the form's values.
    const submit = dmTurn('6250.000200', 'Submitted: Order', { channelId: WEB_CHANNEL, threadTs: '6250.000100' });
    const values = [JSON.stringify({ item: 'Tea' })];
    const ui = { surface, choice: 0, values, outcome: 'unavailable' as const };
    const outcome = await admitSlackTurn(await admission(submit, { ui }));

    assert.equal(outcome.kind, 'admitted', `submit outcome: ${ui.outcome}`);
    assert.deepEqual(enqueued[1]?.turn.webDestination, WEB);
    assert.equal(enqueued[1]?.turn.uiResponse?.kind, 'form');
    assert.deepEqual(enqueued[1]?.turn.uiResponse?.values, values);
  });
});

test('a setup an Agent\'s tool call starts in a web conversation sends its receipt and its wake there', async () => {
  await withAdmissionFixture(async ({ stores, gateway, enqueued, admission }) => {
    await admitSlackTurn(await admission(webTurn('6350.000100', MENTION)));
    const job = enqueued[0];
    assert.ok(job);

    // The signal the turn's Agent is sent, and the origin its tool call acts under.
    const db = openStateDb(':memory:');
    const management = new SqliteManagementStore(':memory:');
    try {
      const jobs = new TurnJobStoreLogic(db);
      jobs.enqueue({ id: job.id, evtKey: job.evtKey, msgKey: job.msgKey, turn: job.turn, assignment: job.assignment });
      const { runtimePlan } = jobs.freezeRuntimePlan(job.id, compileRuntimePlanV2({
        turn: job.turn, assignment: job.assignment, instructions: 'Help.', memoryEpoch: 1,
      }));
      jobs.prepareFlueDispatch(job.id, job.turn.text, { generation: job.id });
      const envelope = jobs.getDispatchEnvelope(job.id);
      assert.ok(envelope?.schemaVersion === 2);
      const signal = parseSlackManagementSignal(envelope.message, runtimePlan);
      assert.ok(signal);
      const origin = slackManagementOrigin(signal);
      assert.equal(origin.conversationKind, 'im');
      assert.deepEqual(origin.webDestination, WEB, 'the tool call\'s origin');

      const setup = await management.putSetup({
        record: {
          setupOperationId: 'setup_web_2', organizationId: 'org_1', actorUserId: 'user_1', actorMembershipId: 'membership_1',
          origin, action: 'api_credential',
          target: { kind: 'api_connection', targetId: 'tasks', targetLabel: 'Tasks', agentId: 'agent_support', agentName: 'support' },
          scopes: [], status: 'pending', expiresAt: 1_800_000_600_000, createdAt: 1_800_000_000_000, updatedAt: 1_800_000_000_000,
        } as unknown as ManagementSetupRecord,
      });
      assert.ok(setup.origin.kind === 'slack');
      assert.deepEqual(setup.origin.webDestination, WEB, 'the stored setup');
      assert.equal('requestText' in setup.origin, false);

      let outbox: ManagementReceiptOutboxRecord | undefined;
      await completeManagementSetupReceipt({
        completeSetup: async (input: { outbox: ManagementReceiptOutboxRecord }) => {
          outbox = input.outbox;
          return setup;
        },
      } as unknown as ManagementStore, {
        setup, initiator: 'Owner', browserSessionDigest: 'digest', at: 1_800_000_000_000,
        wake: {
          agentId: 'agent_support', slackUserId: 'U1', conversationKind: 'im',
          ...carriedWebDestination(setup.origin), note: 'The key is saved.',
        },
      } as Parameters<typeof completeManagementSetupReceipt>[1]);
      assert.ok(outbox);
      await management.putOutbox(outbox);
      const stored = await management.getOutboxForOperation(outbox.operationId);
      assert.ok(stored?.destination.kind === 'thread');
      assert.deepEqual(stored.destination.webDestination, WEB, 'the outbox row');
      assert.deepEqual(stored.destination.wake?.webDestination, WEB, 'the row\'s wake');

      await drainManagementReceiptOutbox({
        management,
        now: () => 1_800_000_000_000,
        deliver: async () => assert.fail('the wake replaces the receipt'),
        wake: (request) => admitSetupWake(request, undefined, {
          stores, gatewayClient: gateway,
          enqueueTurn: async (queued) => { enqueued.push(queued); return { ok: true, value: null }; },
        }),
      });
      assert.ok(enqueued.at(-1)?.turn.setupWake);
      assert.equal(enqueued.at(-1)?.turn.channelId, WEB_CHANNEL);
      assert.deepEqual(enqueued.at(-1)?.turn.webDestination, WEB, 'the wake\'s turn');
    } finally {
      management.close();
      db.close();
    }
  });
});

test('a message in a web conversation that mentions two Agents fans out to no second Agent', async () => {
  await withAdmissionFixture(async ({ stores, enqueued, admission }) => {
    const support = await stores.config.getAgent('agent_support');
    await stores.config.createAgent({
      id: 'agent_billing', name: 'billing', instructions: '', enabled: true, lifecycle: 'active',
      model: 'local-stub/admission-core',
      creatorMembershipId: support.creatorMembershipId!, editPolicy: 'creator_and_admins',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
      slackPresence: {
        requestedHandle: 'billing', normalizedHandle: 'billing', desiredState: 'active',
        health: 'healthy', userGroupId: 'SBILLING',
        avatar: { kind: 'generated', revision: 1, seed: 'billing' },
      },
    });
    const both = `${MENTION} <!subteam^SBILLING|@billing> and you too.`;

    assert.equal((await admitSlackTurn(await admission(dmTurn('6600.000100', both)))).kind, 'admitted');
    assert.equal(enqueued[0]?.turn.coAddressed?.agents.length, 2, 'a Slack DM fans out');

    assert.equal((await admitSlackTurn(await admission(webTurn('6600.000200', both)))).kind, 'admitted');
    assert.deepEqual(enqueued[1]?.turn.webDestination, WEB);
    assert.equal(enqueued[1]?.turn.coAddressed, undefined);
  });
});

test('a reply in a web conversation asks no other Agent, and a web conversation has no front desk', async () => {
  const assignment = {
    runtimeContract: 'chickpea-v1', agentId: 'agent_support', agent: { kind: 'user' },
    teammates: [{ agentId: 'agent_billing', name: 'billing', handle: 'billing' }],
  } as unknown as ResolvedAssignment;
  const asked = async (turn: NormalizedSlackTurn) => {
    let requests = 0;
    const asks = createAgentAskCollector({ turn, assignment, dispatch: async () => { requests += 1; } });
    asks.note({ messageTs: '6700.000200', text: '@billing can you check this order?' });
    await asks.flush('succeeded');
    return requests;
  };
  assert.equal(await asked(dmTurn('6700.000100', MENTION)), 1, 'a Slack DM reply asks');
  assert.equal(await asked(webTurn('6700.000100', MENTION)), 0);

  assert.equal(frontDeskConversation(dmTurn('6700.000100', 'Hello.')), true);
  assert.equal(frontDeskConversation(webTurn('6700.000100', 'Hello.')), false);
});

test('a setup\'s wake from the outbox runs in the web conversation it was asked for in', async () => {
  await withAdmissionFixture(async ({ stores, gateway, enqueued, admission }) => {
    await admitSlackTurn(await admission(webTurn('6300.000100', MENTION)));
    const management = new SqliteManagementStore(':memory:');
    try {
      // The setup's receipt takes its place from the setup's origin.
      let outbox: ManagementReceiptOutboxRecord | undefined;
      const setup = {
        setupOperationId: 'setup_web_1', scopes: [],
        origin: {
          kind: 'slack', workspaceId: 'T1', channelId: WEB_CHANNEL, threadTs: '6300.000100',
          conversationKind: 'im', webDestination: WEB, agentId: 'agent_support',
        },
        target: { targetLabel: 'Tasks', provider: 'api', agentName: 'support' },
      } as unknown as ManagementSetupRecord;
      await completeManagementSetupReceipt({
        completeSetup: async (input: { outbox: ManagementReceiptOutboxRecord }) => {
          outbox = input.outbox;
          return setup;
        },
      } as unknown as ManagementStore, {
        setup, initiator: 'Owner', browserSessionDigest: 'digest', at: 1_800_000_000_000,
        wake: { agentId: 'agent_support', slackUserId: 'U1', conversationKind: 'im', webDestination: WEB, note: 'The key is saved.' },
      } as Parameters<typeof completeManagementSetupReceipt>[1]);
      assert.ok(outbox);
      assert.deepEqual(outbox.destination.kind === 'thread' && outbox.destination.webDestination, WEB, 'the stored receipt');

      await management.putOutbox(outbox);
      const requests: SetupWakeRequest[] = [];
      await drainManagementReceiptOutbox({
        management,
        now: () => 1_800_000_000_000,
        deliver: async () => assert.fail('the wake replaces the receipt'),
        wake: async (request) => {
          requests.push(request);
          return admitSetupWake(request, undefined, {
            stores, gatewayClient: gateway,
            enqueueTurn: async (job) => { enqueued.push(job); return { ok: true, value: null }; },
          });
        },
      });
      assert.deepEqual(requests[0]?.wake.webDestination, WEB, 'the wake request');
      assert.equal(requests[0]?.channelId, WEB_CHANNEL);
      assert.deepEqual(enqueued.at(-1)?.turn.webDestination, WEB, 'the wake\'s turn');
      assert.ok(enqueued.at(-1)?.turn.setupWake);
    } finally {
      management.close();
    }
  });
});

test('an edit of a queued web message is admitted with its message\'s destination', async () => {
  await withAdmissionFixture(async ({ stores, admission }) => {
    const outcome = await admitSlackTurn(await admission(webTurn('6400.000100', MENTION)));
    assert.equal(outcome.kind, 'admitted');
    const edit = await stores.slackState.admitEdit!({
      workspaceId: 'T1', channelId: WEB_CHANNEL, messageTs: '6400.000100', editedTs: '6400.000900',
      userId: 'U1', text: `${MENTION} And one more thing.`, eventId: 'EvEdit6400',
    });
    assert.equal(edit.outcome, 'admitted', edit.outcome === 'refused' ? edit.reason : '');
    assert.ok(edit.outcome === 'admitted');
    assert.deepEqual(edit.job.turn.webDestination, WEB, 'the edit\'s turn');
    assert.ok(edit.job.runId);
    const presentation = await stores.slackState.getRunPresentation!(edit.job.runId);
    assert.deepEqual(presentation?.root.webDestination, WEB, 'the edit\'s presentation');
  });
});
