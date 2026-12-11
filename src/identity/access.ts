import type { Membership, MembershipAccessOverlay } from './types.ts';

/** Active status and no suspended access overlay, as the session principal and Slack admission require. */
export function membershipAccessIsActive(
  membership: Pick<Membership, 'status' | 'organizationId'>,
  overlay: Pick<MembershipAccessOverlay, 'organizationId' | 'accessStatus'> | undefined,
): boolean {
  return membership.status === 'active' &&
    (!overlay || (overlay.organizationId === membership.organizationId && overlay.accessStatus === 'active'));
}
