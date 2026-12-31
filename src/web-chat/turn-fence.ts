import { agentDmPlacementFacts } from '../slack/agent-apps/index.ts';
import type { WebTurnAuthority } from '../slack/web-conversation-binding.ts';
import type { SlackTurnAdmission, SlackWebAdmission } from '../channels/slack-admission-contract.ts';
import type {
  SlackCanonicalAdmissionInput, SlackCanonicalAdmissionResult, SlackStateStore, SlackWebTurnAdmissionRequest,
  SlackWebTurnAdmissionResponse,
} from '../slack/claim-store.ts';
import type { SlackInstallationExecutionResolver, WebTurnIdentity } from '../slack/installation-execution.ts';
import type { SlackTransport } from '../slack/transport/types.ts';
import { type WebChatAccess, type WebChatAccessInput, decideWebChatAccess } from './access.ts';
import type { WebChatAuthority, WebChatStore, WebSendTurn } from './types.ts';

/**
 * The chat rule for an admission into a web conversation: a send, a press, a
 * modal submit, a setup wake or a follow-up. Slack is asked through the
 * installation's own transport, since the conversation's answers for no real
 * Channel. True leaves the authority the rule read on `web`, with the means
 * to decide it again; false leaves the refusal.
 */
export async function authorizeWebAdmission(
  admission: Pick<SlackTurnAdmission, 'turn' | 'stores' | 'ask'>,
  web: SlackWebAdmission,
  installationTransport: SlackTransport,
  placementFacts: WebChatAccessInput['placementFacts'],
): Promise<boolean> {
  const { turn, stores } = admission;
  // A web conversation stays with its Agent. Refuse before Slack routing can silence a takeover.
  if (admission.ask?.kind === 'takeover') {
    admission.ask.outcome = 'refused';
    return false;
  }
  const { conversation } = web;
  if (!conversation) {
    web.refusal = 'conversation_replaced';
    return false;
  }
  web.authorize = async () => {
    const decision = await decideWebChatAccess({
      workspaceId: turn.workspaceId,
      agentId: conversation.agentId,
      membershipId: conversation.membershipId,
      slackUserId: turn.userId,
      identity: stores.identity,
      config: stores.config,
      slackMember: (slackUserId) => installationTransport.lookupMember(slackUserId),
      placementFacts,
    }).catch(() => undefined);
    if (decision?.access === 'allowed') {
      web.authority = decision.authority;
      delete web.refusal;
      return true;
    }
    web.refusal = decision?.access === 'denied' ? 'chat_unavailable' : 'unavailable';
    return false;
  };
  if (await web.authorize()) return true;
  console.warn(`[chickpea] web conversation admission refused (${web.refusal})`);
  return false;
}

/**
 * Whether a web turn may still run, asked again where it is dispatched,
 * repaired or reattached, and before its text is classified: its
 * conversation's generation is live, the turn is that conversation's
 * person's, and they pass the whole chat rule now. The store then checks, with
 * the generation, that the authority the rule read is unchanged. `denied`
 * ends the turn; `unavailable`, from a store or Slack that could not answer
 * or an authority that changed meanwhile, leaves it to be asked again.
 */
export async function authorizeWebTurn(input: {
  turn: { workspaceId: string; channelId: string; userId: string; actorMembershipId?: string };
  store: WebChatStore;
  /** Given the authority an allowed turn was decided from. */
  passed?: (authority: WebChatAuthority) => void;
} & Pick<WebChatAccessInput, 'identity' | 'config' | 'slackMember' | 'placementFacts'>): Promise<WebChatAccess> {
  const { turn, store } = input;
  const target = { op: 'describe' as const, workspaceId: turn.workspaceId, channelId: turn.channelId };
  const refusal = (error: string): WebChatAccess => error === 'channel_not_found' ? 'denied' : 'unavailable';
  try {
    const described = await store.execute(target);
    if (!described.ok) return refusal(described.error);
    const { conversation } = described;
    if (conversation.slackUserId !== turn.userId) return 'denied';
    if (turn.actorMembershipId !== undefined && turn.actorMembershipId !== conversation.membershipId) return 'denied';
    const decision = await decideWebChatAccess({
      workspaceId: turn.workspaceId,
      agentId: conversation.agentId,
      membershipId: conversation.membershipId,
      slackUserId: conversation.slackUserId,
      identity: input.identity,
      config: input.config,
      slackMember: input.slackMember,
      placementFacts: input.placementFacts,
    });
    if (decision.access !== 'allowed') return decision.access;
    const unchanged = await store.execute({ ...target, authority: decision.authority });
    if (!unchanged.ok) return refusal(unchanged.error);
    input.passed?.(decision.authority);
    return 'allowed';
  } catch {
    return 'unavailable';
  }
}

/**
 * A web turn's fences where it runs. `authorizeWebTurn` decides the whole
 * chat rule, as the turn is taken up, and keeps the authority it read.
 * `confirmWebTurn` is asked as the turn's dispatch is sent: the store still
 * holds the generation live and reads that same authority. A turn never
 * authorized here is not confirmed.
 */
