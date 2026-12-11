import { resolveBrowserActionReply } from '../browser/actions.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import type { ResolvedAssignment } from '../config/types.ts';
import {
  stripResolvedSlackCommandAddress,
  type SlackCommandAddress,
} from './command-address.ts';
import { slackBrowserActionReply } from './interaction-intent.ts';
import { conversationThreadTs } from './thread-key.ts';
import type { NormalizedSlackTurn } from './types.ts';

/**
 * Admission for an exact "approve" or "stop" that answers a browser step the
 * routed Agent is holding for this same person in this same thread. On a
 * match the pending action is answered, an approval is stamped onto the turn
 * (bound to this message), and the turn is marked to reach the Agent, which
 * reads the reply. Returns the answered action, or undefined when the reply
 * answered nothing. Admission asks this before it treats a typed "stop" as a
 * run stop: a "stop" that answers the sender's own pending step declines that
 * step and the run continues (R21); any other stop phrase stops the run.
 */
export async function admitSlackBrowserActionReply(input: {
  turn: NormalizedSlackTurn;
  assignment: Pick<ResolvedAssignment, 'agent' | 'runtimeContract'>;
  settings: SettingsStore;
  actorMembershipId?: string | undefined;
  /** The routed Agent's handle and the base app, stripped like a stop phrase's (R2). */
  address?: SlackCommandAddress;
  now?: number;
  /**
   * Read the pending action and change nothing: the answer then carries
   * `commit`, which answers the action once the reply's turn is admitted.
   */
  peek?: boolean;
}): Promise<{ kind: 'approved' | 'stopped'; id: string; commit?: () => Promise<void> } | undefined> {
  const word = slackBrowserActionReply(
    stripResolvedSlackCommandAddress(input.turn.text, input.address),
  );
  if (!word) return undefined;
  const { turn } = input;
  const reply = {
    settings: input.settings,
    word,
    scope: {
      workspaceId: turn.workspaceId,
      channelId: turn.channelId,
      // The same thread coordinate the Agent's Slack signal carries.
      threadTs: conversationThreadTs(turn, input.assignment.runtimeContract),
      agentId: input.assignment.agent.id,
      actorSlackUserId: turn.userId,
      ...(input.actorMembershipId ? { actorMembershipId: input.actorMembershipId } : {}),
    },
    messageTs: turn.messageTs,
    ...(input.now === undefined ? {} : { now: input.now }),
  };
  const answer = await resolveBrowserActionReply({ ...reply, ...(input.peek ? { peek: true } : {}) }).catch(() => undefined);
  console.info('[chickpea] browser_action.reply', {
    word,
    outcome: answer?.kind ?? 'error',
    ...(answer?.kind === 'none' ? { reason: answer.reason } : {}),
  });
  if (!answer || answer.kind === 'none') return undefined;
  if (answer.kind === 'approved') turn.approvedBrowserActionId = answer.id;
  turn.interactionIntent = { disposition: 'reply', reason: 'substantive_request' };
  if (!input.peek) return answer;
  return {
    ...answer,
    commit: async () => {
      await resolveBrowserActionReply(reply).catch(() => {
        console.warn('[chickpea] browser_action.reply was not recorded with its admitted message');
      });
    },
  };
}
