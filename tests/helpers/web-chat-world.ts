import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { TurnJob } from '../../src/config/state-rpc.ts';
import { SqliteSlackStateStore } from '../../src/slack/claim-store.ts';
import { createGatewaySlackWebClient } from '../../src/slack/gateway/web-client.ts';
import {
  verifySlackInstallationTurnAccess,
  type SlackInstallationExecutionContext,
  type SlackInstallationExecutionResolver,
} from '../../src/slack/installation-execution.ts';
import { createGatewaySlackTransport } from '../../src/slack/transport/gateway.ts';
import type { SlackTransport } from '../../src/slack/transport/types.ts';
import { bindWebConversation } from '../../src/slack/web-conversation-binding.ts';
import { promisify } from '../../src/state/async-facade.ts';
import { openStateDb, type NodeStateDb } from '../../src/state/node-state-db.ts';
import { admitWebConversationMessage } from '../../src/web-chat/admission.ts';
import { sendWebChatMessage, type WebChatSendInput } from '../../src/web-chat/send.ts';
import { WebChatStoreLogic } from '../../src/web-chat/store.ts';
import { authorizeWebRepair } from '../../src/web-chat/turn-fence.ts';
import { type AdmissionFixture, withAdmissionFixture } from './admission-fixture.ts';

export interface World extends AdmissionFixture {
  db: NodeStateDb;
  logic: WebChatStoreLogic;
  channelId: string;
  membershipId: string;
  /** What Slack says of the person now, over the workspace's full member. */
  slack: { user: Record<string, unknown>; fails: boolean; asked: string[] };
  send(clientMessageId: string, text: string, overrides?: Partial<WebChatSendInput>): ReturnType<typeof sendWebChatMessage>;
  /** A web turn's preflight where it would be dispatched, repaired or reattached. */
  dispatch(turn: TurnJob['turn']): Promise<void>;
  /** Whether the run the conversation's person started may have its presentation repaired. */
  mayRepair(): Promise<'allowed' | 'denied' | 'unavailable'>;
  /** The executor's resolver: the installation's context, bound to the conversation it is asked for. */
  resolve: SlackInstallationExecutionResolver;
  /** What the web entry point passes its admission, so nothing runs here. */
  provided: NonNullable<Parameters<typeof admitWebConversationMessage>[0]['provided']>;
  /** The keys of the claims held now. */
  claims(): string[];
  messages(channelId?: string): Array<{ ts: string; text: string; thread: string | null }>;
  count(table: string, channelId?: string): number;
}

/**
 * An installation whose stores share one database file, as they do in
 * service, with a live web conversation for the Agent's creator. The stores
 * are asked as a build that runs web turns: this build's own level is raised
 * by its own change.
 */
export async function withWorld(run: (world: World) => Promise<void>, level = 1): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-web-executor-'));
  const stateDbPath = join(directory, 'state.db');
  try {
    await withAdmissionFixture(async (fixture) => {
      const db = openStateDb(stateDbPath);
      const logic = new WebChatStoreLogic(db, Date.now, 1);
      fixture.stores.webChat = promisify(logic, { close: () => undefined });
      const state = new SqliteSlackStateStore(stateDbPath, Date.now, { webConversationLevel: level });
      fixture.stores.slackState = state;
      const support = await fixture.stores.config.getAgent('agent_support');
      const membershipId = support.creatorMembershipId!;
      const { channelId } = logic.open({ workspaceId: 'T1', agentId: 'agent_support', membershipId, slackUserId: 'U1' });
      const { stores, gateway, enqueued } = fixture;
      const slack: World['slack'] = { user: {}, fails: false, asked: [] };
      const call = gateway.call.bind(gateway) as (operation: string, ...rest: unknown[]) => Promise<{ user?: object }>;
      (gateway as unknown as { call: typeof call }).call = async (operation, ...rest) => {
        slack.asked.push(operation);
        if (operation !== 'users.info') return call(operation, ...rest);
        if (slack.fails) throw new Error('Slack did not answer.');
        return { user: { ...(await call(operation, ...rest)).user, ...slack.user } };
      };
      // An executor's resolver: the installation's context, bound to the turn's conversation with the stores the rule reads.
      const context: SlackInstallationExecutionContext & { transport: SlackTransport } = {
        workspaceId: 'T1', transportMode: 'gateway', sharedAppReads: false, botUserId: 'UBOT',
        transport: createGatewaySlackTransport(gateway), client: createGatewaySlackWebClient(gateway),
      };
      const resolve: SlackInstallationExecutionResolver = (_workspaceId, _run, conversation) => bindWebConversation(
        context, 'T1', conversation, () => stores.webChat!, () => ({ identity: stores.identity, config: stores.config }),
      );
      const provided: World['provided'] = {
        stores,
        gatewayClient: gateway,
        enqueueTurn: async (job: TurnJob) => {
          enqueued.push(job);
          return { ok: true, value: null };
        },
      };
      const world: World = {
        ...fixture,
        db,
        resolve,
        provided,
        claims: () => db.all('SELECT key FROM slack_claims ORDER BY key').map((row) => String(row.key)),
        logic,
        channelId,
        membershipId,
        slack,
        send: (clientMessageId, text, overrides = {}) => sendWebChatMessage({
          workspaceId: 'T1', channelId, agentId: 'agent_support', membershipId, slackUserId: 'U1',
          clientMessageId, text, stores,
          admit: (message) => admitWebConversationMessage({ ...message, provided }),
          ...overrides,
        }),
        dispatch: async (turn) => verifySlackInstallationTurnAccess(await resolve('T1', undefined, turn.channelId), turn),
        mayRepair: () => authorizeWebRepair(resolve, { workspaceId: 'T1', channelId, requesterUserId: 'U1' }),
        messages: (id = channelId) => db.all(
          'SELECT ts, text, thread_ts FROM web_chat_messages WHERE channel_id = ? ORDER BY ts', id,
        ).map((row) => ({ ts: String(row.ts), text: String(row.text), thread: row.thread_ts === null ? null : String(row.thread_ts) })),
        count: (table, id = channelId) => Number(db.get(
          table === 'turn_jobs'
            ? 'SELECT COUNT(*) AS n FROM turn_jobs WHERE thread_key LIKE ?'
            : `SELECT COUNT(*) AS n FROM ${table} WHERE channel_id = ?`,
          table === 'turn_jobs' ? `T1:${id}:%` : id,
        )?.n),
      };
      try {
        await run(world);
      } finally {
        state.close();
        db.close();
      }
    }, { stateDbPath });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
