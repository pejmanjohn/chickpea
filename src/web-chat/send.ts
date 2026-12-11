import type { SlackWebAdmission } from '../channels/slack-admission-contract.ts';
import type { AppStores, PlatformEnv } from '../config/state-backend.ts';
import type { WebChatConversation, WebChatSend } from './types.ts';

/**
 * How a send ended. `accepted`: its message is stored, by this call or by an
 * earlier one with the same client message id and text, and its turn is
 * queued, or the message was a stop the running turn took. Anything else
 * stored nothing:
 * - `chat_unavailable`: the person may not chat with the Agent, or the
 *   conversation is not theirs.
 * - `chat_not_ready`: the installation's state store admits no web turn yet.
 * - `conversation_replaced`: the generation named is not live.
 * - `duplicate_message`: the client message id was sent before with other text.
 * - `invalid_message`: the client message id is not one the store keeps.
 * - `not_admitted`: admission took no turn for it.
 * - `unavailable`: Slack or a store could not answer; the caller may retry.
 */
export type WebChatSendOutcome =
  | { outcome: 'accepted'; conversation: WebChatConversation; duplicate?: true }
  | {
      outcome:
        | 'chat_unavailable' | 'chat_not_ready' | 'conversation_replaced' | 'duplicate_message' | 'invalid_message'
        | 'not_admitted' | 'unavailable';
    };

export interface WebChatSendInput {
  workspaceId: string;
  /** The generation the browser's handle names. */
  channelId: string;
  agentId: string;
  /** The signed-in person: their membership and linked Slack user. */
  membershipId: string;
  slackUserId: string;
  clientMessageId: string;
  text: string;
  stores: Pick<AppStores, 'slackState'>;
  platformEnv?: PlatformEnv;
  /** The DM admission of the message; the Slack channel's own by default. */
  admit?: (message: {
    workspaceId: string;
    channelId: string;
    slackUserId: string;
    messageTs: string;
    threadTs: string;
    send: WebChatSend;
    platformEnv?: PlatformEnv;
  }) => Promise<SlackWebAdmission | undefined>;
}

/** A turn built on a `ts` the conversation outran is built again this many times. */
const SEND_ATTEMPTS = 3;

/**
 * A person's send in their web conversation. The store names the message's
 * `ts`, and the DM admission builds the turn on it. That admission decides
 * the whole chat rule before it reads the text, outside any transaction
 * because it awaits Slack; the store then admits the turn only while the
 * authority the rule read is unchanged, in the transaction that stores the
 * message. An authority that changed is decided again there, so an edit of
 * the Agent during a send refuses nothing.
 */
export async function sendWebChatMessage(input: WebChatSendInput): Promise<WebChatSendOutcome> {
  const { stores, workspaceId, channelId, clientMessageId, text } = input;
  const admit = input.admit ?? (await import('../channels/slack.ts')).admitWebConversationMessage;
  const prepare = async () =>
    await stores.slackState.admitWebTurn?.({ kind: 'prepare', workspaceId, channelId, clientMessageId, text }) ??
      { ok: false as const, error: 'unsupported' as const };
  for (let attempt = 1; attempt <= SEND_ATTEMPTS; attempt += 1) {
    const prepared = await prepare();
    if (!prepared.ok) return { outcome: refusalOutcome(prepared.error) };
    if (prepared.kind !== 'prepared') return { outcome: 'unavailable' };
    const { conversation } = prepared;
    if (conversation.agentId !== input.agentId || conversation.membershipId !== input.membershipId ||
        conversation.slackUserId !== input.slackUserId) {
      return { outcome: 'chat_unavailable' };
    }
    if (prepared.earlier) return { outcome: 'accepted', conversation, duplicate: true };
    const web = await admit({
      workspaceId,
      channelId,
      slackUserId: input.slackUserId,
      messageTs: prepared.ts,
      threadTs: conversation.rootTs ?? prepared.ts,
      send: { clientMessageId, text },
      ...(input.platformEnv ? { platformEnv: input.platformEnv } : {}),
    });
    if (!web) return { outcome: 'unavailable' };
    if (web.stored) {
      const stored = await prepare().catch(() => undefined);
      return { outcome: 'accepted', conversation: stored?.ok ? stored.conversation : conversation };
    }
    // The conversation gained a message, or another send of this id won: the next pass reads which.
    if (web.refusal === 'ts_conflict' || web.outcome?.kind === 'duplicate') continue;
    return { outcome: web.refusal === undefined ? 'not_admitted' : refusalOutcome(web.refusal) };
  }
  return { outcome: 'unavailable' };
}

function refusalOutcome(refusal: NonNullable<SlackWebAdmission['refusal']>): Exclude<WebChatSendOutcome['outcome'], 'accepted'> {
  switch (refusal) {
    case 'conversation_replaced':
    case 'duplicate_message':
    case 'invalid_message':
    case 'chat_unavailable':
    case 'unavailable':
      return refusal;
    case 'unsupported':
      return 'chat_not_ready';
    // Still changing after it was decided again: nobody lost access, and the send may be tried again.
    case 'authority_changed':
    case 'ts_conflict':
    case 'failed':
      return 'unavailable';
  }
}
