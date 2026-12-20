import { resolveBrowserActionReply } from '../browser/actions.ts';
import type { ResolvedAssignment } from '../config/types.ts';
import type { admitSlackBrowserActionReply } from '../slack/browser-action-admission.ts';
import type { createSlackWebClient } from '../slack/run-turn.ts';
import { retireApprovalSurfacesForTypedAnswer, surfaceMessenger } from '../slack/ui/host-surfaces.ts';
import type { SlackTurnAdmission } from './slack-admission-contract.ts';
import { claimSteeringMessage, releaseSteeringMessage, settleSlackSteering, type SlackSteeringAdmission } from './slack-steering.ts';

export async function settleMemberControl({
  input, assignment, evtKey, msgKey, slackClient, steering, mayUseRunningAgent, browserActionAnswered,
}: {
  input: SlackTurnAdmission;
  assignment: ResolvedAssignment;
  evtKey: string;
  msgKey: string;
  slackClient: ReturnType<typeof createSlackWebClient>;
  steering: SlackSteeringAdmission | undefined;
  mayUseRunningAgent(agentId: string): Promise<boolean>;
  browserActionAnswered: Awaited<ReturnType<typeof admitSlackBrowserActionReply>>;
}) {
  const { stores, turn, platformEnv } = input;
  const state = stores.slackState;
  // A repeated browser decline must not become a run Stop after the step has closed.
  if (!await claimSteeringMessage(state, evtKey, msgKey)) return;
  const reply = browserActionAnswered?.reply;
  if (reply) {
    const answer = await resolveBrowserActionReply({
      settings: stores.settings, scope: reply.scope, word: reply.word, messageTs: turn.messageTs, expectedId: reply.id,
    }).catch(async error => {
      await releaseSteeringMessage(state, evtKey, msgKey);
      throw error;
    });
    if (answer.kind !== 'none') await retireApprovalSurfacesForTypedAnswer({
      state, messenger: surfaceMessenger(slackClient, turn.channelId),
      scope: { workspaceId: turn.workspaceId, channelId: turn.channelId, agentId: assignment.agentId },
      match: { browserActionId: answer.id },
      resolution: { byUserId: turn.userId, at: Date.now(), choice: answer.kind === 'approved' ? 0 : 1 },
    });
    return;
  }
  if (!steering) return;
  const decision = await state.steerTurn?.(steering).catch(async error => {
    await releaseSteeringMessage(state, evtKey, msgKey);
    throw error;
  });
  if (decision && decision.outcome !== 'enqueue') await settleSlackSteering({
    decision, request: steering, keys: [evtKey, msgKey], mayUse: mayUseRunningAgent,
    turn, state, client: slackClient, platformEnv,
  });
}
