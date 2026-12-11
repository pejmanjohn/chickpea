import { membershipAccessIsActive } from '../identity/access.ts';
import type { WebChatAuthority } from './types.ts';

export function sameAuthority(left: WebChatAuthority, right: WebChatAuthority): boolean {
  return left.membershipId === right.membershipId && left.membership === right.membership &&
    left.agentId === right.agentId && left.agent === right.agent;
}

export interface WebChatAuthorityFacts {
  membershipId: string;
  /** The Slack user the person chats as. */
  slackUserId: string;
  membership: { status: string; role: string; organizationId: string } | undefined;
  overlay: { organizationId: string; accessStatus: string } | undefined;
  /** The membership that Slack user is linked to now. */
  linkedMembershipId: string | undefined;
  agentId: string;
  agentRevision: number | undefined;
  grants: ReadonlyArray<{ channelId: string; status: string; revision: number }>;
}

/** An active membership with no suspended access overlay, linked to the Slack user who chats. */
export function webChatMembershipIsActive(facts: WebChatAuthorityFacts): boolean {
  const { membership } = facts;
  return membership !== undefined && facts.linkedMembershipId === facts.membershipId &&
    membershipAccessIsActive(
      membership as Parameters<typeof membershipAccessIsActive>[0],
      facts.overlay as Parameters<typeof membershipAccessIsActive>[1],
    );
}

/**
 * One form of the authority for both sides: the caller that decided access
 * from the stores' objects, and the store that reads its own rows. Anything
 * missing has no form, so it equals nothing.
 */
export function webChatAuthority(facts: WebChatAuthorityFacts): WebChatAuthority {
  const grants = [...facts.grants]
    .sort((left, right) => left.channelId < right.channelId ? -1 : left.channelId > right.channelId ? 1 : 0)
    .map(({ channelId, status, revision }) => `${channelId}=${status}@${revision}`);
  const { membership } = facts;
  return {
    membershipId: facts.membershipId,
    membership: membership
      ? [
          membership.status,
          membership.role,
          webChatMembershipIsActive(facts) ? 'active' : 'inactive',
          facts.linkedMembershipId === facts.membershipId ? facts.slackUserId : 'unlinked',
        ].join('/')
      : `missing:${crypto.randomUUID()}`,
    agentId: facts.agentId,
    agent: facts.agentRevision === undefined ? `missing:${crypto.randomUUID()}` : `${facts.agentRevision}|${grants.join(',')}`,
  };
}
