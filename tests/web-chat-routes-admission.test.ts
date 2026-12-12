import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { Hono } from 'hono';

import { createAdminRoutes } from '../src/admin/routes.ts';
import type { AdminAuthenticationService } from '../src/auth/types.ts';
import { pressWebConversationControl, submitWebConversationModal } from '../src/channels/slack.ts';
import { admitWebConversationMessage } from '../src/web-chat/admission.ts';
import { createBrowserAction, getBrowserAction } from '../src/browser/actions.ts';
import { conversationThreadTs } from '../src/slack/thread-key.ts';
import type { AgentSnapshotStore } from '../src/config/snapshot-store.ts';
import type { AuthControl, IdentityStore } from '../src/identity/types.ts';
import { AGENT_CHANNEL_ADD_ACTION } from '../src/slack/agent-channel-offer.ts';
import { SqliteSlackStateStore } from '../src/slack/claim-store.ts';
import { createGatewaySlackTransport } from '../src/slack/transport/gateway.ts';
import { renderUiSurface } from '../src/slack/ui/render.ts';
import type { UiSurfaceRecord } from '../src/slack/ui/surface.ts';
import { promisify } from '../src/state/async-facade.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { WebChatStoreLogic } from '../src/web-chat/store.ts';
import { type AdmissionFixture, withAdmissionFixture } from './helpers/admission-fixture.ts';

const ORIGIN = 'http://localhost';
type Json = Record<string, any>;

interface Lane extends AdmissionFixture {
  logic: WebChatStoreLogic;
  /** The state database the turn store and the chat store share. */
  db: ReturnType<typeof openStateDb>;
  request(route: string, init?: { key?: string; body?: Json; query?: string }): Promise<{ status: number; body: Json }>;
}

