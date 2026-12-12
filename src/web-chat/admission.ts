import { hostAddressedExecution, processSlackEvent, type admitSetupWake } from '../channels/slack.ts';
import type { SlackWebAdmission } from '../channels/slack-admission-contract.ts';
import { type AppStores, type PlatformEnv, getWebChatStore, resolveStores } from '../config/state-backend.ts';
import type { OAuthContinuation, OAuthResumeOutcome } from '../connections/types.ts';
import { OAUTH_RESUME_TEXT, oauthResumeTurnJobId } from '../slack/turn-jobs.ts';
import type { NormalizedSlackTurn, SlackEventFixture } from '../slack/types.ts';
import { isWebConversationId } from '../slack/web-conversation-id.ts';
import type { WebChatSend } from './types.ts';

type Provided = Parameters<typeof admitSetupWake>[2];

/**
 * The web conversation a turn's channel id names, while its generation is
 * live and the turn is its person's. Undefined anywhere else. `unavailable`
 * for a store that could not say: nothing is admitted, and nothing is
 * concluded about the generation.
 */
export async function liveWebConversation(
  stores: AppStores,
  platformEnv: PlatformEnv | undefined,
  turn: NormalizedSlackTurn,
): Promise<SlackWebAdmission['conversation'] | 'unavailable'> {
  if (!isWebConversationId(turn.channelId)) return undefined;
  const described = await (stores.webChat ?? getWebChatStore(platformEnv))
    .execute({ op: 'describe', workspaceId: turn.workspaceId, channelId: turn.channelId })
    .catch(() => undefined);
  if (!described?.ok) return described?.error === 'channel_not_found' ? undefined : 'unavailable';
  if (described.conversation.slackUserId !== turn.userId) return undefined;
  const { agentId, membershipId } = described.conversation;
  return { agentId, membershipId };
}

/**
 * Admit a person's message in a web conversation as a DM to the
 * conversation's Agent: the Slack DM path, with the event the host names and
 * the message stored by the admission's own transaction. Returns how the
 * admission ended; `undefined` when the workspace cannot run a turn now.
 */
export async function admitWebConversationMessage(input: {
  workspaceId: string;
  channelId: string;
  slackUserId: string;
  /** The `ts` the web conversation store named for the message, and the thread's root. */
  messageTs: string;
  threadTs: string;
  send: WebChatSend;
  platformEnv?: PlatformEnv;
  provided?: Provided;
}): Promise<SlackWebAdmission | undefined> {
  const { platformEnv, provided, send } = input;
  const stores = provided?.stores ?? resolveStores(platformEnv);
  const host = await hostAddressedExecution(input.workspaceId, stores, platformEnv, provided);
  if (!host) return undefined;
  const web: SlackWebAdmission = { send };
  const payload: SlackEventFixture = {
    token: '',
    team_id: input.workspaceId,
    api_app_id: host.installation.appId ?? '',
    event_id: `web:${input.channelId}:${send.clientMessageId}`,
    event_time: Math.floor(Number(input.messageTs)),
    type: 'event_callback',
    event: {
      type: 'message',
      channel: input.channelId,
      channel_type: 'im',
      ts: input.messageTs,
      ...(input.threadTs === input.messageTs ? {} : { thread_ts: input.threadTs }),
      user: input.slackUserId,
      text: send.text,
      ...(send.fileId ? { files: [{ id: send.fileId }] } : {}),
    },
  };
  const execution = host.execution && provided?.enqueueTurn ? { ...host.execution, enqueueTurn: provided.enqueueTurn } : host.execution;
  await processSlackEvent(payload, platformEnv, execution, undefined, undefined, undefined, web);
  return web;
}

/**
 * Continue a web conversation's task once its person finished a connection's
 * authorization: one turn in the conversation's thread, as that person, for
 * the Agent the task ran as. It is admitted like every web turn, so the chat
 * rule is decided now and the store admits it only into the live generation
 * of that person and Agent, for a continuation the task itself asked for in
 * that generation's thread. `refused` is final. A store, Slack or
 * installation that cannot answer now throws, and the caller asks again.
 */
export async function resumeWebTurnAfterOAuth(
  continuation: OAuthContinuation,
  platformEnv?: PlatformEnv,
  provided?: Provided,
): Promise<OAuthResumeOutcome> {
  const { workspaceId, channelId } = continuation;
  const stores = provided?.stores ?? resolveStores(platformEnv);
  const described = await (stores.webChat ?? getWebChatStore(platformEnv)).execute({ op: 'describe', workspaceId, channelId });
  if (!described.ok) {
    if (described.error === 'channel_not_found') return 'refused';
    throw new Error('The web conversation store did not answer.');
  }
  const { conversation } = described;
  // The task that asked, in this conversation's own thread: coordinates a browser supplied resume nothing here.
  if (
    !continuation.taskVerified || conversation.membershipId !== continuation.actorMembershipId ||
    conversation.agentId !== continuation.agentId || !conversation.rootTs ||
    ![conversation.rootTs, 'dm'].includes(continuation.threadTs)
  ) {
    return 'refused';
  }
  const host = await hostAddressedExecution(workspaceId, stores, platformEnv, provided);
  if (!host) throw new Error('The workspace cannot run a turn now.');
  const id = oauthResumeTurnJobId(continuation.id);
  const now = Date.now();
  const messageTs = `${Math.floor(now / 1000)}.${String((now % 1000) * 1000).padStart(6, '0')}`;
  const threadTs = conversation.rootTs;
  const turn: NormalizedSlackTurn = {
    workspaceId,
    channelId,
    eventId: id,
    text: OAUTH_RESUME_TEXT,
    userId: conversation.slackUserId,
    messageTs,
    threadTs,
    source: 'agent_mention',
    contextMode: 'thread',
    channelType: 'im',
    interactionIntent: { disposition: 'reply', reason: 'substantive_request' },
  };
  const web: SlackWebAdmission = {};
  await processSlackEvent({
    token: '',
    team_id: workspaceId,
    api_app_id: host.installation.appId ?? '',
    event_id: id,
    event_time: Math.floor(now / 1000),
    type: 'event_callback',
    event: { type: 'message', channel: channelId, channel_type: 'im', ts: messageTs, thread_ts: threadTs, user: turn.userId, text: turn.text },
  }, platformEnv, host.execution, undefined, {
    kind: 'ask',
    turn,
    targetAgentId: continuation.agentId,
    messageKey: id,
    ...(provided?.enqueueTurn ? { enqueueTurn: provided.enqueueTurn } : {}),
  }, undefined, web);
  if (web.refusal === 'chat_unavailable' || web.refusal === 'conversation_replaced') return 'refused';
  // A repeat finds the claims the first admission of this continuation took.
  if (!web.refusal && (web.outcome?.kind === 'admitted' || web.outcome?.kind === 'duplicate')) return 'admitted';
  throw new Error('The web conversation did not admit the resumed task now.');
}
