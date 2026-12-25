import { errorFacts } from '../observability/error-facts.ts';
import type { SlackWebAdmission } from '../channels/slack-admission-contract.ts';
import type { AppStores, PlatformEnv } from '../config/state-backend.ts';
import type { WebChatAuthority, WebChatConversation, WebChatSend } from './types.ts';

/**
 * How a send ended. `accepted`: its message is stored, by this call or by an
 * earlier one with the same client message id and text, and its turn is
 * queued, or the message was a stop the running turn took. Anything else
 * queued nothing:
 * - `chat_unavailable`: the person may not chat with the Agent, or the
 *   conversation is not theirs.
 * - `chat_not_ready`: the installation's state store admits no web turn yet.
 * - `conversation_replaced`: the generation named is not live.
 * - `duplicate_message`: the client message id was sent before with other text.
 * - `invalid_message`: the client message id is not one the store keeps.
 * - `not_admitted`: admission took no turn for it.
 * - `unavailable`: Slack or a store could not answer, or failed; the caller
 *   may retry with the same client message id. A send whose message was
 *   stored before its turn could be queued ends this way, or as the refusal
 *   that stopped it, and its retry queues the turn.
 */
export type WebChatSendOutcome =
  | { outcome: 'accepted'; conversation: WebChatConversation; duplicate?: true }
  | {
      outcome:
        | 'chat_unavailable' | 'chat_not_ready' | 'conversation_replaced' | 'duplicate_message' | 'invalid_message'
        | 'not_admitted' | 'unavailable';
    };

export interface WebChatSendInput {
  fileId?: string;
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
 * `ts`, to the conversation's own person only, and the DM admission builds
 * the turn on it. That admission decides the whole chat rule before it reads
 * the text, outside any transaction because it awaits Slack; the store then
 * admits the turn only while the authority the rule read is unchanged, in the
 * transaction that stores the message. An authority that changed is decided
 * again there, so an edit of the Agent during a send refuses nothing. A
 * repeat of a send takes the same path, so the rule is decided before
 * anything of the conversation is answered: the message records that it was
 * admitted, so the repeat is a duplicate however old. The conversation
 * answered is one read under the authority the rule passed on, never before:
 * a repeat that cannot be read back so is `unavailable`.
 */
export async function sendWebChatMessage(input: WebChatSendInput): Promise<WebChatSendOutcome> {
  const { stores, workspaceId, channelId, clientMessageId, text, agentId, membershipId, slackUserId } = input;
  const file = input.fileId ? { fileId: input.fileId } : {};
  const prepare = async (authority?: WebChatAuthority) =>
    await stores.slackState.admitWebTurn?.({
      kind: 'prepare', ...file, workspaceId, channelId, person: { agentId, membershipId, slackUserId }, clientMessageId, text,
      ...(authority ? { authority } : {}),
    }) ?? { ok: false as const, error: 'unsupported' as const };
  try {
    const admit = input.admit ?? (await import('./admission.ts')).admitWebConversationMessage;
    for (let attempt = 1; attempt <= SEND_ATTEMPTS; attempt += 1) {
      const prepared = await prepare();
      if (!prepared.ok) return { outcome: refusalOutcome(prepared.error) };
      if (prepared.kind !== 'prepared') return { outcome: 'unavailable' };
      const web = await admit({
        workspaceId,
        channelId,
        slackUserId,
        messageTs: prepared.ts,
        threadTs: prepared.rootTs ?? prepared.ts,
        send: { clientMessageId, text, ...file },
        ...(input.platformEnv ? { platformEnv: input.platformEnv } : {}),
      });
      if (!web) return { outcome: 'unavailable' };
      // The conversation gained a message since the turn was built: built again on the next `ts`.
      if (web.refusal === 'ts_conflict') continue;
      if (web.refusal) return { outcome: refusalOutcome(web.refusal) };
      const duplicate = web.outcome?.kind === 'duplicate';
      if (web.outcome?.kind !== 'admitted' && !duplicate && !web.stored) return { outcome: 'not_admitted' };
      const repeat = duplicate ? { duplicate: true as const } : {};
      // Read again under the authority the rule passed on: the message as stored, and whose it is.
      const stored = await prepare(web.authority).catch(() => undefined);
      if (stored?.ok && stored.kind === 'prepared' && stored.earlier && stored.conversation) {
        return { outcome: 'accepted', conversation: stored.conversation, ...repeat };
      }
      if (stored && !stored.ok && stored.error !== 'authority_changed') return { outcome: refusalOutcome(stored.error) };
      // Not read back: a send this call admitted answers the conversation its admitting transaction read, under
      // that same authority. A repeat of an earlier send has no such reading, and answers nothing of the conversation.
      if (web.admitted) return { outcome: 'accepted', conversation: web.admitted, ...repeat };
      return { outcome: 'unavailable' };
    }
  } catch (error) {
    console.warn('[chickpea] web conversation send failed:', errorFacts(error));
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
    case 'judging':
    case 'failed':
      return 'unavailable';
  }
}