export function webTurnFence(input: {
  workspaceId: string;
  channelId: string;
  store: WebChatStore;
  stores: () => WebTurnAuthority;
  /** The installation's own Slack: the conversation's client answers for no real Channel. */
  slack: SlackTransport;
}) {
  const { workspaceId, channelId, store, slack } = input;
  let passed: WebChatAuthority | undefined;
  return {
    authorizeWebTurn: async (turn: WebTurnIdentity): Promise<WebChatAccess> => {
      passed = undefined;
      const { identity, config, agentApps } = input.stores();
      return authorizeWebTurn({
        turn,
        store,
        identity, config,
        slackMember: (slackUserId) => slack.lookupMember(slackUserId),
        placementFacts: agentApps
          ? agent => agentDmPlacementFacts(agentApps.env, agent, slack, { config, settings: agentApps.settings })
          : slack,
        passed: (authority) => { passed = authority; },
      });
    },
    async confirmWebTurn(expected?: WebTurnIdentity & { agentId: string }): Promise<boolean> {
      const authority = passed;
      if (!authority) return false;
      const result = await store.execute({ op: 'describe', workspaceId, channelId, authority }).catch(() => undefined);
      if (!result?.ok || passed !== authority) return false;
      if (!expected) return true;
      const chat = result.conversation;
      return chat.workspaceId === expected.workspaceId && chat.channelId === expected.channelId &&
        chat.membershipId === expected.actorMembershipId && chat.slackUserId === expected.userId &&
        chat.agentId === expected.agentId;
    },
  };
}

/**
 * The chat rule for the person a web run answered, asked before that run's
 * presentation is repaired. `resolve` is an executor's bound resolver; one
 * that cannot ask refuses.
 */
export async function authorizeWebRepair(
  resolve: SlackInstallationExecutionResolver,
  root: { workspaceId: string; channelId: string; requesterUserId: string },
): Promise<WebChatAccess> {
  return await (await resolve(root.workspaceId, undefined, root.channelId)).authorizeWebTurn?.({
    workspaceId: root.workspaceId, channelId: root.channelId, userId: root.requesterUserId,
  }) ?? 'denied';
}

const WEB_AUTHORITY_ATTEMPTS = 3;

/**
 * One write of the web conversation's store. A store without the method, or
 * one that refuses, writes nothing and leaves the refusal on `web`. When the
 * membership or the Agent changed since the rule was decided, the rule is
 * decided again: the person may still pass it.
 */
async function askWebStore(
  state: SlackStateStore,
  web: SlackWebAdmission,
  request: (authority: WebChatAuthority) => SlackWebTurnAdmissionRequest,
): Promise<Extract<SlackWebTurnAdmissionResponse, { ok: true }> | undefined> {
  for (let attempt = 1; ; attempt += 1) {
    const response = web.authority
      ? await state.admitWebTurn?.(request(web.authority)) ?? { ok: false as const, error: 'unsupported' as const }
      : { ok: false as const, error: 'authority_changed' as const };
    if (response.ok) return response;
    web.refusal = response.error;
    if (web.refusal !== 'authority_changed' || attempt === WEB_AUTHORITY_ATTEMPTS || !(await web.authorize?.())) break;
  }
  console.warn(`[chickpea] web conversation admission refused (${web.refusal})`);
  return undefined;
}

/**
 * The canonical admission into a web conversation, through its own store
 * method: one transaction checks the generation live and the authority the
 * chat rule read unchanged, then admits.
 */
export async function admitWebCanonically(
  state: SlackStateStore,
  web: SlackWebAdmission,
  input: SlackCanonicalAdmissionInput,
): Promise<SlackCanonicalAdmissionResult> {
  const response = await askWebStore(state, web, (authority) => ({
    kind: 'admit',
    admission: input,
    authority,
    ...(web.send ? { send: web.send } : {}),
    ...(web.browserReply ? { browserReply: web.browserReply } : {}),
    ...(web.declinedProposalId ? { declinedProposalId: web.declinedProposalId } : {}),
    ...(web.judging ? { judging: web.judging } : {}),
  }));
  if (response?.kind !== 'admitted') {
    if (response) web.refusal = 'failed';
    return { claimed: false };
  }
  if (response.result.claimed) web.admitted = response.conversation;
  if (response.stored) web.stored = true;
  if (response.browserAnswered) web.browserAnswered = true;
  if (response.declined) web.declined = true;
  return response.result;
}

/**
 * Stores a send's message before its turn is built, so its words are read
 * only as a message the conversation holds, and holds that message for this
 * admission while it reads them against the change set `proposalId`. True
 * when they may be read now. False for a send admitted before, whose words
 * are read no more, for a message an earlier call read against another
 * change set or one that waits no longer, and for one refused,
 * which leaves its refusal on `web`: another call reading the same message
 * now refuses this one as `judging`.
 */
export async function storeWebSend(
  state: SlackStateStore, web: SlackWebAdmission, turn: WebSendTurn, proposalId: string,
): Promise<boolean> {
  const { send } = web;
  if (!send) return false;
  const judging = web.judging ??= crypto.randomUUID();
  const { workspaceId, channelId, userId, messageTs, threadTs } = turn;
  const response = await askWebStore(state, web, (authority) => ({
    kind: 'store', turn: { workspaceId, channelId, userId, messageTs, threadTs }, authority, send, judging, proposalId,
    ...(web.browserReply ? { browserStepId: web.browserReply.id } : {}),
  }));
  return response?.kind === 'stored' && !response.admitted && response.answers;
}
