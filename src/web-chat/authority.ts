import type { WebChatAuthority } from './types.ts';

export function sameAuthority(left: WebChatAuthority, right: WebChatAuthority): boolean {
  return left.membershipId === right.membershipId && left.membership === right.membership &&
    left.agentId === right.agentId && left.agent === right.agent;
}

/**
 * One form of the authority for both sides: the caller that decided access
 * from the stores' objects, and the store that reads its own rows. Anything
 * missing has no form, so it equals nothing.
 */
export function webChatAuthority(input: {
  membershipId: string;
  membership: { status: string; role: string } | undefined;
  agentId: string;
  agentRevision: number | undefined;
  grants: ReadonlyArray<{ channelId: string; status: string; revision: number }>;
}): WebChatAuthority {
  const grants = [...input.grants]
    .sort((left, right) => left.channelId < right.channelId ? -1 : left.channelId > right.channelId ? 1 : 0)
    .map(({ channelId, status, revision }) => `${channelId}=${status}@${revision}`);
  return {
    membershipId: input.membershipId,
    membership: input.membership ? `${input.membership.status}/${input.membership.role}` : `missing:${crypto.randomUUID()}`,
    agentId: input.agentId,
    agent: input.agentRevision === undefined ? `missing:${crypto.randomUUID()}` : `${input.agentRevision}|${grants.join(',')}`,
  };
}
