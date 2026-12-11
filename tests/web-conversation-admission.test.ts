import assert from 'node:assert/strict';
import { test } from 'node:test';
import { admitSlackTurn } from '../src/channels/slack-admission.ts';
import { admitSetupWake } from '../src/channels/slack.ts';
import {
  completeManagementSetupReceipt,
  drainManagementReceiptOutbox,
  type SetupWakeRequest,
} from '../src/management/receipts.ts';
import { type ManagementStore, SqliteManagementStore } from '../src/management/store.ts';
import type { ManagementReceiptOutboxRecord, ManagementSetupRecord } from '../src/management/types.ts';
import type { WebConversationDestination } from '../src/slack/conversation-kind.ts';
import type { NormalizedSlackTurn } from '../src/slack/types.ts';
import type { UiSurfaceRecord } from '../src/slack/ui/surface.ts';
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