/** Admin's chat routes over a gateway installation's own stores, with the Slack channel's real admission and press handler. */
async function withChatLane(run: (lane: Lane) => Promise<void>, stateClockAheadMs = 0): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-web-chat-lane-'));
  const stateDbPath = join(directory, 'state.db');
  try {
    await withAdmissionFixture(async (fixture) => {
      const { stores, gateway, enqueued } = fixture;
      const db = openStateDb(stateDbPath);
      const stateNow = () => Date.now() + stateClockAheadMs;
      const logic = new WebChatStoreLogic(db, stateNow, 1);
      stores.webChat = promisify(logic, { close: () => db.close() });
      const state = new SqliteSlackStateStore(stateDbPath, stateNow, { webConversationLevel: 1 });
      stores.slackState = state;
      const owner = await stores.identity.resolveSlackIdentity('T1', 'U1');
      assert.ok(owner);
      const control = {
        installationId: 'installation_test', authMode: 'slack_active', healthGate: 'normal', canonicalAdminOrigin: ORIGIN,
        betterAuthOrganizationId: 'better_auth_org_test', revision: 1, createdAt: 1, updatedAt: 1,
      } as AuthControl;
      const identity = new Proxy(stores.identity, {
        get(target, property, receiver) {
          if (property === 'getAuthControl') return async () => control;
          if (property === 'getOrganization') return async () => ({ ...await target.getOrganization(), canonicalAdminOrigin: ORIGIN });
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as IdentityStore;
      const authService: AdminAuthenticationService = {
        authenticateRequest: async () => ({
          userId: owner.user.id, membershipId: owner.membership.id, organizationId: owner.membership.organizationId,
          role: owner.membership.role, authenticatorKind: 'better_auth', credentialId: 'session', correlationId: 'request', machine: false,
        }),
      };
      const provided = {
        stores,
        gatewayClient: gateway,
        enqueueTurn: async (job: (typeof enqueued)[number]) => {
          enqueued.push(job);
          return { ok: true as const, value: null };
        },
      };
      const app = new Hono();
      app.route('/', createAdminRoutes({
        store: stores.config, settings: stores.settings, management: stores.management, identity, authService,
        slackState: stores.slackState,
        snapshots: { listLiveRootsByAgent: async () => [] } as unknown as AgentSnapshotStore,
        slackTransport: createGatewaySlackTransport(gateway),
        webChat: {
          webChat: stores.webChat,
          level: async () => 1,
          secret: 'the-installation-secret',
          admit: (message) => admitWebConversationMessage({ ...message, provided }),
          press: (action) => pressWebConversationControl(action, undefined, provided),
          submit: (submission, channelId) => submitWebConversationModal(submission, channelId, undefined, provided),
        },
      }));
      try {
        await run({
          ...fixture,
          logic,
          db,
          async request(route, init = {}) {
            const response = await app.request(`${ORIGIN}/admin/api/agents/agent_support/chat${route}${init.query ? `?${init.query}` : ''}`, {
              method: init.body ? 'POST' : 'GET',
              headers: {
                origin: ORIGIN, 'sec-fetch-site': 'same-origin',
                ...(init.body ? { 'content-type': 'application/json', 'idempotency-key': init.key ?? '' } : {}),
              },
              ...(init.body ? { body: JSON.stringify(init.body) } : {}),
            });
            return { status: response.status, body: await response.json() as Json };
          },
        });
      } finally {
        state.close();
        db.close();
      }
    }, { stateDbPath });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('a send through the route is admitted as a DM turn for the Agent, as the signed-in person, and stored once', async () => {
  await withChatLane(async ({ request, enqueued, logic }) => {
    const { body: { conversation } } = await request('');
    const sent = await request('/messages', { key: 'message-1', body: { conversation, text: 'What is on today?' } });
    assert.deepEqual(sent, { status: 200, body: { conversation, revision: 1, accepted: true } });

    const [job] = enqueued;
    assert.ok(job);
    const channelId = job.turn.channelId;
    assert.match(channelId, /^Dweb_/);
    assert.deepEqual(
      [job.assignment.agentId, job.turn.userId, job.turn.channelType, job.turn.text],
      ['agent_support', 'U1', 'im', 'What is on today?'],
    );
    const stored = logic.read({ workspaceId: 'T1', channelId, viewerSlackUserId: 'U1' });
    assert.ok(stored.ok);
    assert.deepEqual(stored.messages?.map(({ ts, text, clientMessageId }) => [ts, text, clientMessageId]), [
      [job.turn.messageTs, 'What is on today?', 'message-1'],
    ]);

    assert.deepEqual(await request('/messages', { key: 'message-1', body: { conversation, text: 'What is on today?' } }), sent);
    assert.equal(enqueued.length, 1, 'a retry admits no second turn');
    assert.equal((await request('', { query: `since=0` })).body.running, true, 'the queued turn shows as running');
  });
});

test('a press on a card is admitted through the Slack click handler as the person\'s answer, once', async () => {
  await withChatLane(async ({ request, enqueued, logic, stores }) => {
    const { body: { conversation } } = await request('');
    await request('/messages', { key: 'message-1', body: { conversation, text: 'Should we raise the budget?' } });
    const { channelId, messageTs: rootTs } = enqueued[0]!.turn;
    const surface: UiSurfaceRecord = {
      id: 'c'.repeat(32), namespace: 'ui', workspaceId: 'T1', channelId, threadTs: rootTs, conversationThreadTs: rootTs,
      conversationKind: 'im', agentId: 'agent_support', turnJobId: `msg:${channelId}:${rootTs}`, requesterUserId: 'U1',
      spec: { kind: 'question', question: { question: 'Raise the daily budget?', options: [{ label: 'Raise it' }, { label: 'Keep it' }] } },
      status: 'pending_delivery', createdAt: Date.now(), updatedAt: Date.now(), expiresAt: Date.now() + 60_000,
    } as UiSurfaceRecord;
    await stores.slackState.executeUiSurface!({ kind: 'put_surface', record: surface });
    const posted = logic.execute({
      op: 'post', workspaceId: 'T1', channelId, botUserId: 'UBOT', threadTs: rootTs, senderName: 'support', ...renderUiSurface(surface),
    });
    assert.ok(posted.ok);

    const { body: drawn } = await request('');
    const card = drawn.messages[1];
    const buttons = card.blocks.flatMap((block: Json) => block.elements ?? []).filter((element: Json) => element.type === 'button');
    assert.deepEqual(buttons.map((button: Json) => button.text.text), ['Raise it', 'Keep it', 'Something else…']);
    const pressBody = { conversation, message: card.key, messageRevision: card.revision, control: buttons[0].token };

    const opened = await request('/press', { key: 'press-0', body: { ...pressBody, control: buttons[2].token } });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    assert.equal(enqueued.length, 1, 'a control that opens a modal queues no turn');
    const { body: { modal } } = await request('');
    assert.equal(modal.title.text, 'Your answer', 'the web conversation client opens it: this gateway refuses any views call');
    const dismissed = await request('/press', {
      key: 'press-0-close', body: { conversation, message: modal.key, messageRevision: modal.revision, dismiss: true },
    });
    assert.equal(dismissed.status, 200, JSON.stringify(dismissed.body));
    assert.equal((await request('')).body.modal, null);
    assert.equal(enqueued.length, 1);

    const pressed = await request('/press', { key: 'press-1', body: pressBody });
    assert.equal(pressed.status, 200, JSON.stringify(pressed.body));
    assert.equal(enqueued.length, 2, 'the answer is a turn');
    assert.deepEqual(
      [enqueued[1]!.assignment.agentId, enqueued[1]!.turn.userId, enqueued[1]!.turn.channelId, enqueued[1]!.turn.uiResponse?.choice],
      ['agent_support', 'U1', channelId, 0],
    );

    const { body: after } = await request('', { query: `since=${drawn.revision}` });
    const redrawn = after.messages.find((message: Json) => message.key === card.key);
    assert.ok(redrawn && redrawn.revision > card.revision, 'the card is redrawn in the conversation as answered');
    assert.doesNotMatch(JSON.stringify(redrawn), /"token"/, 'and offers no control');

    assert.deepEqual(await request('/press', { key: 'press-1', body: pressBody }), pressed, 'a repeat of the key gets the first answer');
    assert.deepEqual(await request('/press', { key: 'press-2', body: pressBody }), { status: 409, body: { error: 'stale_control' } });
    assert.equal(enqueued.length, 2);
  });
});

test('a press on a card that expired on screen is stale, queues nothing, and is not the answer a retry of its key gets', async () => {
  await withChatLane(async ({ request, enqueued, logic, stores }) => {
    const { body: { conversation } } = await request('');
    await request('/messages', { key: 'message-1', body: { conversation, text: 'Should we raise the budget?' } });
    const { channelId, messageTs: rootTs } = enqueued[0]!.turn;
    const surface: UiSurfaceRecord = {
      id: 'e'.repeat(32), namespace: 'ui', workspaceId: 'T1', channelId, threadTs: rootTs, conversationThreadTs: rootTs,
      conversationKind: 'im', agentId: 'agent_support', turnJobId: `msg:${channelId}:${rootTs}`, requesterUserId: 'U1',
      spec: { kind: 'question', question: { question: 'Raise the daily budget?', options: [{ label: 'Raise it' }, { label: 'Keep it' }] } },
      status: 'pending_delivery', createdAt: Date.now() - 120_000, updatedAt: Date.now() - 120_000, expiresAt: Date.now() - 60_000,
    } as UiSurfaceRecord;
    await stores.slackState.executeUiSurface!({ kind: 'put_surface', record: surface });
    const posted = logic.execute({
      op: 'post', workspaceId: 'T1', channelId, botUserId: 'UBOT', threadTs: rootTs, senderName: 'support', ...renderUiSurface(surface),
    });
    assert.ok(posted.ok);
    const { body: drawn } = await request('');
    const card = drawn.messages[1];
    const [button] = card.blocks.flatMap((block: Json) => block.elements ?? []).filter((element: Json) => element.type === 'button');
    const pressBody = { conversation, message: card.key, messageRevision: card.revision, control: button.token };

    const stale = { status: 409, body: { error: 'stale_control' } };
    assert.deepEqual(await request('/press', { key: 'press-1', body: pressBody }), stale);
    assert.equal(enqueued.length, 1, 'no turn');
    const { body: after } = await request('', { query: `since=${drawn.revision}` });
    const redrawn = after.messages.find((message: Json) => message.key === card.key);
    assert.ok(redrawn && redrawn.revision > card.revision, 'the next read gives the card as it is now');
    assert.doesNotMatch(JSON.stringify(redrawn), /"token"/);
    assert.deepEqual(await request('/press', { key: 'press-1', body: pressBody }), stale, 'the retry is decided again, not answered 200');
  });
});

test('a press on a browser step\'s card answers that step alone, with its turn: an older card leaves the step that replaced it as it is', async () => {
  await withChatLane(async ({ request, enqueued, logic, stores }) => {
    const { body: { conversation } } = await request('');
    await request('/messages', { key: 'message-1', body: { conversation, text: 'Change my plan' } });
    const { turn } = enqueued[0]!;
    const { channelId, messageTs: rootTs } = turn;
    const owner = await stores.identity.resolveSlackIdentity('T1', 'U1');
    const step = async (name: string) => {
      const action = await createBrowserAction(stores.settings, {
        workspaceId: 'T1', channelId, threadTs: conversationThreadTs(turn, 'chickpea-v1'), agentId: 'agent_support',
        actorSlackUserId: 'U1', actorMembershipId: owner!.membership.id, loginId: `wl_${'a'.repeat(32)}`, host: 'billing.example.com',
        url: 'https://billing.example.com/plan', title: 'Plan', ref: 'e4', role: 'button', name, occurrence: 0, action: 'click',
        description: `click "${name}"`,
      });
      const surface = {
        id: action.id, namespace: 'host', workspaceId: 'T1', channelId, threadTs: rootTs, conversationThreadTs: rootTs,
        conversationKind: 'im', agentId: 'agent_support', turnJobId: `msg:${channelId}:${rootTs}`, requesterUserId: 'U1',
        spec: { kind: 'approval', approval: 'browser_step', browserActionId: action.id, description: action.description, host: action.host },
        status: 'pending_delivery', createdAt: Date.now(), updatedAt: Date.now(), expiresAt: Date.now() + 60_000,
      } as UiSurfaceRecord;
      await stores.slackState.executeUiSurface!({ kind: 'put_surface', record: surface });
      assert.ok(logic.execute({
        op: 'post', workspaceId: 'T1', channelId, botUserId: 'UBOT', threadTs: rootTs, senderName: 'support', ...renderUiSurface(surface),
      }).ok);
      return action.id;
    };
    // Each step replaces the one before it as the step the thread is holding.
    const [first, second, live] = [await step('Downgrade'), await step('Cancel plan'), await step('Confirm change')];
    const { body: drawn } = await request('');
    const cards = drawn.messages.slice(1).map((message: Json) => ({
      message,
      buttons: message.blocks.flatMap((block: Json) => block.elements ?? []).filter((element: Json) => element.type === 'button'),
    }));
    assert.deepEqual(cards.map(({ buttons }: Json) => buttons.length), [2, 2, 2]);
    const pressCard = (card: Json, button: number, key: string) => request('/press', {
      key, body: { conversation, message: card.message.key, messageRevision: card.message.revision, control: card.buttons[button].token },
    });
    const statuses = async () => Promise.all([first, second, live].map(async (id) => (await getBrowserAction(stores.settings, id))?.status));

    const stale = { status: 409, body: { error: 'stale_control' } };
    assert.deepEqual(await pressCard(cards[0], 1, 'press-1'), stale, 'the older card\'s second button');
    assert.deepEqual(await pressCard(cards[1], 0, 'press-2'), stale, 'the older card\'s first button');
    assert.deepEqual(await statuses(), ['pending', 'pending', 'pending'], 'the step that replaced them is untouched');
    assert.equal(enqueued.length, 1);

    const approved = await pressCard(cards[2], 0, 'press-3');
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.deepEqual(await statuses(), ['pending', 'pending', 'approved']);
    assert.equal(enqueued.length, 2);
    assert.equal(enqueued[1]!.turn.approvedBrowserActionId, live);
  });
});

for (const [skew, aheadMs] of [['2 s behind', -2_000], ['2 s ahead of', 2_000]] as const) {
  test(`a Stop repeated after its turn ended stops no turn sent after it, with the state store's clock ${skew} the route's`, async () => {
    await withChatLane(async ({ request, stores, db }) => {
      const { body: { conversation } } = await request('');
      const send = (key: string) => request('/messages', { key, body: { conversation, text: 'Run something long' } });
      const stopped = () => db.all('SELECT stop_json FROM turn_jobs').map((row) => row.stop_json !== null);
      assert.equal((await send('message-1')).status, 200);

      const retire = stores.slackState.retireWebChat!.bind(stores.slackState);
      stores.slackState.retireWebChat = async (asked) => {
        stores.slackState.retireWebChat = retire;
        await retire(asked);
        throw new Error('The state store did not answer.');
      };
      assert.equal((await request('/stop', { key: 'stop-1', body: { conversation } })).status, 503);
      assert.deepEqual(stopped(), [true], 'the first turn was stopped, and the answer lost');

      db.run('DELETE FROM turn_jobs');
      assert.equal((await send('message-2')).status, 200);
      assert.equal((await request('/stop', { key: 'stop-1', body: { conversation } })).status, 200, 'the repeat is answered');
      assert.deepEqual(stopped(), [false], 'and leaves the second turn running');

      assert.equal((await request('/stop', { key: 'stop-2', body: { conversation } })).status, 200);
      assert.deepEqual(stopped(), [true], 'a Stop pressed now stops it');
      assert.equal((await send('message-3')).status, 200);
      assert.deepEqual(stopped(), [true, false], 'and holds back no turn sent after it');
    }, aheadMs);
  });
}

test('a press the Channel-add handler refuses is a refusal, not an answer', async () => {
  await withChatLane(async ({ request, enqueued, logic }) => {
    const { body: { conversation } } = await request('');
    await request('/messages', { key: 'message-1', body: { conversation, text: 'Hello' } });
    const { channelId, messageTs: rootTs } = enqueued[0]!.turn;
    const posted = logic.execute({
      op: 'post', workspaceId: 'T1', channelId, botUserId: 'UBOT', threadTs: rootTs, senderName: 'support', text: 'Add it?',
      blocks: [{
        type: 'actions', block_id: AGENT_CHANNEL_ADD_ACTION,
        elements: [{ type: 'button', action_id: AGENT_CHANNEL_ADD_ACTION, value: 'agent_missing', text: { type: 'plain_text', text: 'Add' } }],
      }],
    });
    assert.ok(posted.ok);
    const { body: drawn } = await request('');
    const card = drawn.messages[1];
    const [button] = card.blocks[0].elements;
    const pressed = await request('/press', {
      key: 'press-1', body: { conversation, message: card.key, messageRevision: card.revision, control: button.token },
    });
    assert.deepEqual(pressed, { status: 503, body: { error: 'unavailable' } });
  });
});
