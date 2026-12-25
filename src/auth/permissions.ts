import { NamedError } from '../core-error.ts';
import type { OrganizationRole } from '../identity/types.ts';
import type { AuthPrincipal } from './types.ts';

export type Permission =
  | 'account.view'
  | 'admin.configure'
  | 'team.view'
  | 'team.manage_members'
  | 'team.manage_owners'
  | 'auth.manage'
  | 'auth.recover'
  | 'agent.create'
  | 'connection.create_team'
  | 'connection.create_personal'
  | 'schedule.create';

const MEMBER = new Set<Permission>([
  'account.view',
  'agent.create',
  'connection.create_personal',
  'schedule.create',
]);
const ADMIN = new Set<Permission>([
  ...MEMBER,
  'admin.configure',
  'team.view',
  'connection.create_team',
]);
const OWNER = new Set<Permission>([
  ...ADMIN,
  'team.manage_members',
  'team.manage_owners',
  'auth.manage',
  'auth.recover',
]);

export class AuthorizationError extends NamedError {
  constructor(readonly code: 'forbidden' | 'principal_required' = 'forbidden') {
    super(code === 'forbidden' ? 'Permission forbidden.' : 'Authenticated principal required.');
  }
}

interface AgentAuthorityDescriptor {
  creatorMembershipId?: string;
  editPolicy?: 'creator_and_admins' | 'all_workspace_members';
}

export function permissionForRole(role: OrganizationRole): ReadonlySet<Permission> {
  if (role === 'owner') return OWNER;
  if (role === 'admin') return ADMIN;
  return MEMBER;
}

/** An Owner signed in as themselves. A personal token acting for an Owner is not one. */
export function isOwnerSession(
  principal: AuthPrincipal | undefined,
): principal is AuthPrincipal & { role: 'owner'; machine: false } {
  return principal !== undefined && !principal.machine && principal.role === 'owner';
}

export function requirePermission(principal: AuthPrincipal | undefined, permission: Permission): void {
  if (!principal) throw new AuthorizationError('principal_required');
  if (!permissionForRole(principal.role).has(permission)) throw new AuthorizationError();
}

export function canEditAgent(
  principal: Pick<AuthPrincipal, 'role' | 'membershipId'> | undefined,
  agent: AgentAuthorityDescriptor,
): boolean {
  if (!principal) return false;
  if (principal.role === 'owner' || principal.role === 'admin') return true;
  return agent.creatorMembershipId === principal.membershipId ||
    agent.editPolicy === 'all_workspace_members';
}

/** Owners and Admins may edit any Agent, so who may DM one in no Channel is its creator's alone to change. */
export function canChangeAgentUnplacedDmAccess(
  principal: Pick<AuthPrincipal, 'membershipId'>,
  agent: Pick<AgentAuthorityDescriptor, 'creatorMembershipId'>,
): boolean {
  return Boolean(agent.creatorMembershipId) && agent.creatorMembershipId === principal.membershipId;
}

/**
 * Website logins belong to the team, so only Owners and Admins add one, raise
 * what an Agent may do with it, or remove it, whatever owner an older record
 * names.
 */
export function canManageWebsiteLogin(principal: Pick<AuthPrincipal, 'role'>): boolean {
  return permissionForRole(principal.role).has('connection.create_team');
}

/**
 * Who may manage a resource owned by the team or by one member (a connection
 * account): Owners and Admins, or the owning member.
 */
export function canManageOwnedResource(
  principal: Pick<AuthPrincipal, 'role' | 'membershipId'>,
  resource: { ownerKind: 'team' | 'member'; ownerMembershipId?: string | undefined },
): boolean {
  if (principal.role === 'owner' || principal.role === 'admin') return true;
  return resource.ownerKind === 'member' && resource.ownerMembershipId === principal.membershipId;
}

export function requireAgentEdit(
  principal: AuthPrincipal | undefined,
  agent: AgentAuthorityDescriptor,
): void {
  if (!principal) throw new AuthorizationError('principal_required');
  if (!canEditAgent(principal, agent)) throw new AuthorizationError();
}

/** Slack Channel membership is an independent ceiling; Admin authority cannot bypass it. */
export function requireAgentChannelPublication(
  principal: AuthPrincipal | undefined,
  agent: AgentAuthorityDescriptor,
  actorIsChannelMember: boolean,
): void {
  requireAgentEdit(principal, agent);
  if (!actorIsChannelMember) throw new AuthorizationError();
}
