import type { ConversationKind, SlackConversationKind } from './conversation-kind.ts';
import type { NormalizedSlackTurn } from './types.ts';
import type { AssignmentSurface } from '../config/resolver.ts';
import type { ResolvedAssignment } from '../config/types.ts';

/** The coordinates a thread key is made of: a turn's, or a prediction's before the turn exists. */
export type SlackThreadCoordinates = Pick<NormalizedSlackTurn, 'workspaceId' | 'channelId' | 'threadTs' | 'sessionThreadTs'>;

export function slackThreadKey(turn: SlackThreadCoordinates): string {
  return `${turn.workspaceId}:${turn.channelId}:${turn.sessionThreadTs ?? turn.threadTs}`;
}

/**
 * The thread coordinate a turn's conversation is keyed by: the real Slack
 * thread for chickpea-v1 installations, and the legacy session thread (a DM's
 * channel-wide key) otherwise.
 */
export function conversationThreadTs(
  turn: Pick<NormalizedSlackTurn, 'threadTs' | 'sessionThreadTs'>,
  runtimeContract: ResolvedAssignment['runtimeContract'],
): string {
  return runtimeContract === 'chickpea-v1' ? turn.threadTs : turn.sessionThreadTs ?? turn.threadTs;
}

/** The canonical Slack coordinate of a conversation, as a runtime plan carries it. */
export function slackConversationKey(conversation: {
  workspaceId: string;
  channelId: string;
  threadTs: string;
}): string {
  return `${conversation.workspaceId}:${conversation.channelId}:${conversation.threadTs}`;
}

export type { SlackConversationKind };

/**
 * Trusted Slack conversation shape. Direct-message events can omit
 * `channel_type`, so the normalized DM source is authoritative as well.
 */
export function slackConversationKind(
  turn: Pick<NormalizedSlackTurn, 'source' | 'channelType'>,
): SlackConversationKind {
  if (turn.channelType === 'mpim') return 'mpim';
  if (turn.source === 'dm_message' || turn.channelType === 'im') return 'im';
  return 'channel';
}

/** The turn's typed kind: `web` in a web conversation, otherwise its Slack kind. */
export function conversationKind(
  turn: Pick<NormalizedSlackTurn, 'source' | 'channelType' | 'webDestination'>,
): ConversationKind {
  return turn.webDestination ? 'web' : slackConversationKind(turn);
}

/** A group DM's access is a DM's, private use (resolveTurnAgentAccess), never a Channel grant. */
export function slackTurnSurface(
  turn: Pick<NormalizedSlackTurn, 'source' | 'channelType'>,
): AssignmentSurface {
  return slackConversationKind(turn) === 'channel' ? 'channel' : 'direct';
}

/**
 * Agent-platform continuity is rooted in the real Slack thread and rotates on
 * ownership transfer. Legacy installations retain their channel-wide DM key.
 */
export function slackAgentThreadKey(
  turn: SlackThreadCoordinates,
  assignment: Pick<ResolvedAssignment, 'runtimeContract' | 'ownerIncarnation'>,
): string {
  if (assignment.runtimeContract !== 'chickpea-v1') return slackThreadKey(turn);
  const incarnation = assignment.ownerIncarnation ?? 1;
  if (!Number.isInteger(incarnation) || incarnation < 1) {
    throw new Error('Slack Agent owner incarnation must be a positive integer');
  }
  return `${turn.workspaceId}:${turn.channelId}:${turn.threadTs}:owner-i${incarnation}`;
}

/**
 * The key of one Agent's Flue transcript of a thread (its binding and
 * instance). The thread's owner keeps the thread key; an Agent answering an
 * ask there (`threadGuest`) has a transcript of its own, so the owner's is
 * never rotated away by a guest's turn.
 */
export function slackAgentContinuityKey(
  turn: NormalizedSlackTurn,
  assignment: Pick<ResolvedAssignment, 'runtimeContract' | 'ownerIncarnation' | 'agentId' | 'threadGuest'>,
): string {
  const threadKey = slackAgentThreadKey(turn, assignment);
  return assignment.threadGuest ? slackGuestThreadKey(threadKey, assignment.agentId) : threadKey;
}

/** A guest Agent's own segment of a thread key: what it keeps apart from the owner's. */
export function slackGuestThreadKey(threadKey: string, agentId: string): string {
  return `${threadKey}:guest-${agentId}`;
}

export function memoryEpochThreadKey(baseThreadKey: string, epoch: number): string {
  if (!Number.isInteger(epoch) || epoch < 1) {
    throw new Error('Memory conversation epoch must be a positive integer');
  }
  return `${continuityBaseSlackThreadKey(baseThreadKey)}:memory-e${epoch}`;
}

export function memoryQuarantineThreadKey(baseThreadKey: string, eventId: string): string {
  const safeEvent = eventId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80) || 'event';
  return `${continuityBaseSlackThreadKey(baseThreadKey)}:memory-q-${safeEvent}`;
}

export function workspaceManagementThreadKey(baseThreadKey: string): string {
  return `${continuityBaseSlackThreadKey(baseThreadKey)}:workspace-management`;
}

function continuityBaseSlackThreadKey(threadKey: string): string {
  const base = baseSlackThreadKey(threadKey);
  const [, , , owner, guest] = threadKey.split(':');
  if (!owner || !/^owner-i[1-9]\d*$/.test(owner)) return base;
  // A guest keeps its own memory conversation. Its coding Sandbox is keyed
  // apart (guestSandboxKey); sandboxThreadKey drops this segment.
  return guest && /^guest-[A-Za-z0-9_.-]+$/.test(guest)
    ? `${base}:${owner}:${guest}`
    : `${base}:${owner}`;
}

export function baseSlackThreadKey(threadKey: string): string {
  const { workspaceId, channelId, threadTs } = parseSlackThreadKey(threadKey);
  return `${workspaceId}:${channelId}:${threadTs}`;
}

export function parseSlackThreadKey(threadKey: string): {
  workspaceId: string;
  channelId: string;
  threadTs: string;
} {
  const [workspaceId, channelId, threadTs] = threadKey.split(':');
  if (!workspaceId || !channelId || !threadTs) {
    throw new Error(`Invalid Slack thread key ${threadKey}`);
  }
  return { workspaceId, channelId, threadTs };
}

export function slackArtifactThreadTs(threadKey: string): string {
  return parseSlackThreadKey(threadKey).threadTs;
}
